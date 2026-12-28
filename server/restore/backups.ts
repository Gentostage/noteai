import { constants } from 'node:fs'
import { mkdir, open, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { desc, inArray, sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import type { RestoreBackup } from '../../shared/restore'
import { db, type Tx } from '../db'
import { restorations } from '../db/schema'
import { EngineError } from '../engine/errors'
import { prepareExport, type ExportSettings } from '../export'
import { backupDirectory } from '../files/storage'
import { inspectArchive } from './preview'
import { archiveLimits } from './zip'

const retention = 7 * 86400_000
// Идентификатор здесь всегда сгенерирован сервером или прочитан из app.restorations.
const path = (pool: Pool, id: string) => join(backupDirectory(pool), id + '.zip')
const recent = (pool: Pool) => db(pool).select().from(restorations).orderBy(desc(restorations.createdAt))

export async function currentGeneration(pool: Pool) {
  const [last] = await recent(pool).limit(1)
  return last?.id ?? 'initial'
}

export function backupInfo(row: typeof restorations.$inferSelect): RestoreBackup {
  const { id, createdAt } = row
  return { id, createdAt: createdAt.toISOString(), expiresAt: new Date(createdAt.getTime() + retention).toISOString() }
}

export const removeBackup = (pool: Pool, id: string) => rm(path(pool, id), { force: true })

export async function availableBackups(pool: Pool, now = new Date()) {
  const backups: RestoreBackup[] = []
  const stale: string[] = []
  const rows = await recent(pool)
  for (const row of rows) {
    if (row.createdAt.getTime() + retention > now.getTime()) backups.push(backupInfo(row))
    else {
      await removeBackup(pool, row.id)
      if (row !== rows[0]) stale.push(row.id)
    }
  }
  if (stale.length) await db(pool).delete(restorations).where(inArray(restorations.id, stale))
  return backups
}

export async function inspectBackup(pool: Pool, id: string, signal: AbortSignal) {
  const backup = (await availableBackups(pool)).find(item => item.id === id)
  const file = backup && await open(path(pool, backup.id), constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => undefined)
  if (!file) throw new EngineError('NOT_FOUND', 'Копия уже недоступна. Срок хранения — семь дней.')
  try { return await inspectArchive(file.createReadStream(), signal, pool) }
  finally { await file.close() }
}

export async function writeBackup(tx: Tx, settings: ExportSettings, id: string, signal: AbortSignal) {
  try {
    await mkdir(backupDirectory(settings.pool), { recursive: true, mode: 0o700 })
    const archive = await prepareExport(settings, signal, tx)
    try {
      if (archive.entries > archiveLimits.entries || archive.manifestSize > archiveLimits.manifest) {
        throw new Error('Превышен размер копии.')
      }
      const file = await open(path(settings.pool, id), 'wx', 0o600)
      try {
        await file.writeFile(archive.stream, { signal })
        if ((await file.stat()).size > archiveLimits.upload) throw new Error('Превышен размер копии.')
        await file.sync()
      }
      finally { await file.close() }
    }
    finally { await archive.dispose() }
  }
  catch {
    throw new EngineError('CONSTRAINT', 'Не удалось сохранить копию. Проверьте вложения и свободное место на сервере. Данные не заменены.')
  }
}

export async function recordRestore(tx: Tx, id: string) {
  const [row] = await tx.insert(restorations).values({ id, createdAt: sql`clock_timestamp()` }).returning()
  return backupInfo(row!)
}
