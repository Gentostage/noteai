import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import { fileKey, maxFileName, type FileInfo } from '../../shared/files'
import { reserveUpload } from '../accounts/quota'
import { db, type Tx } from '../db'
import { beginRequest } from '../db/maintenance'
import { files } from '../db/schema'
import { HttpError } from '../http/errors'
import { PhotoFormatError } from './image'
import { checkPhotos } from './photos'
import type { localFiles } from './storage'

const info = { id: files.id, name: files.name, type: files.type, size: files.size, width: files.width, height: files.height }

export function fileInfo(tx: Tx | ReturnType<typeof db>, id: string) {
  return tx.select(info).from(files).where(eq(files.id, id)).then(rows => rows[0])
}

function fileReceipt(tx: Tx | ReturnType<typeof db>, clientId: string) {
  return tx.select(info).from(files).where(eq(files.clientId, clientId)).then(rows => rows[0])
}

export async function resolveFiles(tx: Tx | ReturnType<typeof db>, names: string[]): Promise<FileInfo[]> {
  const keys = [...new Set(names.map(fileKey))]
  if (!keys.length) return []
  return tx.select(info).from(files).where(sql`lower(${files.name}) = any(${sql.param(keys)}::text[])`)
}

export function safeName(original: string, number: number) {
  const leaf = original.normalize('NFC').split(/[/\\]/).at(-1)!
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}[\]|:*?"<>]/gu, '_')
    .trim().replace(/^[. ]+|[. ]+$/g, '')
  const extension = /\.[\p{L}\p{N}_+-]{1,32}$/u.exec(leaf)?.[0]
  const base = (extension ? leaf.slice(0, -extension.length).trimEnd() : leaf) || 'Файл'
  const suffix = (number > 1 ? ' ' + number : '') + (extension ?? '.bin')
  return Array.from(base).slice(0, maxFileName - suffix.length).join('').trimEnd() + suffix
}

export async function saveFile(pool: Pool, store: ReturnType<typeof localFiles>, clientId: string, original: string,
  source: AsyncIterable<Buffer>, signal: AbortSignal, photo = false, length?: number): Promise<FileInfo> {
  const id = randomUUID()
  const database = db(pool)
  const finish = beginRequest(pool)
  let reservation: Awaited<ReturnType<typeof reserveUpload>> = undefined
  let written = false
  let saved = false
  try {
    reservation = await reserveUpload(pool, id, length)
    signal.throwIfAborted()
    const data = await store.write(id, source, signal, photo, reservation?.check)
    written = true
    // Уникальные индексы разрешают гонки по имени и квитанции после записи файла.
    const receipt = await database.transaction(async (tx) => {
      for (let n = 1; ; n++) {
        signal.throwIfAborted()
        const [inserted] = await tx.insert(files).values({ ...data, id, clientId, name: safeName(original, n) })
          .onConflictDoNothing().returning(info)
        signal.throwIfAborted()
        if (inserted) return inserted
        const prior = await fileReceipt(tx, clientId)
        if (prior) return prior
      }
    })
    saved = receipt.id === id
    if (photo && !saved) {
      await checkPhotos(database, [receipt.id], store)
      signal.throwIfAborted()
    }
    return receipt
  }
  catch (error) {
    // Повтор возвращает прежнюю квитанцию даже после исчерпания квоты.
    if (written || !(error instanceof PhotoFormatError || error instanceof HttpError && error.code === 'QUOTA')) throw error
    const prior = await fileReceipt(database, clientId)
    if (!prior) throw error
    if (photo) await checkPhotos(database, [prior.id], store)
    signal.throwIfAborted()
    return prior
  }
  finally {
    try { if (written && !saved) await store.remove(id) }
    finally {
      try { await reservation?.release() }
      finally { finish() }
    }
  }
}
