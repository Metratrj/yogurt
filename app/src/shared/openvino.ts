export const OPENVINO_DEVICES = ['NPU', 'NPU,GPU', 'GPU', 'CPU'] as const
export type OpenVinoDevice = (typeof OPENVINO_DEVICES)[number]
export type SpeechEngine = 'auto' | 'whisper'

export type OpenVinoConversionState =
  | { state: 'idle' }
  | {
    state: 'converting'
    modelId: string
    modelName: string
    step: number
    totalSteps: number
    currentIndex: number
    totalModels: number
  }

export type OpenVinoStatus = {
  supported: boolean
  compiled: boolean
  devices: string[]
  npuAvailable: boolean
  gpuAvailable: boolean
  cacheDir: string
  cacheBytes: number
  envOverride: string | null
  asrEnvOverride: string | null
  conversion: OpenVinoConversionState
}

export function isOpenVinoDevice(value: unknown): value is OpenVinoDevice {
  return typeof value === 'string' && (OPENVINO_DEVICES as readonly string[]).includes(value)
}
