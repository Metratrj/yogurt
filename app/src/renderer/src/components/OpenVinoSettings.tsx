import { ChevronDown } from './Icons'
import { useEffect, useState } from 'react'
import { t } from '../../../shared/i18n'
import type { ModelInventory } from '../../../shared/models'
import type { OpenVinoDevice, OpenVinoStatus, SpeechEngine } from '../../../shared/openvino'
import { notesPercent } from '../notesSetup'
import { modelSize } from './ModelsSettings'
import { SettingsToggle } from './SettingsToggle'

export type OpenVinoSettingsProps = {
  speechEngine?: SpeechEngine
  whisperOpenVino?: boolean
  whisperOpenVinoDevice?: OpenVinoDevice
  disabled?: boolean
  busy?: (id: string) => boolean
  onSpeechEngine: (engine: SpeechEngine) => void
  onToggleOpenVino: (on: boolean) => void
  onOpenVinoDevice: (device: OpenVinoDevice) => void
  /** Optional overrides used in SSR unit tests */
  initialStatus?: OpenVinoStatus
  initialModels?: ModelInventory
}

export function OpenVinoSettings({
  speechEngine = 'auto',
  whisperOpenVino = true,
  whisperOpenVinoDevice = 'NPU',
  disabled = false,
  busy = () => false,
  onSpeechEngine,
  onToggleOpenVino,
  onOpenVinoDevice,
  initialStatus,
  initialModels,
}: OpenVinoSettingsProps) {
  const os = typeof window === 'undefined' ? 'linux' : window.yogurt?.os
  if (os === 'darwin') return null

  const [status, setStatus] = useState<OpenVinoStatus | undefined>(initialStatus)
  const [models, setModels] = useState<ModelInventory | undefined>(initialModels)
  const [error, setError] = useState<string>()
  const [clearing, setClearing] = useState(false)

  useEffect(() => {
    const ov = window.yogurt?.openvino
    if (!ov) return
    let active = true
    const refreshModels = () => void window.yogurt.models.list().then((inv) => { if (active) setModels(inv) }).catch(() => {})
    void ov.status().then((s) => { if (active) setStatus(s) }).catch(() => {})
    refreshModels()
    const off = ov.onState((s) => {
      if (!active) return
      setStatus(s)
      if (s.conversion.state === 'idle') refreshModels()
    })
    return () => { active = false; off() }
  }, [])

  const whisperModels = models?.models.filter((m) => m.isWhisper) ?? []
  const readyCount = whisperModels.filter((m) => m.openvino).length
  const totalCount = whisperModels.length
  const converting = status?.conversion.state === 'converting' ? status.conversion : undefined
  const convFraction = converting && converting.totalSteps > 0 ? converting.step / converting.totalSteps : 0
  const compiled = status?.compiled ?? false
  const engineLocked = !!status?.asrEnvOverride
  const ovLocked = !!status?.envOverride
  const ovOn = status?.envOverride
    ? false
    : whisperOpenVino && compiled

  const hwDescription = status?.envOverride
    ? t('Overridden by the {name} environment variable.', { name: status.envOverride })
    : status && !status.compiled
      ? t('This build of Yogurt does not include OpenVINO support.')
      : status?.npuAvailable
        ? t('Intel NPU detected. Offloads Whisper speech encoding to your NPU with automatic CPU fallback.')
        : status?.devices.length
          ? t('Available OpenVINO devices: {devices}. Automatically falls back to CPU if no NPU driver is available.', { devices: status.devices.join(', ') })
          : t('Checking available OpenVINO hardware…')

  const convertAll = async () => {
    setError(undefined)
    try {
      const r = await window.yogurt.openvino.convertAll()
      if (!r.ok && r.error !== 'cancelled') setError(t('Yogurt couldn’t convert this model for OpenVINO.'))
      const [nextStatus, nextModels] = await Promise.all([window.yogurt.openvino.status(), window.yogurt.models.list()])
      setStatus(nextStatus)
      setModels(nextModels)
    } catch {
      setError(t('Yogurt couldn’t convert this model for OpenVINO.'))
    }
  }

  const clearCache = async () => {
    setClearing(true)
    setError(undefined)
    try {
      await window.yogurt.openvino.clearCache()
      setStatus(await window.yogurt.openvino.status())
    } finally {
      setClearing(false)
    }
  }

  return <>
    <h2 className="settings-section-heading">{t('Speech & hardware')}</h2>
    <div data-testid="settings-openvino" className="settings-group">
      <div className="settings-row">
        <div className="settings-row-copy">
          <label htmlFor="settings-speech-engine" className="settings-label">{t('Speech engine')}</label>
          <p id="speech-engine-description" className="settings-description">
            {status?.asrEnvOverride
              ? t('Overridden by the {name} environment variable.', { name: status.asrEnvOverride })
              : t('Automatic uses NVIDIA Parakeet for 25 European languages and Whisper for the rest. Switch to Whisper everywhere to run speech encoding on Intel NPU.')}
          </p>
        </div>
        <span className="settings-select-wrap">
          <select
            id="settings-speech-engine"
            data-testid="settings-speech-engine"
            aria-describedby="speech-engine-description"
            className="settings-select"
            value={status?.asrEnvOverride ? 'whisper' : speechEngine}
            disabled={disabled || engineLocked || busy('settings-speech-engine-retry')}
            onChange={(e) => onSpeechEngine(e.target.value as SpeechEngine)}
          >
            <option value="auto">{t('Automatic (Parakeet + Whisper)')}</option>
            <option value="whisper">{t('Whisper (all languages)')}</option>
          </select>
          <ChevronDown size={14} aria-hidden="true" />
        </span>
      </div>

      <div className="settings-row">
        <div className="settings-row-copy">
          <label htmlFor="settings-openvino-toggle" className="settings-label">{t('Intel NPU acceleration (OpenVINO)')}</label>
          <p id="openvino-toggle-description" className="settings-description">{hwDescription}</p>
        </div>
        <SettingsToggle
          id="settings-openvino-toggle"
          data-testid="settings-openvino-toggle"
          role="switch"
          aria-checked={status?.envOverride ? whisperOpenVino : ovOn}
          aria-describedby="openvino-toggle-description"
          disabled={disabled || ovLocked || (status !== undefined && !status.compiled) || busy('settings-whisper-openvino-retry')}
          onClick={() => onToggleOpenVino(!whisperOpenVino)}
          className="settings-toggle"
        >
          <span className="settings-toggle-knob" />
        </SettingsToggle>
      </div>

      {(compiled && whisperOpenVino) && <div className="settings-row">
        <div className="settings-row-copy">
          <label htmlFor="settings-openvino-device" className="settings-label">{t('OpenVINO device')}</label>
          <p id="openvino-device-description" className="settings-description">{t('Select which OpenVINO device runs the Whisper encoder.')}</p>
        </div>
        <span className="settings-select-wrap">
          <select
            id="settings-openvino-device"
            data-testid="settings-openvino-device"
            aria-describedby="openvino-device-description"
            className="settings-select"
            value={whisperOpenVinoDevice}
            disabled={disabled || ovLocked || busy('settings-whisper-openvino-device-retry')}
            onChange={(e) => onOpenVinoDevice(e.target.value as OpenVinoDevice)}
          >
            <option value="NPU">{t('Intel NPU (CPU fallback)')}</option>
            <option value="NPU,GPU">{t('Intel NPU, then GPU')}</option>
            <option value="GPU">{t('Intel GPU')}</option>
            <option value="CPU">{t('OpenVINO CPU')}</option>
          </select>
          <ChevronDown size={14} aria-hidden="true" />
        </span>
      </div>}

      {compiled && <div className="settings-row">
        <div className="settings-row-copy">
          <p className="settings-label">{t('OpenVINO encoder models')}</p>
          <p className="settings-description">
            {converting
              ? t('Converting {name} ({percent})…', { name: converting.modelName, percent: notesPercent(convFraction) })
              : totalCount === 0
                ? t('No downloaded Whisper models to convert yet.')
                : t('{ready} of {total} downloaded Whisper models converted.', { ready: String(readyCount), total: String(totalCount) })}
          </p>
          {converting && <div className="notes-download-progress" role="progressbar" aria-label={converting.modelName} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.floor(convFraction * 100)}>
            <span style={{ width: `${Math.floor(convFraction * 100)}%` }} />
          </div>}
          {error && <p role="alert" className="settings-description text-danger">{error}</p>}
        </div>
        {converting
          ? <button data-testid="settings-openvino-cancel" className="workspace-button settings-action" onClick={() => window.yogurt.openvino.cancel()}>{t('Cancel')}</button>
          : <button data-testid="settings-openvino-convert-all" className="workspace-button settings-action" disabled={totalCount === 0 || readyCount >= totalCount} onClick={() => void convertAll()}>{t('Convert models')}</button>}
      </div>}

      {compiled && status && status.cacheBytes > 0 && <div className="settings-row">
        <div className="settings-row-copy">
          <p className="settings-label">{t('OpenVINO compiled cache')}</p>
          <p className="settings-description">{t('{size} cached on disk for fast NPU startup.', { size: modelSize(status.cacheBytes) })}</p>
        </div>
        <button data-testid="settings-openvino-clear-cache" className="workspace-button settings-action" disabled={clearing || !!converting} onClick={() => void clearCache()}>
          {clearing ? t('Clearing…') : t('Clear cache')}
        </button>
      </div>}
    </div>
  </>
}
