import { inArray } from 'drizzle-orm'
import { z } from 'zod'
import { maxFileSize, type FileInfo } from '../../shared/files'
import type { ModelPhoto } from '../assistant/provider'
import type { db, Tx } from '../db'
import { files } from '../db/schema'
import { EngineError } from '../engine/errors'
import { cleanImage, PhotoFormatError } from './image'
import { localFiles } from './storage'

const photoId = z.uuid()
const missingPhoto = () => new EngineError('NOT_FOUND', 'Фото недоступно. Загрузите его снова.')

async function readPhoto(file: FileInfo, store: ReturnType<typeof localFiles>, signal?: AbortSignal): Promise<ModelPhoto> {
  if (file.size > maxFileSize) throw new PhotoFormatError()
  signal?.throwIfAborted()
  const data = await store.readBytes(file.id, file.size, signal).catch(() => {
    signal?.throwIfAborted()
    throw missingPhoto()
  })
  signal?.throwIfAborted()
  if (!data) throw missingPhoto()
  const image = cleanImage(data, { staticOnly: true })
  if (!image || image.type !== file.type) throw new PhotoFormatError()
  return { type: image.type, data: image.data }
}

export async function checkPhotos(tx: Tx | ReturnType<typeof db>, ids: string[], store = localFiles()): Promise<FileInfo[]> {
  if (ids.length > 5) throw new EngineError('VALIDATION', 'К одному сообщению можно прикрепить до 5 фото.')
  if (!ids.every(id => photoId.safeParse(id).success)) throw new EngineError('VALIDATION', 'Проверьте идентификаторы фото.')
  const keys = ids.map(id => id.toLowerCase())
  if (new Set(keys).size !== keys.length) throw new EngineError('VALIDATION', 'Каждое фото можно прикрепить один раз.')
  if (!keys.length) return []

  const rows = await tx.select({
    id: files.id, name: files.name, type: files.type, size: files.size, width: files.width, height: files.height,
  }).from(files).where(inArray(files.id, keys))
  const byId = new Map(rows.map(file => [file.id, file]))
  const ordered: FileInfo[] = []
  for (const id of keys) {
    const file = byId.get(id)
    if (!file) throw missingPhoto()
    await readPhoto(file, store)
    ordered.push(file)
  }
  return ordered
}

export async function modelPhotos(files: FileInfo[], signal: AbortSignal, store = localFiles()): Promise<ModelPhoto[]> {
  const photos: ModelPhoto[] = []
  for (const file of files) photos.push(await readPhoto(file, store, signal))
  return photos
}
