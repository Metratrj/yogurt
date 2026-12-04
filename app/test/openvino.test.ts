import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  convertOpenVinoEncoder,
  dirSizeBytes,
  openvinoCacheDir,
  openvinoDevicePref,
  openvinoEncoderCandidates,
  openvinoEnvOverride,
  openvinoSidecarFiles,
  openvinoTargetXmlPath,
  probeOpenVinoDevices,
  resolveOpenVinoEncoder,
  stripQuantSuffix,
} from '../src/main/asr/openvino'
import { createOpenVinoController } from '../src/main/asr/openvinoController'
import { createWhisperServer } from '../src/main/asr/server'
import { createTranscriber } from '../src/main/asr/transcribe'

const roots: string[] = []
const temp = () => { const p = mkdtempSync(join(tmpdir(), 'yogurt-ov-')); roots.push(p); return p }
const open: Array<{ stop(): Promise<void> }> = []

afterEach(async () => {
  await Promise.all(open.splice(0).map((s) => s.stop()))
  roots.splice(0).forEach((p) => rmSync(p, { recursive: true, force: true }))
})

describe('OpenVINO path resolution & configuration', () => {
  it('strips GGML quantization suffixes only from the filename stem', () => {
    expect(stripQuantSuffix('ggml-large-v3-turbo-q5_0')).toBe('ggml-large-v3-turbo')
    expect(stripQuantSuffix('ggml-small-q5_1')).toBe('ggml-small')
    expect(stripQuantSuffix('ggml-base-q8_0')).toBe('ggml-base')
    expect(stripQuantSuffix('ggml-model-iq2_xxs')).toBe('ggml-model')
    expect(stripQuantSuffix('ggml-tiny.en-f16')).toBe('ggml-tiny.en')
    expect(stripQuantSuffix('ggml-tiny.en')).toBe('ggml-tiny.en')
    expect(stripQuantSuffix('ggml-large-v3-turbo')).toBe('ggml-large-v3-turbo')
    expect(stripQuantSuffix(join('/models-q5_0', 'ggml-tiny.en'))).toBe(join('/models-q5_0', 'ggml-tiny.en'))
  })

  it('orders exact-stem OpenVINO candidates before unquantized base-stem candidates', () => {
    const cands = openvinoEncoderCandidates('/models/asr/ggml-large-v3-turbo-q5_0.bin')
    expect(cands).toEqual([
      {
        xml: join('/models/asr', 'ggml-large-v3-turbo-q5_0-encoder-openvino.xml'),
        bin: join('/models/asr', 'ggml-large-v3-turbo-q5_0-encoder-openvino.bin'),
      },
      {
        xml: join('/models/asr', 'ggml-large-v3-turbo-encoder-openvino.xml'),
        bin: join('/models/asr', 'ggml-large-v3-turbo-encoder-openvino.bin'),
      },
    ])
    expect(openvinoEncoderCandidates('/models/asr/ggml-tiny.en.bin')).toEqual([
      {
        xml: join('/models/asr', 'ggml-tiny.en-encoder-openvino.xml'),
        bin: join('/models/asr', 'ggml-tiny.en-encoder-openvino.bin'),
      },
    ])
  })

  it('requires both .xml and .bin IR files and resolves quantized GGML models cleanly', () => {
    const dir = temp()
    const model = join(dir, 'ggml-large-v3-turbo-q5_0.bin')
    writeFileSync(model, 'ggml')
    expect(resolveOpenVinoEncoder(model)).toBeNull()

    const baseXml = join(dir, 'ggml-large-v3-turbo-encoder-openvino.xml')
    const baseBin = join(dir, 'ggml-large-v3-turbo-encoder-openvino.bin')
    writeFileSync(baseXml, '<net/>')
    expect(resolveOpenVinoEncoder(model)).toBeNull()

    writeFileSync(baseBin, 'weights')
    expect(resolveOpenVinoEncoder(model)).toEqual({ xml: baseXml, bin: baseBin })

    const exactXml = join(dir, 'ggml-large-v3-turbo-q5_0-encoder-openvino.xml')
    const exactBin = join(dir, 'ggml-large-v3-turbo-q5_0-encoder-openvino.bin')
    writeFileSync(exactXml, '<net/>')
    writeFileSync(exactBin, 'exact-weights')
    expect(resolveOpenVinoEncoder(model)).toEqual({ xml: exactXml, bin: exactBin })
    expect(openvinoSidecarFiles(model)).toEqual([exactXml, exactBin, baseXml, baseBin])
  })

  it('computes openvino-cache directory inside userData', () => {
    expect(openvinoCacheDir('/tmp/yogurt-profile')).toBe(join('/tmp/yogurt-profile', 'openvino-cache'))
  })

  it('resolves device preferences with safe defaults and env overrides', () => {
    expect(openvinoDevicePref({})).toBe('NPU')
    expect(openvinoDevicePref({ YOGURT_WHISPER_OPENVINO: '0' })).toBe('OFF')
    expect(openvinoDevicePref({ YOGURT_WHISPER_OPENVINO: 'false' })).toBe('OFF')
    expect(openvinoDevicePref({ YOGURT_WHISPER_OPENVINO_GPU_FALLBACK: '1' })).toBe('NPU,GPU')
    expect(openvinoDevicePref({ YOGURT_WHISPER_OPENVINO_DEVICE: 'CPU' })).toBe('CPU')
    expect(openvinoDevicePref({ YOGURT_WHISPER_OPENVINO: '0', YOGURT_WHISPER_OPENVINO_DEVICE: 'NPU' })).toBe('OFF')
  })
})

function fakeOvBinary(stderrLines: string[], modes: string[] = ['ok']) {
  const dir = temp()
  const js = join(dir, 'ws.js')
  writeFileSync(join(dir, 'modes'), modes.join('\n'))
  writeFileSync(js, `
    const fs = require('fs'), dir = ${JSON.stringify(dir)}
    fs.appendFileSync(dir + '/launches', String(process.pid) + '\\n')
    fs.writeFileSync(dir + '/args', JSON.stringify(process.argv.slice(2)))
    const n = fs.readFileSync(dir + '/launches', 'utf8').trim().split('\\n').length
    const ms = fs.readFileSync(dir + '/modes', 'utf8').split('\\n'), mode = ms[Math.min(n, ms.length) - 1]
    const a = process.argv, port = Number(a[a.indexOf('--port') + 1]), host = a[a.indexOf('--host') + 1]
    for (const line of ${JSON.stringify(stderrLines)}) process.stderr.write(line + '\\n')
    if (mode === 'die-loading') process.exit(1)
    require('http').createServer((q, r) => {
      if (q.method !== 'POST') return r.end('ok')
      q.resume()
      q.on('end', () => r.end(JSON.stringify({ detected_language: 'english', detected_language_probability: 0.99, segments: [{ start: 0, end: 1, text: ' Hello from OpenVINO' }] })))
    }).listen(port, host)
  `)
  const bin = join(dir, 'whisper-server')
  writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${js}" "$@"\n`)
  chmodSync(bin, 0o755)
  return bin
}

describe.skipIf(process.platform === 'win32' || process.platform === 'darwin')('whisper-server OpenVINO integration & fallback', () => {
  it('omits OpenVINO flags when no IR encoder exists beside the model', async () => {
    const dir = temp(), model = join(dir, 'ggml-tiny.en.bin')
    writeFileSync(model, 'ggml')
    const bin = fakeOvBinary(['whisper_openvino: no OpenVINO encoder IR found; using default ggml encoder'])
    const s = createWhisperServer({ binary: bin, model, backoffMs: [0] })
    open.push(s)
    await s.url()
    const args = JSON.parse(readFileSync(join(bin, '../args'), 'utf8')) as string[]
    expect(args).not.toContain('-oved')
    expect(args).not.toContain('--ov-e-model')
    expect(s.openvinoDevice).toBeNull()
  })

  it('passes -oved NPU, --ov-e-model, and creates openvino-cache when IR files exist', async () => {
    const dir = temp(), model = join(dir, 'ggml-large-v3-turbo-q5_0.bin')
    const xml = join(dir, 'ggml-large-v3-turbo-encoder-openvino.xml')
    const binIr = join(dir, 'ggml-large-v3-turbo-encoder-openvino.bin')
    const cacheDir = join(dir, 'profile', 'openvino-cache')
    writeFileSync(model, 'ggml'); writeFileSync(xml, '<net/>'); writeFileSync(binIr, 'weights')

    const bin = fakeOvBinary(["whisper_openvino: encoder initialized on device 'NPU'"])
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      const s = createWhisperServer({ binary: bin, model, openvinoCacheDir: cacheDir, backoffMs: [0] })
      open.push(s)
      await s.url()
      const args = JSON.parse(readFileSync(join(bin, '../args'), 'utf8')) as string[]
      expect(args).toEqual(expect.arrayContaining(['-oved', 'NPU', '--ov-e-model', xml, '--ov-cache-dir', cacheDir]))
      expect(existsSync(cacheDir)).toBe(true)
      await vi.waitFor(() => expect(s.openvinoDevice).toBe('NPU'))
      expect(info.mock.calls.map((a) => a.join(' ')).some((l) => l.includes('uses OpenVINO encoder on NPU'))).toBe(true)
    } finally { info.mockRestore() }
  })

  it('continues transcription cleanly on CPU when OpenVINO NPU initialization warns and falls back in-process', async () => {
    const dir = temp(), model = join(dir, 'ggml-small-q5_1.bin')
    writeFileSync(model, 'ggml')
    writeFileSync(join(dir, 'ggml-small-encoder-openvino.xml'), '<net/>')
    writeFileSync(join(dir, 'ggml-small-encoder-openvino.bin'), 'weights')

    const bin = fakeOvBinary([
      "whisper_openvino: warning: failed to initialize OpenVINO encoder on device 'NPU' (rc=1); falling back",
      'whisper_openvino: warning: no OpenVINO device succeeded; falling back to default ggml encoder',
    ])
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const s = createWhisperServer({ binary: bin, model, backoffMs: [0] })
      open.push(s)
      const tr = createTranscriber({ url: () => s.url() })
      const lines = await tr({ track: 'me', startMs: 0, samples: new Float32Array(16000) })
      expect(lines.map((l) => l.text)).toEqual(['Hello from OpenVINO'])
      expect(s.openvinoDevice).toBeNull()
      await vi.waitFor(() => expect(warn.mock.calls.map((a) => a.join(' ')).some((l) => l.includes('OpenVINO:'))).toBe(true))
    } finally { warn.mockRestore() }
  })

  it('disables OpenVINO with -oved OFF if whisper-server crashes during OpenVINO load', async () => {
    const dir = temp(), model = join(dir, 'ggml-base-q5_1.bin')
    writeFileSync(model, 'ggml')
    writeFileSync(join(dir, 'ggml-base-encoder-openvino.xml'), '<net/>')
    writeFileSync(join(dir, 'ggml-base-encoder-openvino.bin'), 'weights')

    const bin = fakeOvBinary([], ['die-loading', 'ok'])
    const s = createWhisperServer({ binary: bin, model, backoffMs: [0, 0] })
    open.push(s)
    await expect(s.url()).rejects.toThrow(/exited/)
    expect(s.openvinoDisabled).toBe(true)

    await s.url()
    const args = JSON.parse(readFileSync(join(bin, '../args'), 'utf8')) as string[]
    expect(args).toEqual(expect.arrayContaining(['-oved', 'OFF']))
    expect(args).not.toContain('--ov-e-model')
  })

  it('never passes OpenVINO options to parakeet-server', async () => {
    const dir = temp(), model = join(dir, 'ggml-parakeet-tdt-0.6b-v3-q8_0.bin')
    writeFileSync(model, 'pk')
    writeFileSync(join(dir, 'ggml-parakeet-tdt-0.6b-v3-encoder-openvino.xml'), '<net/>')
    writeFileSync(join(dir, 'ggml-parakeet-tdt-0.6b-v3-encoder-openvino.bin'), 'weights')
    const bin = fakeOvBinary([])
    const s = createWhisperServer({ binary: bin, model, engine: 'parakeet', backoffMs: [0] })
    open.push(s)
    await s.url()
    const args = JSON.parse(readFileSync(join(bin, '../args'), 'utf8')) as string[]
    expect(args).not.toContain('-oved')
    expect(args).not.toContain('--ov-e-model')
  })
})

describe('OpenVINO settings precedence, device probing, conversion & controller', () => {
  it('applies user settings and environment overrides in openvinoDevicePref', () => {
    expect(openvinoDevicePref({}, { whisperOpenVino: false })).toBe('OFF')
    expect(openvinoDevicePref({}, { whisperOpenVino: true, whisperOpenVinoDevice: 'NPU,GPU' })).toBe('NPU,GPU')
    expect(openvinoDevicePref({}, { whisperOpenVino: false, whisperOpenVinoDevice: 'CPU' })).toBe('OFF')
    expect(openvinoDevicePref({ YOGURT_WHISPER_OPENVINO_DEVICE: 'CPU' }, { whisperOpenVino: false })).toBe('CPU')
    expect(openvinoEnvOverride({})).toBeNull()
    expect(openvinoEnvOverride({ YOGURT_WHISPER_OPENVINO: '0' })).toBe('YOGURT_WHISPER_OPENVINO')
    expect(openvinoTargetXmlPath('/models/asr/ggml-large-v3-turbo-q5_0.bin')).toBe(
      join('/models/asr', 'ggml-large-v3-turbo-encoder-openvino.xml'),
    )
  })

  it('measures recursive cache size cleanly and handles missing dirs', () => {
    const dir = temp()
    expect(dirSizeBytes(join(dir, 'missing'))).toBe(0)
    const nested = join(dir, 'sub')
    mkdirSync(nested, { recursive: true })
    writeFileSync(join(dir, 'a.blob'), '12345')
    writeFileSync(join(nested, 'b.blob'), '1234567')
    expect(dirSizeBytes(dir)).toBe(12)
  })

  it.skipIf(process.platform === 'win32')('probes OpenVINO devices and converts encoders with progress and abort handling', async () => {
    const dir = temp()
    const model = join(dir, 'ggml-small-q5_1.bin')
    writeFileSync(model, 'ggml-weights')
    const bin = join(dir, 'whisper-server')
    writeFileSync(bin, `#!/bin/sh
if [ "$1" = "--ov-list-devices" ]; then
  echo '{"compiled":true,"devices":["CPU","NPU"]}'
  exit 0
fi
OUT=""
MODE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --ov-convert) OUT="$2"; shift 2 ;;
    -m) [ "$2" = "FAIL" ] && MODE="fail"; [ "$2" = "SLOW" ] && MODE="slow"; shift 2 ;;
    *) shift ;;
  esac
done
if [ "$MODE" = "fail" ]; then
  echo "bad model" >&2
  exit 1
fi
if [ "$MODE" = "slow" ]; then
  sleep 5
  exit 0
fi
echo "whisper_openvino_convert: progress 1/2" >&2
sleep 0.05
echo "whisper_openvino_convert: progress 2/2" >&2
printf '<net/>' > "$OUT"
printf 'ovbin' > "\${OUT%.xml}.bin"
`)
    chmodSync(bin, 0o755)

    expect(await probeOpenVinoDevices(bin)).toEqual({ compiled: true, devices: ['CPU', 'NPU'] })
    expect(await probeOpenVinoDevices(join(dir, 'nonexistent'))).toEqual({ compiled: false, devices: [] })

    const steps: Array<[number, number]> = []
    const out = await convertOpenVinoEncoder({
      binary: bin,
      modelPath: model,
      onProgress: (done, total) => steps.push([done, total]),
    })
    expect(out.xml).toBe(join(dir, 'ggml-small-encoder-openvino.xml'))
    expect(out.bin).toBe(join(dir, 'ggml-small-encoder-openvino.bin'))
    expect(steps).toEqual([[1, 2], [2, 2]])

    await expect(convertOpenVinoEncoder({ binary: bin, modelPath: 'FAIL', outputXml: join(dir, 'fail.xml') }))
      .rejects.toThrow(/bad model/)

    const ac = new AbortController()
    const slowP = convertOpenVinoEncoder({ binary: bin, modelPath: 'SLOW', outputXml: join(dir, 'slow.xml'), signal: ac.signal })
    setTimeout(() => ac.abort(), 50)
    await expect(slowP).rejects.toThrow(/Aborted/)
  })

  it('coordinates conversion, busy guards, removal, and cache cleanup in openvinoController', async () => {
    const dir = temp()
    const modelPath = join(dir, 'asr', 'ggml-tiny-q5_1.bin')
    const cacheDir = join(dir, 'ov-cache')
    mkdirSync(join(dir, 'asr'), { recursive: true })
    mkdirSync(cacheDir, { recursive: true })
    writeFileSync(modelPath, 'ggml')
    writeFileSync(join(cacheDir, 'blob.bin'), '12345678')

    let hasIr = false
    let busy = false
    let released = 0
    let changed = 0
    const states: string[] = []
    const removeFn = vi.fn(() => {
      hasIr = false
      rmSync(join(dir, 'asr', 'ggml-tiny-encoder-openvino.xml'), { force: true })
      rmSync(join(dir, 'asr', 'ggml-tiny-encoder-openvino.bin'), { force: true })
      return 'removed' as const
    })

    const ctrl = createOpenVinoController({
      platform: 'linux',
      fake: true,
      whisperServer: () => '/fake/whisper-server',
      cacheDir,
      env: {},
      busy: () => busy,
      releaseSpeech: async () => { released++ },
      whisperModels: () => [{ id: 'whisper-tiny-q5_1', name: 'Whisper tiny', path: modelPath, hasOpenVino: hasIr }],
      removeOpenVinoFiles: removeFn,
      onChanged: () => { changed++ },
      onState: (s) => states.push(`${s.conversion.state}:${s.cacheBytes}`),
      convert: async (o) => {
        const xml = join(dir, 'asr', 'ggml-tiny-encoder-openvino.xml')
        const bin = join(dir, 'asr', 'ggml-tiny-encoder-openvino.bin')
        o.onProgress?.(1, 2)
        writeFileSync(xml, '<net/>')
        writeFileSync(bin, 'weights')
        hasIr = true
        o.onProgress?.(2, 2)
        return { xml, bin }
      },
    })

    const initStatus = await ctrl.status()
    expect(initStatus).toMatchObject({ supported: true, compiled: true, npuAvailable: true, cacheBytes: 8 })

    busy = true
    expect(await ctrl.convertModel('whisper-tiny-q5_1')).toEqual({ ok: false, error: 'busy' })
    expect(await ctrl.removeEncoder('whisper-tiny-q5_1')).toBe('busy')
    expect(await ctrl.clearCache()).toEqual({ ok: false, freedBytes: 0 })
    busy = false

    expect(await ctrl.convertAll()).toEqual({ ok: true, converted: 1 })
    expect(hasIr).toBe(true)
    expect(released).toBe(1)
    expect(changed).toBe(1)
    expect(await ctrl.convertAll()).toEqual({ ok: true, converted: 0 })

    expect(await ctrl.removeEncoder('whisper-tiny-q5_1')).toBe('removed')
    expect(removeFn).toHaveBeenCalledWith('whisper-tiny-q5_1')
    expect(released).toBe(2)

    expect(await ctrl.clearCache()).toEqual({ ok: true, freedBytes: 8 })
    expect(existsSync(cacheDir)).toBe(false)
    expect((await ctrl.status()).cacheBytes).toBe(0)
    expect(states.some((s) => s.startsWith('converting:'))).toBe(true)
  })
})

