import { randomUUID } from 'node:crypto'
import { getTableColumns, getTableName } from 'drizzle-orm'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import type { PgTable } from 'drizzle-orm/pg-core'
import { expect, it } from 'vitest'
import * as app from '../server/db/schema'
import { applyPlan, readNotebookPage } from '../server/engine'
import { rows, type Kind } from '../server/restore/format'
import { currentGeneration } from '../server/restore/backups'
import { temporaryDatabase, withTemporaryDatabase } from './temp-db'

it('для каждой таблицы и каждого столбца живой схемы есть решение о восстановлении', () =>
  withTemporaryDatabase(async (pool) => {
    const expected: Record<string, string[]> = {}
    function saved(table: PgTable, name: Kind, special: string[] = []) {
      const fields = getTableColumns(table)
      expected[getTableName(table)] = [
        ...Object.keys(rows[name].shape).flatMap(key => fields[key] ? [fields[key].name] : []),
        ...special,
      ].sort()
    }
    saved(app.sections, 'sections')
    saved(app.collections, 'collections')
    saved(app.fields, 'fields')
    saved(app.options, 'options')
    saved(app.tableFilters, 'tableFilters')
    saved(app.tags, 'tags')
    saved(app.relations, 'relations')
    saved(app.goals, 'goals', ['archived'])
    saved(app.goalTargets, 'goalTargets')
    // У старых архивов homeSize отсутствует и восстанавливается как NULL. Признак dismissed хранится отдельно.
    saved(app.widgets, 'widgets', ['archived', 'dismissed'])
    saved(app.widgetTemplates, 'widgetTemplates', ['archived'])
    saved(app.rules, 'memory', ['archived'])
    // Связи и теги сохраняют порядок. Архивы 1–6 восстанавливают важность как false, 1–7 — шаблон как false.
    saved(app.entries, 'entries', ['archived', 'cleared_at'])
    // У прежних архивов смещение заголовка отсутствует и восстанавливается как NULL.
    saved(app.entryLinks, 'entryLinks')
    saved(app.entryReminders, 'reminders', ['reminder_version']) // Из записи.
    saved(app.chats, 'chats')
    saved(app.messages, 'messages', ['client_id', 'steps']) // Новые квитанции, пустые шаги.
    saved(app.messageFiles, 'messageFiles')
    saved(app.files, 'files', ['client_id'])
    saved(app.sidebarGroups, 'sidebarGroups', ['client_id'])
    saved(app.photoPlans, 'photoPlans', ['schema_version', 'commands', 'fingerprint']) // Только ожидающие согласия.
    saved(app.ruleSuggestions, 'ruleSuggestions')
    saved(app.proposalDeliveries, 'forwardedMessages')
    const special = {
      catalog_state: 'id version', // У существующей строки меняется только версия.
      // Доступ и локальные копии сохраняем в базе назначения.
      credentials: 'id password_hash attempts window_start',
      sessions: 'token_hash expires_at revoked_at',
      restorations: 'id created_at',
      // Нет в экспорте. Удаляем вместе с прежними данными.
      journal: 'group_id position kind parent_id before after',
      change_groups: 'id client_id position message_id agent_key_id agent_name source schema_version refs undo_of created_at',
      agent_calls: 'id key_id key_name tool started_at duration_ms response_bytes outcome code reason collection_id group_id gap',
      note_edit_requests: 'client_id edit_id group_id version',
      legacy_note_folders: 'note_id folder_id',
      model_requests: 'id message_id model started_at duration_ms outcome input cached written written_30m written_12h output reasoning pricing cost',
      transcriptions: 'id draft_id section_id chat_id message_id model started_at audio_ms outcome cost',
    }
    for (const [table, list] of Object.entries(special)) expected[table] = list.split(' ').sort()
    const { rows: columns } = await pool.query<{ name: string, names: string[] }>(`
      select table_name as name, array_agg(column_name::text) as names
      from information_schema.columns where table_schema = 'app' group by table_name`)
    expect(Object.fromEntries(columns.map(row => [row.name, row.names.sort()]))).toEqual(expected)

    await applyPlan([
      { op: 'createSection', name: 'Пробный', ref: 'section' },
      { op: 'createCollection', sectionId: '$section', name: 'Детали', ref: 'parts' },
      { op: 'createRelation', sourceCollectionId: '$parts', targetCollectionId: '$parts', name: 'Соседняя деталь' },
    ], { pool, clientId: randomUUID(), source: 'Тест восстановления' })
    const { rows: dataColumns } = await pool.query<{ name: string, names: string[] }>(`
      select left(table_name, 2) as name, array_agg(column_name::text order by column_name) as names
      from information_schema.columns where table_schema = 'data' group by table_name`)
    // Удалённые строки не входят в архив. Остальные служебные поля, в том числе
    // необязательный fileIds с формата 5, лежат отдельно от значений столбцов.
    const storedColumns = (kind: 'records' | 'edges', extra: string[]) => Object.keys(rows[kind].shape)
      .filter(key => !extra.includes(key)).map(key => key.replace(/[A-Z]/g, letter => '_' + letter.toLowerCase()))
      .concat('deleted').sort()
    expect(Object.fromEntries(dataColumns.map(row => [row.name, row.names]))).toEqual({
      t_: storedColumns('records', ['collectionId', 'values']),
      r_: storedColumns('edges', ['relationId']),
    })
  }))

it('обновление с 0024 сохраняет версии столбцов и оставляет новые настройки выключенными', async () => {
  const instance = temporaryDatabase()
  const { pool } = instance
  try {
    await instance.create()
    const migrations = readMigrationFiles({ migrationsFolder: './drizzle' })
    for (const migration of migrations.slice(0, 25)) await pool.query(migration.sql.join('\n'))
    await pool.query(`with s as (insert into app.sections (name) values ('Печать') returning id),
      t as (insert into app.collections (section_id, name) select id, 'Партии' from s returning id)
      insert into app.fields (collection_id, name, type, aggregates, version)
      select id, 'Тираж', 'integer', '{}', 7 from t`)
    for (const migration of migrations.slice(25)) await pool.query(migration.sql.join('\n'))
    expect((await pool.query('select name,version,required,inside from app.fields')).rows)
      .toEqual([{ name: 'Тираж', version: 7, required: false, inside: null }])
  }
  finally { await instance.close() }
})

it('миграция 0031 сохраняет прежнюю группу правок и оставляет автора пустым', async () => {
  const instance = temporaryDatabase()
  const { pool } = instance
  try {
    await instance.create()
    const migrations = readMigrationFiles({ migrationsFolder: './drizzle' })
    for (const migration of migrations.slice(0, 31)) await pool.query(migration.sql.join('\n'))
    const id = randomUUID()
    await pool.query(`insert into app.change_groups (id, client_id, source, schema_version, refs)
      values ($1, 'previous-change', 'Ручная правка', 3, '{}')`, [id])
    for (const migration of migrations.slice(31)) await pool.query(migration.sql.join('\n'))
    expect((await pool.query('select id, source, schema_version, agent_key_id, agent_name from app.change_groups')).rows)
      .toEqual([{ id, source: 'Ручная правка', schema_version: 3, agent_key_id: null, agent_name: null }])
  }
  finally { await instance.close() }
})

it('обновление 0023 сохраняет исходные данные, не создавая ложного сигнала о восстановлении', async () => {
  const instance = temporaryDatabase()
  const { pool } = instance
  try {
    await instance.create()
    const migrations = readMigrationFiles({ migrationsFolder: './drizzle' })
    for (const migration of migrations.slice(0, 24)) await pool.query(migration.sql.join('\n'))
    const id = randomUUID()
    await pool.query("insert into app.entries (id, area, title, version) values ($1, 'notes', 'Матрица', 4)", [id])
    for (const migration of migrations.slice(24)) await pool.query(migration.sql.join('\n'))
    expect(await currentGeneration(pool)).toBe('initial')
    expect((await pool.query('select id,title,version from app.entries')).rows).toEqual([{ id, title: 'Матрица', version: 4 }])
  }
  finally { await instance.close() }
})

it('после 0026 прежние INSERT и UPDATE сохраняют переписку и порядок заметок', async () => {
  const instance = temporaryDatabase()
  const { pool } = instance
  try {
    await instance.create()
    const migrations = readMigrationFiles({ migrationsFolder: './drizzle' })
    for (const migration of migrations.slice(0, 26)) await pool.query(migration.sql.join('\n'))
    const id = randomUUID()
    await pool.query(`insert into app.entries (id, area, title, version, updated_at)
      values ($1, 'notes', 'Прежняя запись', 4, '2033-06-11 08:04:02+00')`, [id])
    await pool.query(`with c as (insert into app.chats (title) values ('Прежний чат') returning id)
      insert into app.messages (chat_id, role, text, client_id) select id, 'user', 'Прежнее сообщение', 'test-legacy' from c`)
    for (const migration of migrations.slice(26)) await pool.query(migration.sql.join('\n'))
    expect(await readNotebookPage(30, { pool })).toMatchObject({ recent: [{ id, version: 4, pinned: false, editedAt: '2033-06-11T08:04:02.000000Z' }] })
    expect((await pool.query('select text, targets from app.messages')).rows).toEqual([{ text: 'Прежнее сообщение', targets: [] }])

    await pool.query(`update app.entries set version = version + 1, updated_at = '2033-06-12 08:00:00+00' where id = $1`, [id])
    expect((await readNotebookPage(30, { pool })).recent).toMatchObject([{ version: 5, editedAt: '2033-06-11T08:04:02.000000Z' }])
    await pool.query(`update app.entries set body = 'Добавленный текст', version = version + 1, updated_at = '2033-06-12 09:00:00+00' where id = $1`, [id])
    expect((await readNotebookPage(30, { pool })).recent).toMatchObject([{ version: 6, editedAt: '2033-06-12T09:00:00.000000Z' }])
    await pool.query('update app.entries set pinned = true where id = $1', [id])
    await pool.query("update app.entries set area = 'planner', updated_at = '2033-06-12 10:00:00+00' where id = $1", [id])
    expect((await pool.query('select area, pinned from app.entries where id = $1', [id])).rows).toEqual([{ area: 'planner', pinned: false }])
    await expect(pool.query('update app.entries set pinned = true where id = $1', [id]))
      .rejects.toMatchObject({ code: '23514', constraint: 'entry_pinned' })
    await pool.query(`insert into app.messages (chat_id, role, text, client_id)
      select id, 'user', 'Ответ со старого клиента', 'test-legacy-next' from app.chats`)
    expect((await pool.query('select targets from app.messages order by position')).rows).toEqual([{ targets: [] }, { targets: [] }])
  }
  finally { await instance.close() }
})
