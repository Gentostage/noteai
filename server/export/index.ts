import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sql, type SQL } from 'drizzle-orm'
import type { Pool } from 'pg'
import { db, type Tx } from '../db'
import {
  catalogState, chats, fields, files, goals, goalTargets, messageFiles, messages, options, photoPlans, proposalDeliveries, rules,
  ruleSuggestions, sidebarGroups, tableFilters, tags, widgets, widgetTemplates,
} from '../db/schema'
import { filesFor } from '../files/storage'
import { exportDocuments } from './documents'
import { documentDirectories } from './paths'
import { array, pages, selectColumns, Staging } from './staging'
import { exportTables } from './tables'
import { zip } from './zip'

export type ExportSettings = { pool: Pool, timeZone: string, currency: string }

async function* attachments(tx: Tx, stage: Staging, pool: Pool, backup: boolean) {
  const store = filesFor(pool)
  const missing: { id: string, name: string }[] = []
  async function* list() {
    const query = sql`${selectColumns(files, ['id', 'name', 'type', 'size', 'width', 'height', 'sha256', 'createdAt'])} order by ${files.id}`
    for await (const batch of pages<Omit<typeof files.$inferSelect, 'clientId'>>(tx, stage.signal, query)) {
      const rows = []
      for (const file of batch) {
        stage.signal.throwIfAborted()
        const { id, name, size } = file
        const path = stage.paths.file('Файлы', name)
        const available = await store.available(id, size)
        if (available) {
          async function* checked() {
            const hash = createHash('sha256')
            for await (const chunk of await store.read(id)) {
              hash.update(chunk)
              yield chunk
            }
            if (hash.digest('hex') !== file.sha256) throw new Error('Вложение повреждено.')
          }
          stage.parts.push({ path, size, open: async () => backup ? checked() : store.read(id) })
        }
        else if (backup) throw new Error('Вложение не найдено.')
        else missing.push({ id, name })
        rows.push({ ...file, path: available ? path : null })
      }
      yield rows
    }
  }
  yield* array('files', list())
  yield ',"missingFiles":' + JSON.stringify(missing)
}

async function* manifest(tx: Tx, stage: Staging, settings: ExportSettings, now: Date, schemaVersion: number, backup: boolean) {
  const { timeZone, currency } = settings
  const list = (name: string, query: SQL, size?: number) => array(name, pages(tx, stage.signal, query, size))
  yield JSON.stringify({ formatVersion: 8, exportedAt: now, timeZone, currency, schemaVersion }).slice(0, -1)

  yield* list('sidebarGroups', sql`${selectColumns(sidebarGroups, ['id', 'name', 'version'])} order by ${sidebarGroups.id}`)
  yield* exportTables(tx, stage, now, timeZone)
  yield* list('options', sql`${selectColumns(options, ['id', 'fieldId', 'name', 'color', 'position', 'version', 'archived'])}
    where ${options.fieldId} in (select ${fields.id} from ${fields} where ${fields.type} = 'choice')
    order by ${options.position}, ${options.id}`)
  yield* list('tableFilters', sql`${selectColumns(tableFilters, [
    'id', 'collectionId', 'name', 'filter', 'groupBy', 'position', 'version', 'archived',
  ])} where not archived order by ${tableFilters.position}, ${tableFilters.id}`)
  yield* list('tags', sql`${selectColumns(tags, ['id', 'name', 'color', 'version', 'archived'])} order by ${tags.id}`)
  yield* list('goals', sql`${selectColumns(goals, [
    'id', 'sectionId', 'name', 'position', 'version', 'query', 'period', 'direction', 'currency', 'unit',
  ])} where not archived order by ${goals.id}`)
  yield* list('goalTargets', sql`select goal_id as "goalId", to_json(starts_on) as "from", amount::text as amount
    from ${goalTargets} join ${goals} on goal_id = id where not archived order by goal_id, starts_on`)
  yield* list('widgets', sql`${selectColumns(widgets, [
    'id', 'sectionId', 'title', 'root', 'style', 'bindings', 'pinned', 'position', 'homePosition', 'homeSize', 'version',
  ])} where not archived order by ${widgets.id}`, 32)
  // После удаления последнего виджета обзор намеренно пуст. Содержимое удалённых карточек не нужно.
  yield* list('dismissedOverviews', sql`select distinct section_id as "sectionId" from ${widgets} where dismissed order by 1`)
  yield* list('widgetTemplates', sql`${selectColumns(widgetTemplates, [
    'id', 'sectionId', 'name', 'root', 'style', 'version',
  ])} where not archived order by ${widgetTemplates.id}`, 32)
  yield* list('memory', sql`${selectColumns(rules, [
    'id', 'sectionId', 'title', 'text', 'enabled', 'createdBy', 'position', 'version',
  ])} where not archived order by ${rules.id}`, 32)
  yield* exportDocuments(tx, stage, now, timeZone)

  yield* list('chats', sql`${selectColumns(chats, ['id', 'sectionId', 'title', 'archived', 'createdAt', 'updatedAt'])} order by ${chats.id}`)
  // Сохраняем видимую переписку, переходы и цели. Результаты инструментов в steps
  // могут содержать прежние версии текстов и служебные данные.
  yield* list('messages', sql`${selectColumns(messages, [
    'id', 'chatId', 'openSectionId', 'openMain', 'transitions', 'needsNewChat', 'position', 'role', 'text', 'status', 'resultKind',
    'replyTo', 'createdAt', 'startedAt', 'completedAt', 'targets',
  ])} order by ${messages.position}`, 64)
  yield* list('messageFiles', sql`${selectColumns(messageFiles, ['messageId', 'fileId', 'position'])} order by message_id, ${messageFiles.position}`)
  yield* list('photoPlans', sql`select id, message_id as "messageId", source_id as "sourceId", status, details,
    case when status = 'pending' then json_build_object('commands', commands, 'schemaVersion', schema_version,
      'fingerprint', fingerprint) end as pending from ${photoPlans} order by id`)
  yield* list('ruleSuggestions', sql`${selectColumns(ruleSuggestions, [
    'messageId', 'title', 'text', 'sectionId', 'enabled', 'status',
  ])} order by message_id`)
  yield* list('forwardedMessages', sql`${selectColumns(proposalDeliveries, [
    'proposalId', 'sectionId', 'messageId', 'error',
  ])} order by proposal_id, section_id`)
  yield* attachments(tx, stage, settings.pool, backup)
  yield '}\n'
}

export async function prepareExport(settings: ExportSettings, signal: AbortSignal, locked?: Tx) {
  const root = await mkdtemp(join(tmpdir(), 'noteai-export-'))
  const dispose = () => rm(root, { recursive: true, force: true })
  try {
    const stage = new Staging(root, signal)
    for (const name of [...Object.values(documentDirectories), 'Таблицы', 'Файлы']) stage.directory(name)
    // Обычный withTransaction берёт блокировку каталога, несовместимую с записью.
    // Здесь все SELECT видят один и тот же снимок, не удерживая строку каталога.
    const prepare = async (tx: Tx) => {
      await tx.execute(sql`set local time zone 'UTC'`)
      await tx.execute(sql`set local lock_timeout = '2s'`)
      const [state] = await tx.select({ version: catalogState.version, now: sql<string>`transaction_timestamp()` }).from(catalogState)
      if (!state) throw new Error('Нет версии каталога.')
      const timestamp = new Date(state.now)
      await stage.write('noteai.json', manifest(tx, stage, settings, timestamp, state.version, !!locked))
      signal.throwIfAborted()
      return timestamp
    }
    const now = locked ? await prepare(locked)
      : await db(settings.pool).transaction(prepare, { isolationLevel: 'repeatable read', accessMode: 'read only' })

    const day = new Intl.DateTimeFormat('ru-RU', {
      timeZone: settings.timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(now)
    return {
      name: `NoteAI ${day}.zip`, stream: zip(stage.parts, now, signal), dispose,
      entries: stage.parts.length, manifestSize: stage.parts.at(-1)!.size,
    }
  }
  catch (error) {
    await dispose()
    throw error
  }
}
