import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { Pool } from 'pg'
import { maxFileSize } from '../../shared/files'
import { cleanImage, PhotoFormatError } from './image'

export class FileTooLarge extends Error {}

const directories = new WeakMap<Pool, string>()
export const storedFileId = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/

export function bindFiles(pool: Pool, directory: string) {
  directories.set(pool, resolve(directory))
}

export function filesDirectory(pool?: Pool) {
  return (pool && directories.get(pool)) ?? resolve(process.env.NOTEAI_FILES_DIR || '.data/files')
}

export const backupDirectory = (pool?: Pool) => join(filesDirectory(pool), '.restore')
export const filesFor = (pool: Pool) => localFiles(filesDirectory(pool))

export function localFiles(directory = filesDirectory()) {
  const root = resolve(directory)
  // ID генерируется сервером. Имя из запроса никогда не участвует в пути.
  function path(id: string) {
    if (!storedFileId.test(id)) throw new Error('Неверный ID файла.')
    return join(root, id)
  }

  return {
    path,
    async write(id: string, source: AsyncIterable<Buffer>, signal: AbortSignal, photo = false, checkSize?: (size: number) => void) {
      const file = path(id)
      const temp = file + '.part'
      const hash = createHash('sha256')
      const head = Buffer.alloc(16)
      let size = 0
      async function* chunks() {
        for await (const chunk of source) {
          signal.throwIfAborted()
          if (size + chunk.length > maxFileSize) throw new FileTooLarge()
          checkSize?.(size + chunk.length)
          if (size < head.length) chunk.copy(head, size)
          size += chunk.length
          hash.update(chunk)
          yield chunk
        }
      }

      await mkdir(root, { recursive: true, mode: 0o700 })
      try {
        await writeFile(temp, chunks(), { flag: 'wx', mode: 0o600, signal })
        signal.throwIfAborted()
        let type = /^%PDF-(?:1\.[0-7]|2\.0)[\r\n]/.test(head.toString('latin1')) ? 'application/pdf' : 'application/octet-stream'
        let width: number | null = null
        let height: number | null = null
        let sha256 = hash.digest('hex')
        // Только возможные изображения после проверки размера нуждаются в разборе контейнера.
        const magic = head.toString('latin1')
        const image = /^(?:\xff\xd8|\x89PNG|GIF8|RIFF)|^.{4}ftyp/s.test(magic)
          ? cleanImage(await readFile(temp, { signal }), { staticOnly: photo })
          : null
        if (photo && !image) throw new PhotoFormatError()
        if (image) {
          type = image.type
          width = image.width
          height = image.height
          size = image.data.length
          if (size > maxFileSize) throw new FileTooLarge()
          checkSize?.(size)
          const cleaned = createHash('sha256').update(image.data).digest('hex')
          if (sha256 !== cleaned) await writeFile(temp, image.data, { signal })
          sha256 = cleaned
        }
        signal.throwIfAborted()
        await rename(temp, file)
        return { type, width, height, size, sha256 }
      }
      catch (error) {
        await rm(temp, { force: true })
        throw error
      }
    },
    async available(id: string, size: number) {
      try {
        const info = await lstat(path(id))
        return info.isFile() && info.size === size
      }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
        throw error
      }
    },
    async read(id: string) {
      const handle = await open(path(id), constants.O_RDONLY | constants.O_NOFOLLOW)
      return handle.createReadStream()
    },
    async readBytes(id: string, size: number, signal?: AbortSignal) {
      const handle = await open(path(id), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      try {
        const info = await handle.stat()
        if (!info.isFile() || info.size !== size) return
        const data = await handle.readFile({ signal })
        if (data.length === size) return data
      }
      finally { await handle.close() }
    },
    remove: (id: string) => rm(path(id), { force: true }),
  }
}
