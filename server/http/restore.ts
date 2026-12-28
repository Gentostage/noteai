import { getHeader, type H3Event } from 'h3'
import { z } from 'zod'
import { EngineError, parse } from '../engine/errors'
import type { ExportSettings } from '../export'
import { replaceArchive } from '../restore'
import { availableBackups } from '../restore/backups'
import { inspectArchive, type Prepared } from '../restore/preview'
import { archiveLimits } from '../restore/zip'
import { readJson } from './body'
import { HttpError } from './errors'

const request = z.strictObject({ id: z.uuid() })
type Preview = { archive: Prepared, session: string | null, expiry: NodeJS.Timeout }

export function restoreRoutes(settings: ExportSettings, exporting: () => boolean, restored: (generation: string, windowId?: string) => void) {
  let selected: Preview | undefined
  let working = false
  const stop = new AbortController()

  async function release() {
    const job = selected
    selected = undefined
    if (!job) return
    clearTimeout(job.expiry)
    try { await job.archive.dispose() }
    catch { console.error('NoteAI: не удалось убрать временный архив.') }
  }

  async function preview(event: H3Event, session: string | null) {
    const { req, res } = event.node
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, stop.signal])
    const cancel = () => {
      if (res.writableFinished) return
      controller.abort()
      if (selected && !working) void release()
    }
    res.once('close', cancel)
    try {
      if (Number(getHeader(event, 'content-length')) > archiveLimits.upload) {
        throw new HttpError(413, 'BODY_TOO_LARGE', 'Размер архива превышает 2 ГиБ.')
      }
      if (getHeader(event, 'content-type')?.split(';')[0]?.trim() !== 'application/zip') {
        throw new HttpError(415, 'CONTENT_TYPE', 'Выберите ZIP из профиля NoteAI.')
      }
      if (res.destroyed) controller.abort()
      const archive = await inspectArchive(req.iterator({ destroyOnReturn: false }), signal, settings.pool)
      selected = { archive, session, expiry: timeout() }
      signal.throwIfAborted()
      return archive.preview
    }
    catch (error) {
      req.resume()
      await release()
      throw error
    }
  }

  const timeout = () => setTimeout(() => { void release() }, 15 * 60_000).unref()

  async function handle(event: H3Event, path: string, session: string | null, windowId?: string) {
    if (path === 'GET /api/restore') return { backups: await availableBackups(settings.pool) }
    if (!['POST /api/restore/preview', 'POST /api/restore/cancel', 'POST /api/restore/apply', 'POST /api/restore/undo'].includes(path)) {
      throw new HttpError(404, 'NOT_FOUND', 'Маршрут не найден.')
    }
    if (working || stop.signal.aborted) throw new EngineError('BUSY', 'Восстановление уже идёт.')
    working = true
    try {
      if (path === 'POST /api/restore/preview') {
        if (selected) throw new EngineError('BUSY', 'Завершите или отмените предыдущую загрузку архива.')
        return await preview(event, session)
      }
      const { id } = parse(request, await readJson(event, 1))
      const own = selected?.session === session && selected.archive.preview.id === id
      if (path === 'POST /api/restore/cancel') {
        if (own) await release()
        return { ok: true }
      }
      const apply = path === 'POST /api/restore/apply'
      if (apply && !own) throw new HttpError(410, 'GONE', 'Архив больше недоступен. Выберите его заново.')
      if (exporting()) throw new EngineError('BUSY', 'Дождитесь окончания выгрузки архива.')
      const job = selected
      if (job) clearTimeout(job.expiry)
      try {
        const result = await replaceArchive(settings, apply ? job!.archive : id, stop.signal)
        restored(result.generation, windowId)
        await release()
        return result
      }
      catch (error) {
        if (job && !stop.signal.aborted && error instanceof EngineError && error.code === 'BUSY') job.expiry = timeout()
        else await release()
        throw error
      }
    }
    finally { working = false }
  }

  function close() {
    stop.abort()
    if (!working) void release()
  }

  return { handle, close, active: () => working || !!selected }
}
