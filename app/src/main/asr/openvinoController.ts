import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import type { OpenVinoConversionState, OpenVinoStatus } from '../../shared/openvino'
import {
  convertOpenVinoEncoder,
  dirSizeBytes,
  openvinoBinPath,
  openvinoEnvOverride,
  openvinoTargetXmlPath,
  probeOpenVinoDevices,
} from './openvino'

export type OpenVinoModelEntry = {
  id: string
  name: string
  path: string
  hasOpenVino: boolean
}

export type OpenVinoControllerDeps = {
  platform?: string
  fake?: boolean
  whisperServer: () => string
  cacheDir: string
  env?: Record<string, string | undefined>
  busy: () => boolean
  releaseSpeech: () => Promise<void>
  whisperModels: () => OpenVinoModelEntry[]
  removeOpenVinoFiles: (id: string) => 'removed' | 'missing' | 'busy' | 'failed'
  onChanged?: () => void
  onState?: (status: OpenVinoStatus) => void
  probe?: (binary: string) => Promise<{ compiled: boolean; devices: string[] }>
  convert?: typeof convertOpenVinoEncoder
  dirSize?: (dir: string) => number
  rmCache?: (dir: string) => void
}

export function createOpenVinoController(deps: OpenVinoControllerDeps) {
  const platform = deps.platform ?? process.platform
  const supported = platform !== 'darwin'
  const env = deps.env ?? process.env
  const probeFn = deps.probe ?? probeOpenVinoDevices
  const dirSizeFn = deps.dirSize ?? dirSizeBytes
  const rmCacheFn = deps.rmCache ?? ((dir: string) => rmSync(dir, { recursive: true, force: true }))
  const convertFn = deps.convert ?? (deps.fake
    ? async (o: Parameters<typeof convertOpenVinoEncoder>[0]) => {
      const xml = o.outputXml ?? openvinoTargetXmlPath(o.modelPath)
      const bin = openvinoBinPath(xml)
      mkdirSync(dirname(xml), { recursive: true })
      o.onProgress?.(1, 2)
      writeFileSync(xml, '<net/>')
      writeFileSync(bin, 'fake-openvino-weights')
      o.onProgress?.(2, 2)
      return { xml, bin }
    }
    : convertOpenVinoEncoder)

  let probeCache: { compiled: boolean; devices: string[] } | undefined
  let probePending: Promise<{ compiled: boolean; devices: string[] }> | undefined
  let conversion: OpenVinoConversionState = { state: 'idle' }
  let abortCtrl: AbortController | undefined

  const ensureProbe = async (): Promise<{ compiled: boolean; devices: string[] }> => {
    if (!supported) return { compiled: false, devices: [] }
    if (probeCache) return probeCache
    if (!probePending) {
      probePending = (async () => {
        if (deps.fake) return { compiled: true, devices: ['CPU', 'NPU'] }
        const bin = deps.whisperServer()
        if (!existsSync(bin)) return { compiled: false, devices: [] }
        return await probeFn(bin)
      })().then((res) => {
        probeCache = res
        return res
      }).finally(() => {
        probePending = undefined
      })
    }
    return probePending
  }

  const buildStatus = async (): Promise<OpenVinoStatus> => {
    const probed = await ensureProbe()
    const devices = probed.devices
    return {
      supported,
      compiled: supported && probed.compiled,
      devices,
      npuAvailable: devices.some((d) => d === 'NPU' || d.startsWith('NPU.')),
      gpuAvailable: devices.some((d) => d === 'GPU' || d.startsWith('GPU.')),
      cacheDir: deps.cacheDir,
      cacheBytes: supported ? dirSizeFn(deps.cacheDir) : 0,
      envOverride: openvinoEnvOverride(env),
      asrEnvOverride: env.YOGURT_ASR?.trim().toLowerCase() === 'whisper' ? 'YOGURT_ASR' : null,
      conversion,
    }
  }

  const emit = async () => {
    deps.onState?.(await buildStatus())
  }

  const runTargets = async (targets: OpenVinoModelEntry[]): Promise<{ ok: true; converted: number } | { ok: false; error: string }> => {
    if (!supported) return { ok: false, error: 'unsupported' }
    if (deps.busy() || conversion.state === 'converting') return { ok: false, error: 'busy' }
    const probed = await ensureProbe()
    if (!probed.compiled) return { ok: false, error: 'not-compiled' }

    const bin = deps.whisperServer()
    abortCtrl = new AbortController()
    const signal = abortCtrl.signal
    let converted = 0
    try {
      for (let idx = 0; idx < targets.length; idx++) {
        signal.throwIfAborted()
        const target = targets[idx]
        conversion = {
          state: 'converting',
          modelId: target.id,
          modelName: target.name || basename(target.path),
          step: 0,
          totalSteps: 1,
          currentIndex: idx + 1,
          totalModels: targets.length,
        }
        await emit()
        let lastStep = -1
        await convertFn({
          binary: bin,
          modelPath: target.path,
          signal,
          onProgress: (done, total) => {
            if (signal.aborted || done === lastStep) return
            lastStep = done
            conversion = {
              state: 'converting',
              modelId: target.id,
              modelName: target.name || basename(target.path),
              step: done,
              totalSteps: Math.max(done, total),
              currentIndex: idx + 1,
              totalModels: targets.length,
            }
            void emit()
          },
        })
        converted++
      }
      await deps.releaseSpeech()
      deps.onChanged?.()
      conversion = { state: 'idle' }
      await emit()
      return { ok: true, converted }
    } catch (err) {
      const aborted = signal.aborted || (err instanceof Error && err.name === 'AbortError')
      if (converted > 0) {
        await deps.releaseSpeech()
        deps.onChanged?.()
      }
      conversion = { state: 'idle' }
      await emit()
      return {
        ok: false,
        error: aborted ? 'cancelled' : (err instanceof Error ? err.message : String(err)),
      }
    } finally {
      abortCtrl = undefined
    }
  }

  return {
    status: buildStatus,
    async convertModel(id: unknown): Promise<{ ok: true } | { ok: false; error: string }> {
      if (typeof id !== 'string') return { ok: false, error: 'missing' }
      const target = deps.whisperModels().find((m) => m.id === id)
      if (!target) return { ok: false, error: 'missing' }
      const r = await runTargets([target])
      return r.ok ? { ok: true } : r
    },
    async convertAll(): Promise<{ ok: true; converted: number } | { ok: false; error: string }> {
      const pending = deps.whisperModels().filter((m) => !m.hasOpenVino)
      if (!pending.length) return { ok: true, converted: 0 }
      return await runTargets(pending)
    },
    cancel(): void {
      abortCtrl?.abort()
    },
    async removeEncoder(id: unknown): Promise<'removed' | 'missing' | 'busy' | 'failed'> {
      if (typeof id !== 'string') return 'missing'
      if (deps.busy() || conversion.state === 'converting') return 'busy'
      await deps.releaseSpeech()
      const res = deps.removeOpenVinoFiles(id)
      if (res === 'removed') {
        deps.onChanged?.()
        await emit()
      }
      return res
    },
    async clearCache(): Promise<{ ok: boolean; freedBytes: number }> {
      if (!supported) return { ok: false, freedBytes: 0 }
      if (deps.busy() || conversion.state === 'converting') return { ok: false, freedBytes: 0 }
      await deps.releaseSpeech()
      const before = dirSizeFn(deps.cacheDir)
      try {
        rmCacheFn(deps.cacheDir)
        await emit()
        return { ok: true, freedBytes: before }
      } catch (err) {
        console.warn('could not clear OpenVINO cache', err)
        return { ok: false, freedBytes: 0 }
      }
    },
  }
}
