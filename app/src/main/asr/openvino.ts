import { execFile, spawn } from 'node:child_process'
import { lstatSync, readdirSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

const isRegularFile = (path: string): boolean => {
  try { return statSync(path).isFile() } catch { return false }
}

/**
 * Strips a trailing GGML quantization or precision suffix (e.g. `-q5_0`, `-q5_1`, `-q8_0`, `-iq2_xxs`, `-f16`)
 * from a model file stem so quantized GGML models resolve quantization-independent OpenVINO IR encoders.
 */
export function stripQuantSuffix(stem: string): string {
  const dir = dirname(stem)
  const file = basename(stem)
  const stripped = file.replace(/-(?:i?q\d+_[0-9a-z_]+|f16|f32)$/i, '')
  return dir === '.' && !stem.includes('/') && !stem.includes('\\') ? stripped : join(dir, stripped)
}

/**
 * Returns candidate OpenVINO encoder IR file pairs (`<stem>-encoder-openvino.xml`/`.bin`) in priority order:
 * exact model stem first, then the unquantized base stem if distinct.
 */
export function openvinoEncoderCandidates(modelPath: string): Array<{ xml: string; bin: string }> {
  const dir = dirname(modelPath)
  const file = basename(modelPath)
  const dot = file.lastIndexOf('.')
  const stem = dot > 0 ? file.slice(0, dot) : file
  const stems = [stem]
  const base = stripQuantSuffix(stem)
  if (base !== stem) stems.push(base)
  return stems.map((s) => ({
    xml: join(dir, `${s}-encoder-openvino.xml`),
    bin: join(dir, `${s}-encoder-openvino.bin`),
  }))
}

/**
 * Canonical OpenVINO encoder XML path next to a GGML Whisper model (quantization-stripped base stem).
 */
export function openvinoTargetXmlPath(modelPath: string): string {
  const candidates = openvinoEncoderCandidates(modelPath)
  return candidates.at(-1)!.xml
}

/**
 * Companion `.bin` weights path for an OpenVINO IR `.xml` path.
 */
export function openvinoBinPath(xmlPath: string): string {
  return /\.xml$/i.test(xmlPath) ? xmlPath.replace(/\.xml$/i, '.bin') : `${xmlPath}.bin`
}

/**
 * Resolves the OpenVINO IR encoder (`xml` + `bin`) accompanying a GGML Whisper model, or `null` when unavailable.
 */
export function resolveOpenVinoEncoder(modelPath: string): { xml: string; bin: string } | null {
  for (const candidate of openvinoEncoderCandidates(modelPath)) {
    if (isRegularFile(candidate.xml) && isRegularFile(candidate.bin)) return candidate
  }
  return null
}

/**
 * All potential OpenVINO IR sidecar paths belonging to a GGML Whisper model (used by model storage accounting/removal).
 */
export function openvinoSidecarFiles(modelPath: string): string[] {
  const files = new Set<string>()
  for (const candidate of openvinoEncoderCandidates(modelPath)) {
    files.add(candidate.xml)
    files.add(candidate.bin)
  }
  return [...files]
}

/**
 * Directory inside Yogurt's user data folder where OpenVINO caches compiled NPU/GPU device blobs
 * to avoid recompilation delays on subsequent launches.
 */
export function openvinoCacheDir(userData: string): string {
  return join(userData, 'openvino-cache')
}

/**
 * Name of the environment variable overriding OpenVINO runtime settings, if any is set.
 */
export function openvinoEnvOverride(env: Record<string, string | undefined> = process.env): string | null {
  if (env.YOGURT_WHISPER_OPENVINO?.trim()) return 'YOGURT_WHISPER_OPENVINO'
  if (env.YOGURT_WHISPER_OPENVINO_DEVICE?.trim()) return 'YOGURT_WHISPER_OPENVINO_DEVICE'
  if (env.YOGURT_WHISPER_OPENVINO_GPU_FALLBACK?.trim()) return 'YOGURT_WHISPER_OPENVINO_GPU_FALLBACK'
  return null
}

/**
 * Preferred OpenVINO encoder device specification (`NPU`, `NPU,GPU`, `GPU`, `CPU`, or `OFF`).
 * Environment variables take precedence over persisted user settings.
 */
export function openvinoDevicePref(
  env: Record<string, string | undefined> = process.env,
  settings?: { whisperOpenVino?: boolean; whisperOpenVinoDevice?: string },
): string {
  const toggle = env.YOGURT_WHISPER_OPENVINO?.trim().toLowerCase()
  if (toggle === '0' || toggle === 'false' || toggle === 'off') return 'OFF'
  const explicit = env.YOGURT_WHISPER_OPENVINO_DEVICE?.trim()
  if (explicit) return explicit
  const gpuFallback = env.YOGURT_WHISPER_OPENVINO_GPU_FALLBACK?.trim().toLowerCase()
  if (gpuFallback === '1' || gpuFallback === 'true') return 'NPU,GPU'
  if (settings?.whisperOpenVino === false) return 'OFF'
  const savedDev = settings?.whisperOpenVinoDevice?.trim()
  if (savedDev) return savedDev
  return 'NPU'
}

/**
 * Recursively computes total size in bytes of regular files inside `dir` (without following symlinks).
 */
export function dirSizeBytes(dir: string): number {
  let total = 0
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return 0
  }
  for (const name of entries) {
    const p = join(dir, name)
    try {
      const s = lstatSync(p)
      if (s.isDirectory()) total += dirSizeBytes(p)
      else if (s.isFile()) total += s.size
    } catch {
      /* ignore vanished files */
    }
  }
  return total
}

/**
 * Queries `whisper-server --ov-list-devices` for compiled OpenVINO support and available devices.
 */
export function probeOpenVinoDevices(binary: string): Promise<{ compiled: boolean; devices: string[] }> {
  return new Promise((resolve) => {
    execFile(binary, ['--ov-list-devices'], { timeout: 15_000, windowsHide: true }, (err, stdout) => {
      if (err) {
        resolve({ compiled: false, devices: [] })
        return
      }
      try {
        const parsed = JSON.parse(stdout.trim()) as { compiled?: unknown; devices?: unknown }
        resolve({
          compiled: parsed.compiled === true,
          devices: Array.isArray(parsed.devices) ? parsed.devices.filter((d): d is string => typeof d === 'string') : [],
        })
      } catch {
        resolve({ compiled: false, devices: [] })
      }
    })
  })
}

/**
 * Converts a Whisper GGML model to OpenVINO IR (`.xml` + `.bin`) using `whisper-server --ov-convert`.
 */
export function convertOpenVinoEncoder(o: {
  binary: string
  modelPath: string
  outputXml?: string
  fp32?: boolean
  onProgress?: (done: number, total: number) => void
  signal?: AbortSignal
}): Promise<{ xml: string; bin: string }> {
  const xml = o.outputXml ?? openvinoTargetXmlPath(o.modelPath)
  const bin = openvinoBinPath(xml)
  const args = ['-m', o.modelPath, '--ov-convert', xml]
  if (o.fp32) args.push('--ov-fp32')

  return new Promise((resolve, reject) => {
    if (o.signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'))
      return
    }
    const child = spawn(o.binary, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true })
    let errBuf = ''
    let settled = false
    const onAbort = () => {
      child.kill('SIGKILL')
      if (!settled) {
        settled = true
        reject(new DOMException('Aborted', 'AbortError'))
      }
    }
    o.signal?.addEventListener('abort', onAbort, { once: true })

    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8')
      errBuf = (errBuf + text).slice(-2000)
      for (const m of text.matchAll(/whisper_openvino_convert:\s*progress\s+(\d+)\/(\d+)/g)) {
        const done = Number(m[1])
        const total = Number(m[2])
        if (total > 0) o.onProgress?.(done, total)
      }
    })

    child.once('error', (e) => {
      o.signal?.removeEventListener('abort', onAbort)
      if (settled) return
      settled = true
      reject(e)
    })

    child.once('exit', (code, sig) => {
      o.signal?.removeEventListener('abort', onAbort)
      if (settled) return
      settled = true
      if (code === 0 && isRegularFile(xml) && isRegularFile(bin)) {
        resolve({ xml, bin })
        return
      }
      const tail = errBuf.split('\n').map((l) => l.trim()).filter(Boolean).slice(-3).join(' | ')
      reject(new Error(`OpenVINO conversion failed (${code ?? sig})${tail ? `: ${tail}` : ''}`))
    })
  })
}

