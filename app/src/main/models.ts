import type { Catalog } from '@yogurt/picker'
import { lstatSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import type { LocalModel, ModelInventory, RemoveModelResult } from '../shared/models'
import { msg } from '../shared/i18n'
import type { Installed } from './setup'
import { openvinoEncoderCandidates, openvinoSidecarFiles } from './asr/openvino'
import { fileNameFor } from './downloader'

type ModelFile = { id: string; name: string; purpose: string; file: string; sha256: string; isWhisper?: boolean }
export type ModelActivity = { inUse: string[]; downloads: ReadonlyMap<string, number>; busy: boolean; installed?: Installed; parakeetOff?: boolean }

/** The catalog owns names and files; a new model family only needs an entry here. */
export function modelFiles(catalog: Catalog, installed?: Installed, parakeetOff = false): ModelFile[] {
  const whisperPurpose = (file: string) => {
    const is = (path?: string) => !!path && basename(path) === file
    if (!installed) return msg('Transcribes your meetings.')
    const parakeet = installed.parakeet && installed.lid && !parakeetOff
    if (parakeet && is(installed.lid)) return is(installed.asr)
      ? msg('Detects the language and transcribes when Parakeet can’t.')
      : msg('Detects the spoken language for transcription.')
    if (is(installed.asrMulti)) return msg('Transcribes other languages after the meeting.')
    if (is(installed.asr)) {
      if (parakeet) return msg('Transcribes languages Parakeet doesn’t cover and takes over if needed.')
      if (installed.asrMulti) return msg('Transcribes English.')
      return installed.asrAfterMeeting ? msg('Transcribes recordings after the meeting.') : msg('Transcribes your meetings.')
    }
    if (is(installed.lid)) return msg('Detects the spoken language for transcription.')
    if (installed.smallerAsr?.some(is)) return msg('Takes over if a larger transcription model is too slow.')
    return msg('A transcription model Yogurt isn’t using.')
  }
  return [
    ...(catalog.parakeet ? [{ id: catalog.parakeet.id, name: catalog.parakeet.name,
      purpose: msg('Transcribes English and 24 other languages.'), file: join('asr', fileNameFor(catalog.parakeet.url)), sha256: catalog.parakeet.sha256 }] : []),
    ...catalog.asr.map(m => ({
      id: m.id, name: m.name, purpose: whisperPurpose(fileNameFor(m.url)), file: join('asr', fileNameFor(m.url)), sha256: m.sha256, isWhisper: true,
    })),
    ...catalog.models.flatMap(m => m.builds.map(b => ({
      id: `${m.id}/${b.quant}`, name: m.builds.length > 1 ? `${m.name} (${b.quant})` : m.name,
      purpose: msg('Writes summaries and answers questions.'), file: join('llm', fileNameFor(b.url)), sha256: b.sha256,
    }))),
    { id: catalog.embedding.id, name: catalog.embedding.name, purpose: msg('Helps you search across meetings.'), file: join('embed', fileNameFor(catalog.embedding.url)), sha256: catalog.embedding.sha256 },
    // the voice model of Tell speakers apart (Settings → Beta): there only once that was switched on
    ...(catalog.voices ? [{ id: catalog.voices.id, name: catalog.voices.name, purpose: msg('Tells speakers apart after a meeting.'), file: join('voices', fileNameFor(catalog.voices.url)), sha256: catalog.voices.sha256 }] : []),
  ]
}

/** Selected models stay protected while idle too: a recording or queued job can load them at any time. */
export function modelsInUse(installed?: Installed, loadedNotes?: string): string[] {
  if (!installed) return loadedNotes ? [loadedNotes] : []
  return [installed.asr, installed.asrMulti, installed.parakeet, installed.lid, ...(installed.smallerAsr ?? []),
    installed.llm, installed.recommendedLlm, installed.embed, loadedNotes].filter((p): p is string => !!p)
}

type File = { path: string; bytes: number; regular: boolean }
function filesOnDisk(dir: string): File[] {
  try {
    return readdirSync(dir).flatMap(name => {
      const path = join(dir, name)
      try {
        const s = lstatSync(path)
        // Never follow a link, including a link to a folder outside the models directory.
        return s.isDirectory() ? filesOnDisk(path) : [{ path, bytes: s.size, regular: s.isFile() }]
      } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error }
    })
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error }
}

export function createModelStorage(o: { dir: string; catalog: Catalog; activity(): ModelActivity; sha256Override?: string }) {
  const definitions = modelFiles(o.catalog)
  const inspect = () => {
    const files = new Map(filesOnDisk(resolve(o.dir)).map(f => [f.path, f]))
    const activity = o.activity()
    const inUse = new Set(activity.inUse.map(p => resolve(p)))
    const downloads = new Map([...activity.downloads].map(([p, fraction]) => [resolve(p), fraction]))
    const entries: { row: LocalModel; files: File[]; modelPath?: string; verified?: boolean }[] = []
    const add = (
      model: Pick<LocalModel, 'id' | 'name' | 'purpose' | 'isWhisper' | 'openvino'>,
      owned: File[],
      using: boolean,
      fraction?: number,
      extra?: { modelPath?: string; verified?: boolean },
    ) => {
      owned.forEach(f => files.delete(f.path))
      entries.push({
        files: owned,
        modelPath: extra?.modelPath,
        verified: extra?.verified,
        row: {
          id: model.id, name: model.name, purpose: model.purpose, bytes: owned.reduce((n, f) => n + f.bytes, 0), inUse: using,
          ...(model.isWhisper ? { isWhisper: true } : {}),
          ...(model.openvino ? { openvino: true } : {}),
          ...(fraction !== undefined ? { fraction } : {}),
          ...(using ? { blocked: 'in-use' as const } : fraction !== undefined ? { blocked: 'downloading' as const } : activity.busy ? { blocked: 'busy' as const } : {}),
        },
      })
    }
    for (const model of modelFiles(o.catalog, activity.installed, activity.parakeetOff)) {
      const path = resolve(o.dir, model.file), marker = files.get(path + '.ok')
      const fraction = downloads.get(path)
      const verified = !!(files.get(path)?.regular && marker?.regular && marker.bytes <= 128
        && readFileSync(marker.path, 'utf8') === (o.sha256Override ?? model.sha256))
      if (!verified && fraction === undefined && !inUse.has(path)) continue
      const sidecars = model.isWhisper ? openvinoSidecarFiles(path) : []
      const owned = ['', '.ok', '.tested', ...(fraction !== undefined ? ['.part'] : [])]
        .map(suffix => files.get(path + suffix))
        .concat(sidecars.map(side => files.get(side)))
        .filter((f): f is File => !!f)
      if (!owned.length && fraction === undefined) continue
      const hasOpenVino = model.isWhisper && openvinoEncoderCandidates(path).some(c => files.get(c.xml)?.regular && files.get(c.bin)?.regular)
      add({ ...model, ...(hasOpenVino ? { openvino: true } : {}) }, owned, inUse.has(path), fraction, { modelPath: path, verified })
    }
    if (files.size) {
      const leftovers = [...files.values()]
      const paths = leftovers.map(f => f.path.replace(/\.(part|ok|tested)$/, ''))
      add({ id: 'unfinished', name: '', purpose: msg('Files left by older or unfinished downloads.') }, leftovers, leftovers.some(f => inUse.has(f.path) || inUse.has(f.path.replace(/\.(ok|tested)$/, ''))),
        paths.some(p => downloads.has(p)) ? 0 : undefined)
    }
    return entries
  }
  return {
    list(): ModelInventory {
      const models = inspect().map(e => e.row)
      return { models, bytes: models.reduce((n, m) => n + m.bytes, 0) }
    },
    whisperModels(): Array<{ id: string; name: string; path: string; hasOpenVino: boolean }> {
      return inspect()
        .filter((e): e is typeof e & { modelPath: string } => !!e.row.isWhisper && !!e.verified && !!e.modelPath)
        .map((e) => ({ id: e.row.id, name: e.row.name, path: e.modelPath, hasOpenVino: !!e.row.openvino }))
    },
    removeOpenVino(id: unknown): 'removed' | 'missing' | 'busy' | 'failed' {
      if (typeof id !== 'string') return 'missing'
      try {
        const entry = inspect().find(e => e.row.id === id)
        if (!entry || !entry.row.isWhisper || !entry.modelPath) return 'missing'
        if (entry.row.blocked === 'downloading' || entry.row.blocked === 'busy') return 'busy'
        const sidecarPaths = new Set(openvinoSidecarFiles(entry.modelPath))
        const existingSidecars = entry.files.filter(f => sidecarPaths.has(f.path))
        if (!existingSidecars.length) return 'missing'
        for (const f of existingSidecars) rmSync(f.path, { force: true })
        return 'removed'
      } catch (error) { console.warn('could not remove OpenVINO encoder files', error); return 'failed' }
    },
    remove(id: unknown): RemoveModelResult {
      if (typeof id !== 'string' || (id !== 'unfinished' && !definitions.some(m => m.id === id))) return 'missing'
      try {
        // Recheck on main, with no await between the guard and unlinking: loads cannot start in between.
        const entry = inspect().find(e => e.row.id === id)
        if (!entry) return 'missing'
        if (entry.row.blocked) return entry.row.blocked
        // Invalidate verification first if removing a later file fails.
        for (const f of entry.files.sort((a, b) => Number(b.path.endsWith('.ok')) - Number(a.path.endsWith('.ok')))) rmSync(f.path, { force: true })
        return 'removed'
      } catch (error) { console.warn('could not remove model files', error); return 'failed' }
    },
  }
}
