import { useEffect, useState } from 'react'
import { language, t } from '../../../shared/i18n'
import type { LocalModel, ModelBlock, ModelInventory } from '../../../shared/models'
import type { OpenVinoStatus } from '../../../shared/openvino'
import { notesPercent } from '../notesSetup'
import { LoadingContent } from './LoadingContent'
import { Modal, ModalClose } from './Modal'
import { InlineError } from './InlineError'

export function modelSize(bytes: number) {
  const unit = bytes >= 1e9 ? 'gigabyte' : bytes >= 1e6 ? 'megabyte' : bytes >= 1e3 ? 'kilobyte' : 'byte'
  const divisor = bytes >= 1e9 ? 1e9 : bytes >= 1e6 ? 1e6 : bytes >= 1e3 ? 1e3 : 1
  return new Intl.NumberFormat(language(), { style: 'unit', unit, unitDisplay: 'short', maximumFractionDigits: 1 }).format(bytes / divisor)
}

const modelName = (model: LocalModel) => model.id === 'unfinished' ? t('Unfinished downloads') : model.name
const blockedCopy = (reason: ModelBlock) => ({
  'in-use': t('Yogurt is using this model, so it can’t be removed.'),
  downloading: t('This download needs to finish before you can remove it.'),
  busy: t('Yogurt is preparing models, so they can’t be removed yet.'),
})[reason]

export function ModelsSettings({ initialOvStatus }: { initialOvStatus?: OpenVinoStatus }) {
  const [inventory, setInventory] = useState<ModelInventory>()
  const [failed, setFailed] = useState(false)
  const [selected, setSelected] = useState<LocalModel>()
  const [ovStatus, setOvStatus] = useState<OpenVinoStatus | undefined>(initialOvStatus)
  const [ovError, setOvError] = useState<string>()
  const allowOpenVino = (typeof window === 'undefined' ? 'linux' : window.yogurt?.os) !== 'darwin'
    && (ovStatus === undefined || ovStatus.compiled)
  useEffect(() => {
    let stopped = false, timer: ReturnType<typeof setTimeout>
    const refresh = async () => {
      try {
        const next = await window.yogurt.models.list()
        if (!stopped) { setInventory(next); setFailed(false) }
      } catch { if (!stopped) setFailed(true) }
      finally { if (!stopped) timer = setTimeout(() => void refresh(), 1000) }
    }
    void refresh()
    const ov = window.yogurt?.openvino
    let offOv: (() => void) | undefined
    if (ov) {
      void ov.status().then((s) => { if (!stopped) setOvStatus(s) }).catch(() => {})
      offOv = ov.onState((s) => {
        if (stopped) return
        setOvStatus(s)
        if (s.conversion.state === 'idle') void window.yogurt.models.list().then((next) => { if (!stopped) setInventory(next) }).catch(() => {})
      })
    }
    return () => { stopped = true; clearTimeout(timer); offOv?.() }
  }, [])
  const convert = async (id: string) => {
    setOvError(undefined)
    try {
      const r = await window.yogurt.openvino.convert(id)
      if (!r.ok && r.error !== 'cancelled') setOvError(t('Yogurt couldn’t convert this model for OpenVINO.'))
      const [nextInv, nextOv] = await Promise.all([window.yogurt.models.list(), window.yogurt.openvino.status()])
      setInventory(nextInv)
      setOvStatus(nextOv)
    } catch {
      setOvError(t('Yogurt couldn’t convert this model for OpenVINO.'))
    }
  }
  const removeOv = async (id: string) => {
    setOvError(undefined)
    try {
      await window.yogurt.openvino.removeEncoder(id)
      const [nextInv, nextOv] = await Promise.all([window.yogurt.models.list(), window.yogurt.openvino.status()])
      setInventory(nextInv)
      setOvStatus(nextOv)
    } catch {
      setOvError(t('Yogurt couldn’t remove these files.'))
    }
  }
  // A confirmation stays current if a download finishes or a model becomes needed while it is open.
  const confirming = selected && (inventory?.models.find(m => m.id === selected.id) ?? selected)
  const converting = ovStatus?.conversion.state === 'converting' ? ovStatus.conversion : undefined
  const anyConverting = !!converting
  return <section aria-labelledby="models-heading" data-testid="settings-models">
    <div className="settings-models-heading">
      <h2 id="models-heading" className="settings-section-heading">{t('Models')}</h2>
      {inventory && <span className="settings-description settings-model-size">{t('{size} on disk', { size: modelSize(inventory.bytes) })}</span>}
    </div>
    {failed && <p role="alert" className="settings-description">{t('Yogurt couldn’t read the model files.')}</p>}
    {ovError && <p role="alert" className="settings-description text-danger">{ovError}</p>}
    <LoadingContent pending={!inventory && !failed} skeleton={<div className="settings-group"><div className="settings-row"><div className="settings-row-copy"><p className="settings-label">{t('Models')}</p><p className="settings-description">{t('Writes summaries and answers questions.')}</p></div></div></div>}>
      {inventory && <div className="settings-group">
        {inventory.models.length ? inventory.models.map(model => {
          const name = modelName(model)
          const progress = model.fraction === undefined ? undefined : Math.floor(model.fraction * 100)
          const isConvertingThis = converting?.modelId === model.id
          const convFraction = isConvertingThis && converting.totalSteps > 0 ? converting.step / converting.totalSteps : 0
          const convPercent = Math.floor(convFraction * 100)
          const canConvertOv = allowOpenVino && !!model.isWhisper && model.blocked !== 'downloading' && model.blocked !== 'busy'
          return <div key={model.id} className="settings-row settings-model-row">
            <div className="settings-row-copy">
              <p className="settings-label settings-model-name" title={name}>{name}</p>
              <p className="settings-description">{t(model.purpose)}</p>
              <p className="settings-description settings-model-size">{modelSize(model.bytes)}{model.openvino ? <> · OpenVINO</> : null}{model.inUse ? <> · {t('In use')}</> : model.blocked === 'busy' ? <> · {t('Preparing…')}</> : null}</p>
              {progress !== undefined && <>
                <p className="settings-description">{t('Downloading · {percent}', { percent: notesPercent(model.fraction!) })}</p>
                <div className="notes-download-progress" role="progressbar" aria-label={name} aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress}>
                  <span style={{ width: `${progress}%` }} />
                </div>
              </>}
              {isConvertingThis && <>
                <p className="settings-description">{t('Converting for OpenVINO · {percent}', { percent: notesPercent(convFraction) })}</p>
                <div className="notes-download-progress" role="progressbar" aria-label={name} aria-valuemin={0} aria-valuemax={100} aria-valuenow={convPercent}>
                  <span style={{ width: `${convPercent}%` }} />
                </div>
              </>}
            </div>
            {(canConvertOv || !model.blocked) && <div className="settings-row-actions">
              {isConvertingThis
                ? <button className="workspace-button settings-action" onClick={() => window.yogurt.openvino.cancel()}>{t('Cancel')}</button>
                : canConvertOv && (model.openvino
                  ? <button className="workspace-button settings-action" disabled={anyConverting} aria-label={`${t('Remove OpenVINO')} ${name}`} onClick={() => void removeOv(model.id)}>{t('Remove OpenVINO')}</button>
                  : <button className="workspace-button settings-action" disabled={anyConverting} aria-label={`${t('Convert for OpenVINO')} ${name}`} onClick={() => void convert(model.id)}>{t('Convert for OpenVINO')}</button>)}
              {!model.blocked && <button className="workspace-button settings-action" disabled={isConvertingThis} aria-label={t('Remove {name}', { name })} onClick={() => setSelected(model)}>{t('Remove')}</button>}
            </div>}
          </div>
        }) : <p className="settings-row settings-description">{t('No downloaded models on this computer.')}</p>}
      </div>}
    </LoadingContent>
    {confirming && <RemoveModel model={confirming} onCancel={() => setSelected(undefined)} onRemoved={() => {
      setInventory(current => current && { models: current.models.filter(m => m.id !== confirming.id), bytes: current.bytes - confirming.bytes })
      setSelected(undefined)
    }} />}
  </section>
}

function RemoveModel({ model, onCancel, onRemoved }: { model: LocalModel; onCancel(): void; onRemoved(): void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const remove = async () => {
    setBusy(true); setError(undefined)
    try {
      const result = await window.yogurt.models.remove(model.id)
      if (result === 'removed' || result === 'missing') { onRemoved(); return }
      setError(result === 'failed' ? t('Yogurt couldn’t remove these files.') : blockedCopy(result))
    } catch { setError(t('Yogurt couldn’t remove these files.')) }
    finally { setBusy(false) }
  }
  return <Modal testId="model-remove-confirm" role="alertdialog" title={t('Remove “{name}”?', { name: modelName(model) })}
    description={model.blocked ? blockedCopy(model.blocked) : model.id === 'unfinished'
      ? t('Your models keep working, and unfinished downloads restart if needed.')
      : t('Your current models keep working, and Yogurt downloads this one again if needed.')}
    onCancel={onCancel} busy={busy}>
    {error && <InlineError testId="model-remove-error" className="inline-error-in-dialog"><span>{error}</span></InlineError>}
    <div className="modal-actions">
      {!model.blocked && <button className="modal-button danger" disabled={busy} onClick={() => void remove()}>{busy ? t('Removing…') : t('Remove')}</button>}
      <ModalClose data-dialog-cancel className="workspace-button" disabled={busy}>{model.blocked ? t('Close') : t('Cancel')}</ModalClose>
    </div>
  </Modal>
}
