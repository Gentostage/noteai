import { randomUUID } from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import { setResponseHeaders, type H3Event } from 'h3'
import type { Pool } from 'pg'
import { prepareExport } from '../export'
import { HttpError } from './errors'

type Job = {
  id: string
  session: string | null
  controller: AbortController
  archive?: Awaited<ReturnType<typeof prepareExport>>
  waiting?: NodeJS.Timeout
}

// Подготовку запрашивает интерфейс, ZIP забирает штатный менеджер загрузок
// браузера. Оба запроса требуют той же сессии, ID сам по себе прав не даёт.
export function exportRoutes(pool: Pool, timeZone: string, currency: string) {
  let current: Job | undefined
  let closed = false

  async function release(job: Job) {
    clearTimeout(job.waiting)
    if (job === current) current = undefined
    try { await job.archive?.dispose() }
    catch { console.error('NoteAI: не удалось удалить временные файлы экспорта.') }
  }

  async function prepare(event: H3Event, session: string | null) {
    if (closed) throw new HttpError(503, 'BUSY', 'Сервер завершает работу.')
    if (current) throw new HttpError(409, 'BUSY', 'Уже идёт выгрузка. Дождитесь её завершения.')
    const job: Job = { id: randomUUID(), session, controller: new AbortController() }
    current = job
    const { res } = event.node
    const cancel = () => {
      if (!res.writableFinished) {
        job.controller.abort()
        if (job.waiting) void release(job)
      }
    }
    res.once('close', cancel)
    try {
      if (res.destroyed) cancel()
      job.archive = await prepareExport({ pool, timeZone, currency }, job.controller.signal)
      job.controller.signal.throwIfAborted()
      job.waiting = setTimeout(() => { void release(job) }, 60_000).unref()
      return { id: job.id, name: job.archive.name }
    }
    catch {
      await release(job)
      throw new HttpError(500, 'EXPORT_FAILED', 'Не удалось подготовить архив. Попробуйте ещё раз.')
    }
  }

  async function download(event: H3Event, session: string | null, id: string) {
    const job = current
    if (!job?.waiting || !job.archive || job.session !== session || job.id !== id) {
      throw new HttpError(404, 'NOT_FOUND', 'Архив недоступен. Запросите его заново в профиле.')
    }
    clearTimeout(job.waiting)
    job.waiting = undefined
    const { res } = event.node
    const cancel = () => {
      if (!res.writableFinished) job.controller.abort()
    }
    res.once('close', cancel)
    try {
      setResponseHeaders(event, {
        'Cache-Control': 'private, no-store',
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="${job.archive.name}"; filename*=UTF-8''${encodeURIComponent(job.archive.name)}`,
        'X-Content-Type-Options': 'nosniff',
        'Cross-Origin-Resource-Policy': 'same-origin',
      })
      await pipeline(job.archive.stream, res, { signal: job.controller.signal })
    }
    finally {
      res.off('close', cancel)
      await release(job)
    }
  }

  function close() {
    closed = true
    current?.controller.abort()
    if (current?.waiting) void release(current)
  }

  return { prepare, download, close, active: () => !!current }
}
