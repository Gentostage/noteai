import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import type { RestoreResult } from '../../shared/restore'
import { checkRestoreQuota } from '../accounts/quota'
import { db, withTransaction } from '../db'
import { exclusive } from '../db/maintenance'
import { files, restorations } from '../db/schema'
import { databaseError, EngineError } from '../engine/errors'
import type { ExportSettings } from '../export'
import { filesDirectory, filesFor } from '../files/storage'
import { HttpError } from '../http/errors'
import { backupInfo, inspectBackup, recordRestore, removeBackup, writeBackup } from './backups'
import { validateDocuments } from './documents'
import { emptyContent, restoreDismissed, restoreMetadata, stageRows } from './metadata'
import { publishFiles, type Prepared } from './preview'
import { restoreTables, verifyComputed } from './tables'
import { validateCatalog } from './validate-catalog'

function failed(error: unknown): never {
  if (error instanceof HttpError) throw error
  try { databaseError(error) }
  catch (cause) {
    if (cause instanceof EngineError) {
      switch (cause.code) {
        case 'CONFLICT': throw new EngineError('VALIDATION', 'В архиве повторяется идентификатор, имя или связь.')
        case 'DEPENDENCY': throw new EngineError('VALIDATION', 'Нарушена связь между записями. ' + cause.message)
        case 'DATABASE': break
        default: throw cause
      }
    }
    throw new EngineError('VALIDATION', 'Не удалось восстановить архив. Проверьте его целостность и свободное место на сервере.')
  }
}

async function removeFiles(pool: Pool, ids: Iterable<string>) {
  const store = filesFor(pool)
  for (const id of ids) {
    try { await store.remove(id) }
    catch { console.error('NoteAI: не удалось убрать неиспользуемое вложение.') }
  }
}

export function replaceArchive(settings: ExportSettings, input: Prepared | string, signal: AbortSignal): Promise<RestoreResult> {
  const { pool } = settings
  return exclusive(pool, async (blockWrites) => {
    const generation = randomUUID()
    const added: string[] = []
    let obsolete: string[] = []
    let backupStarted = false
    let awaitingCommit = false
    const archive = typeof input === 'string' ? await inspectBackup(pool, input, signal) : input
    try {
      if (archive.root !== filesDirectory(pool)) throw new EngineError('VALIDATION', 'Архив выбран в другом аккаунте.')
      await checkRestoreQuota(pool, archive.attachmentBytes)
      const backup = await db(pool).transaction(async (tx) => {
        await tx.execute(sql`set local time zone 'UTC'`)
        await tx.execute(sql`set local lock_timeout = '2s'`)
        await tx.execute(sql`set local statement_timeout = '120s'`)
        // Очередь при этом не останавливаем. Нельзя прервать команду модели
        // даже в паузе между запросами, когда у неё нет открытой транзакции.
        await tx.execute(sql`lock table app.messages, app.files in share row exclusive mode nowait`)
        const pending = await tx.execute(sql`select from app.messages where status = 'processing' limit 1`)
        if (pending.rows.length) throw new EngineError('BUSY', 'Дождитесь ответа в чате и повторите восстановление.')
        await tx.execute(sql`select from app.catalog_state for update nowait`)
        blockWrites()
        await stageRows(tx, archive, signal)
        const previous = await tx.select({ id: files.id }).from(files)
        obsolete = previous.map(file => file.id).filter(id => !archive.attachments.has(id))
        backupStarted = true
        await writeBackup(tx, settings, generation, signal)
        await checkRestoreQuota(pool, archive.attachmentBytes)
        await emptyContent(tx)
        await restoreMetadata(tx, archive)
        await restoreTables(tx, signal)
        await validateDocuments(tx, archive, signal)
        await validateCatalog(tx, archive.info.timeZone, new Date(archive.info.exportedAt), archive.info.formatVersion)
        await restoreDismissed(tx)
        await verifyComputed(tx, archive.info, signal)
        await checkRestoreQuota(pool, archive.attachmentBytes, tx)
        await publishFiles(archive, added)
        signal.throwIfAborted()
        const result = await recordRestore(tx, generation)
        awaitingCommit = true
        return result
      })
      // До подтверждения COMMIT все прежние файлы остаются на своих местах.
      await removeFiles(pool, obsolete)
      return { generation, backup }
    }
    catch (error) {
      if (awaitingCommit) {
        // При потере ответа PostgreSQL мог уже зафиксировать данные. Дожидаемся
        // освобождения каталога. Если БД недоступна, сохраняем оба набора файлов.
        const [marker] = await withTransaction(pool, tx =>
          tx.select().from(restorations).where(eq(restorations.id, generation)), 'read')
        if (marker) {
          await removeFiles(pool, obsolete)
          return { generation, backup: backupInfo(marker) }
        }
      }
      await removeFiles(pool, added)
      if (backupStarted) await removeBackup(pool, generation).catch(() => {})
      failed(error)
    }
    finally {
      if (typeof input === 'string') await archive.dispose().catch(() => {})
    }
  })
}
