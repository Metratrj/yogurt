import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { OpenVinoSettings } from '../src/renderer/src/components/OpenVinoSettings'
import type { ModelInventory } from '../src/shared/models'
import type { OpenVinoStatus } from '../src/shared/openvino'

afterEach(() => {
  vi.unstubAllGlobals()
})

const baseStatus: OpenVinoStatus = {
  supported: true,
  compiled: true,
  devices: ['CPU', 'NPU'],
  npuAvailable: true,
  gpuAvailable: false,
  cacheDir: '/tmp/ov-cache',
  cacheBytes: 0,
  envOverride: null,
  asrEnvOverride: null,
  conversion: { state: 'idle' },
}

const sampleModels: ModelInventory = {
  bytes: 1_000_000,
  models: [
    { id: 'parakeet-tdt-0.6b-v3-q8_0', name: 'Parakeet', purpose: 'Transcribes English and 24 other languages.', bytes: 500_000, inUse: true },
    { id: 'whisper-large-v3-turbo-q5_0', name: 'Whisper large-v3-turbo', purpose: 'Transcribes your meetings.', bytes: 300_000, inUse: false, isWhisper: true, openvino: true },
    { id: 'whisper-base-q5_1', name: 'Whisper base', purpose: 'Takes over if a larger transcription model is too slow.', bytes: 200_000, inUse: false, isWhisper: true, openvino: false },
  ],
}

describe('OpenVinoSettings UI presentation', () => {
  it('hides completely on macOS', () => {
    vi.stubGlobal('window', { yogurt: { os: 'darwin' } })
    const html = renderToStaticMarkup(createElement(OpenVinoSettings, {
      onSpeechEngine() {},
      onToggleOpenVino() {},
      onOpenVinoDevice() {},
      initialStatus: baseStatus,
      initialModels: sampleModels,
    }))
    expect(html).toBe('')
  })

  it('renders speech engine selector, NPU detection, device selector, and model conversion counts on Windows and Linux', () => {
    vi.stubGlobal('window', { yogurt: { os: 'win32' } })
    const html = renderToStaticMarkup(createElement(OpenVinoSettings, {
      speechEngine: 'whisper',
      whisperOpenVino: true,
      whisperOpenVinoDevice: 'NPU,GPU',
      onSpeechEngine() {},
      onToggleOpenVino() {},
      onOpenVinoDevice() {},
      initialStatus: { ...baseStatus, gpuAvailable: true, devices: ['CPU', 'GPU', 'NPU'], cacheBytes: 17_800_000 },
      initialModels: sampleModels,
    }))
    expect(html).toContain('Speech &amp; hardware')
    expect(html).toContain('data-testid="settings-speech-engine"')
    expect(html).toContain('value="whisper" selected=""')
    expect(html).toContain('Intel NPU detected.')
    expect(html).toContain('data-testid="settings-openvino-device"')
    expect(html).toContain('value="NPU,GPU" selected=""')
    expect(html).toContain('1 of 2 downloaded Whisper models converted.')
    expect(html).toContain('data-testid="settings-openvino-convert-all"')
    expect(html).toContain('17.8 MB cached on disk for fast NPU startup.')
    expect(html).toContain('data-testid="settings-openvino-clear-cache"')
  })

  it('shows active conversion progress and Cancel action', () => {
    vi.stubGlobal('window', { yogurt: { os: 'linux' } })
    const html = renderToStaticMarkup(createElement(OpenVinoSettings, {
      onSpeechEngine() {},
      onToggleOpenVino() {},
      onOpenVinoDevice() {},
      initialStatus: {
        ...baseStatus,
        conversion: {
          state: 'converting',
          modelId: 'whisper-large-v3-turbo-q5_0',
          modelName: 'Whisper large-v3-turbo',
          step: 17,
          totalSteps: 34,
          currentIndex: 1,
          totalModels: 1,
        },
      },
      initialModels: sampleModels,
    }))
    expect(html).toContain('Converting Whisper large-v3-turbo (50%)…')
    expect(html).toContain('aria-valuenow="50"')
    expect(html).toContain('data-testid="settings-openvino-cancel"')
    expect(html).not.toContain('data-testid="settings-openvino-convert-all"')
  })

  it('hides device selector and disables toggle when OpenVINO was not compiled into whisper-server', () => {
    vi.stubGlobal('window', { yogurt: { os: 'linux' } })
    const html = renderToStaticMarkup(createElement(OpenVinoSettings, {
      onSpeechEngine() {},
      onToggleOpenVino() {},
      onOpenVinoDevice() {},
      initialStatus: { ...baseStatus, compiled: false, devices: [], npuAvailable: false },
      initialModels: sampleModels,
    }))
    expect(html).toContain('This build of Yogurt does not include OpenVINO support.')
    expect(html).not.toContain('data-testid="settings-openvino-device"')
    expect(html).not.toContain('data-testid="settings-openvino-convert-all"')
  })
})
