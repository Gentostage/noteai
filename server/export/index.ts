import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sql, type SQL } from 'drizzle-orm'
import type { Pool } from 'pg'
import { db, type Tx } from '../db'
import {
  catalogState, chats, files, goals, goalTargets, messageFiles, messages, options, photoPlans, proposalDeliveries, rules,
  ruleSuggestions, sidebarGroups, widgets, widgetTemplates,
} from '../db/schema'
import { localFiles } from '../files/storage'
import { exportDocuments } from './documents'
import { array, pages, selectColumns, Staging } from './staging'
import { exportTables } from './tables'
import { zip } from './zip'

type Settings = { pool: Pool, timeZone: string, currency: string }

async function* attachments(tx: Tx, stage: Staging) {
  const store = localFiles()
  const missing: { id: string, name: string }[] = []
  async function* list() {
    const query = selectColumns(files, ['id', 'name', 'type', 'size', 'width', 'height', 'sha256', 'createdAt'])
    for await (const batch of pages<Omit<typeof files.$inferSelect, 'clientId'>>(tx, stage.signal, query)) {
      const rows = []
      for (const file of batch) {
        stage.signal.throwIfAborted()
        const { id, name, size } = file
        const path = stage.paths.file('Файлы', name)
        const available = await store.available(id, size)
        if (available) stage.parts.push({ path, size, open: () => store.read(id) })
        else missing.push({ id, name })
        rows.push({ ...file, path: available ? path : null })
      }
      yield rows
    }
  }
  yield* array('files', list())
  yield ',"missingFiles":' + JSON.stringify(missing)
}

async function* manifest(tx: Tx, stage: Staging, settings: Settings, now: Date, schemaVersion: number) {
  const { timeZone, currency } = settings
  const list = (name: string, query: SQL, size?: number) => array(name, pages(tx, stage.signal, query, size))
  yield JSON.stringify({ formatVersion: 1, exportedAt: now, timeZone, currency, schemaVersion }).slice(0, -1)

  yield* list('sidebarGroups', selectColumns(sidebarGroups, ['id', 'name', 'version']))
  yield* exportTables(tx, stage, now, timeZone)
  yield* list('options', selectColumns(options, ['id', 'fieldId', 'name', 'position', 'version', 'archived']))
  yield* list('goals', sql`${selectColumns(goals, [
    'id', 'sectionId', 'name', 'position', 'version', 'query', 'period', 'direction', 'currency', 'unit',
  ])} where not archived`)
  yield* list('goalTargets', sql`select goal_id as "goalId", to_json(starts_on) as "from", amount::text as amount
    from ${goalTargets} join ${goals} on goal_id = id where not archived order by goal_id, starts_on`)
  yield* list('widgets', sql`${selectColumns(widgets, [
    'id', 'sectionId', 'title', 'root', 'style', 'bindings', 'pinned', 'position', 'homePosition', 'version',
  ])} where not archived`, 32)
  // После удаления последнего виджета обзор намеренно пуст. Содержимое удалённых карточек не нужно.
  yield* list('dismissedOverviews', sql`select distinct section_id as "sectionId" from ${widgets} where dismissed`)
  yield* list('widgetTemplates', sql`${selectColumns(widgetTemplates, [
    'id', 'sectionId', 'name', 'root', 'style', 'version',
  ])} where not archived`, 32)
  yield* list('memory', sql`${selectColumns(rules, [
    'id', 'sectionId', 'title', 'text', 'enabled', 'createdBy', 'position', 'version',
  ])} where not archived`, 32)
  yield* exportDocuments(tx, stage, now, timeZone)

  yield* list('chats', selectColumns(chats, ['id', 'sectionId', 'title', 'archived', 'createdAt', 'updatedAt']))
  // Сохраняем видимую переписку и переходы. Результаты инструментов в steps
  // могут содержать прежние версии текстов и служебные данные.
  yield* list('messages', sql`${selectColumns(messages, [
    'id', 'chatId', 'openSectionId', 'openMain', 'transitions', 'position', 'role', 'text', 'status', 'resultKind',
    'replyTo', 'createdAt', 'startedAt', 'completedAt',
  ])} order by ${messages.position}`, 64)
  yield* list('messageFiles', selectColumns(messageFiles, ['messageId', 'fileId', 'position']))
  yield* list('photoPlans', selectColumns(photoPlans, ['messageId', 'sourceId', 'status', 'details']))
  yield* list('ruleSuggestions', selectColumns(ruleSuggestions, ['messageId', 'title', 'text', 'sectionId', 'enabled', 'status']))
  yield* list('forwardedMessages', selectColumns(proposalDeliveries, ['proposalId', 'sectionId', 'messageId']))
  yield* attachments(tx, stage)
  yield '}\n'
}

export async function prepareExport(settings: Settings, signal: AbortSignal) {
  const root = await mkdtemp(join(tmpdir(), 'noteai-export-'))
  const dispose = () => rm(root, { recursive: true, force: true })
  try {
    const stage = new Staging(root, signal)
    for (const name of ['Заметки', 'Ежедневник', 'Таблицы', 'Файлы']) stage.directory(name)
    // Обычный withTransaction берёт блокировку каталога, несовместимую с записью.
    // Здесь все SELECT видят один и тот же снимок, не удерживая строку каталога.
    const now = await db(settings.pool).transaction(async (tx) => {
      await tx.execute(sql`set local time zone 'UTC'`)
      await tx.execute(sql`set local lock_timeout = '2s'`)
      const [state] = await tx.select({ version: catalogState.version, now: sql<string>`transaction_timestamp()` }).from(catalogState)
      if (!state) throw new Error('Нет версии каталога.')
      const timestamp = new Date(state.now)
      await stage.write('noteai.json', manifest(tx, stage, settings, timestamp, state.version))
      signal.throwIfAborted()
      return timestamp
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' })

    const day = new Intl.DateTimeFormat('ru-RU', {
      timeZone: settings.timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(now)
    return { name: `NoteAI ${day}.zip`, stream: zip(stage.parts, now, signal), dispose }
  }
  catch (error) {
    await dispose()
    throw error
  }
}
