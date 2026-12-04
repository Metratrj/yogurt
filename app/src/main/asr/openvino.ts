import { statSync } from 'node:fs'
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
 * Preferred OpenVINO encoder device specification (`NPU`, `NPU,GPU`, `CPU`, or `OFF`).
 */
export function openvinoDevicePref(env: Record<string, string | undefined> = process.env): string {
  const toggle = env.YOGURT_WHISPER_OPENVINO?.trim().toLowerCase()
  if (toggle === '0' || toggle === 'false' || toggle === 'off') return 'OFF'
  const explicit = env.YOGURT_WHISPER_OPENVINO_DEVICE?.trim()
  if (explicit) return explicit
  const gpuFallback = env.YOGURT_WHISPER_OPENVINO_GPU_FALLBACK?.trim().toLowerCase()
  if (gpuFallback === '1' || gpuFallback === 'true') return 'NPU,GPU'
  return 'NPU'
}
