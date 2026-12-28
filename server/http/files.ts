import { pipeline } from 'node:stream/promises'
import { getHeader, getQuery, setResponseHeaders, type H3Event } from 'h3'
import type { Pool } from 'pg'
import { z } from 'zod'
import { messageSchema } from '../../shared/commands'
import { isPicture, maxFileSize } from '../../shared/files'
import { db } from '../db'
import { parse } from '../engine/errors'
import { fileInfo, resolveFiles, saveFile } from '../files'
import { FileTooLarge, filesFor } from '../files/storage'
import { readJson } from './body'
import { HttpError } from './errors'

const byName = z.strictObject({ names: z.array(z.string().max(670).refine(name => !name.includes('\0'))).max(15000) })
const tooLarge = () => new HttpError(413, 'BODY_TOO_LARGE', 'Файл больше 50 МБ.')

function uploadName(event: H3Event) {
  const name = getHeader(event, 'X-NoteAI-File-Name')
  if (name) {
    try { return decodeURIComponent(name) }
    catch { /* Общая ошибка для пустого и некорректного имени. */ }
  }
  throw new HttpError(400, 'VALIDATION', 'Передайте имя файла в кодировке UTF-8.')
}

function encodedName(name: string) {
  return encodeURIComponent(name).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())
}

export function fileRoutes(pool: Pool) {
  async function upload(event: H3Event) {
    const { req, res } = event.node
    const controller = new AbortController()
    const cancel = () => controller.abort()
    res.once('close', cancel)
    try {
      const declared = getHeader(event, 'content-length')
      const length = declared === undefined ? undefined : Number(declared)
      if (length !== undefined && length > maxFileSize) throw tooLarge()
      const clientId = parse(messageSchema.shape.clientId, getHeader(event, 'X-NoteAI-Client-Id'))
      const photo = getHeader(event, 'X-NoteAI-Photo') === '1'
      return await saveFile(pool, filesFor(pool), clientId, uploadName(event), req.iterator({ destroyOnReturn: false }), controller.signal, photo, length)
    }
    catch (error) {
      if (error instanceof FileTooLarge) throw tooLarge()
      throw error
    }
    finally {
      // Дочитываем тело после отказа по размеру или возврата прежней квитанции.
      req.resume()
      res.off('close', cancel)
    }
  }

  async function download(event: H3Event, id: string) {
    const missing = new HttpError(404, 'NOT_FOUND', 'Файл не найден.')
    if (!z.uuid().safeParse(id).success) throw missing
    const file = await fileInfo(db(pool), id)
    if (!file) throw missing
    const stream = await filesFor(pool).read(file.id).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') throw missing
      throw error
    })
    const inline = getQuery(event).download !== '1' && (isPicture(file) || file.type === 'application/pdf')
    setResponseHeaders(event, {
      'Cache-Control': 'private, no-store',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'X-Content-Type-Options': 'nosniff',
      'Content-Type': file.type,
      'Content-Length': file.size,
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodedName(file.name)}`,
    })
    await pipeline(stream, event.node.res)
  }

  return async function handle(event: H3Event, path: string) {
    if (path === 'POST /api/files') return upload(event)
    if (path === 'POST /api/files/resolve') {
      const { names } = parse(byName, await readJson(event, 1024))
      return resolveFiles(db(pool), names)
    }
    if (path.startsWith('GET /api/files/')) return download(event, path.slice('GET /api/files/'.length))
    throw new HttpError(404, 'NOT_FOUND', 'Маршрут не найден.')
  }
}
