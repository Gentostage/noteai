import { randomUUID } from 'node:crypto'
import { eq, getTableColumns } from 'drizzle-orm'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { PgDialect, type PgSession } from 'drizzle-orm/pg-core'
import { expect, it } from 'vitest'
import { db } from '../server/db'
import { chats, entries, journal, messages, rules, sections } from '../server/db/schema'
import { readEntry, undoGroup } from '../server/engine'
import { indexLegacyLinks } from '../server/engine/entry-links'
import { groupsBefore0031 } from './legacy-groups'
import { temporaryDatabase } from './temp-db'

const config = { migrationsFolder: './drizzle' }
const notebookMigrationIndex = 17

it('переезд 0016 → 0019 разделяет ветки, индексирует ссылки и сохраняет данные, память и переписку', async () => {
  const instance = temporaryDatabase()
  const { pool } = instance
  try {
    await instance.create()
    const database = db(pool)
    const files = readMigrationFiles(config)
    expect(files[notebookMigrationIndex]).toBeDefined()
    const dialect = new PgDialect()
    const session = database._.session as PgSession
    await dialect.migrate(files.slice(0, notebookMigrationIndex), session, config)

    const [planner] = await database.select().from(sections).where(eq(sections.builtin, 'planner'))
    const [sameName] = await database.insert(sections).values({ name: 'Заметки', version: 7 }).returning()
    const [chat] = await database.insert(chats).values({ title: 'Пробный альбом', sectionId: planner!.id }).returning()
    await pool.query(`with request as (
      insert into app.messages (chat_id, role, client_id, text, status)
      values ($1, 'user', 'old-album-request', 'Хочу собрать наброски', 'done') returning id
    )
    insert into app.messages (chat_id, role, reply_to, text, status)
    select $1, 'assistant', id, 'Назвать альбом «Лес»?', 'done' from request`, [chat!.id])
    await database.insert(rules).values([
      { sectionId: planner!.id, title: 'Формат', text: 'Указывать размер листа в тексте', version: 3 },
      { sectionId: sameName!.id, title: 'Подпись', text: 'Записывать технику рисунка', enabled: false, version: 4 },
    ])

    const noteRootId = randomUUID()
    const noteChildId = randomUUID()
    const noteLeafId = randomUUID()
    const archivedChildId = randomUUID()
    await pool.query(`
      insert into app.entries (id, parent_id, title, body, label_section_id, start_date, archived, created_by, version)
      values ($1, null, 'Альбом', ' **Лес**' || chr(10) || 'Лист №1 🌿  ', $5, null, false, 'ai', 7),
        ($2, $1, 'Наброски', 'Ветки [[Карандаш]]', $5, null, false, 'user', 3),
        ($3, $2, 'Карандаш', 'Мягкий грифель', $5, null, false, 'user', 2),
        ($4, $1, 'Пробный сеанс', 'Рисунок с натуры', $5, '2032-03-01', true, 'ai', 4)
    `, [noteRootId, noteChildId, noteLeafId, archivedChildId, sameName!.id])

    const planRootId = randomUUID()
    const planChildId = randomUUID()
    const taskRootId = randomUUID()
    const listRootId = randomUUID()
    await pool.query(`
      insert into app.entries (id, parent_id, title, body, start_date, end_date, done, checked_lines)
      values ($1, null, 'Выставка', '', null, null, null, null),
        ($2, $1, 'Подготовка', '', null, null, null, null),
        (gen_random_uuid(), $2, 'Монтаж', '', '2032-03-04', '2032-03-05', null, null),
        (gen_random_uuid(), $1, 'Адрес зала', '', null, null, null, null),
        ($3, null, 'Оформление', '', null, null, null, null),
        (gen_random_uuid(), $3, 'Купить рамку', '', null, null, false, null),
        ($4, null, 'Мастерская', '', null, null, null, null),
        (gen_random_uuid(), $4, 'Материалы', 'Ластик' || chr(10) || 'Уголь', null, null, null, '{}')
    `, [planRootId, planChildId, taskRootId, listRootId])
    await pool.query(`
      insert into app.entries (title, start_at, end_at, done, done_at, expires_at, cleared_at)
      values ('Занятие', '2032-03-02 10:00+00', '2032-03-02 11:00+00', null, null, null, null),
        ('Заказать стекло', null, null, true, '2032-03-02 09:00+00', null, null),
        ('Черновая подпись', null, null, null, null, '2032-03-07 00:00+00', null),
        ('', null, null, null, null, null, '2032-04-01 00:00+00')
    `)

    const {
      area, folder, reminder: _reminder, reminderSetAt: _setAt, reminderVersion: _reminderVersion,
      pinned: _pinned, template: _template, editedAt: _editedAt, related: _related,
      important: _important, tags: _tags, dueDate: _dueDate, shelvedAt: _shelvedAt, color: _color, ...legacyColumns
    } = getTableColumns(entries)
    const { targets: _targets, ...legacyMessages } = getTableColumns(messages)
    const originalRows = await database.select(legacyColumns).from(entries).orderBy(entries.position)
    const editedNote = originalRows.find(row => row.id === noteRootId)!
    const deletedEntry = originalRows.find(row => row.id === archivedChildId)!
    const oldBody = 'Набросок обложки'
    const [edit, deletion] = await database.insert(groupsBefore0031).values([
      { clientId: 'legacy-album-edit', source: 'Альбом', schemaVersion: 0, refs: {} },
      { clientId: 'legacy-session-deletion', source: 'Сеанс', schemaVersion: 0, refs: {} },
    ]).returning()
    await pool.query(`
      insert into app.journal (group_id, position, kind, parent_id, before, after)
      values ($1, 0, 'entry', $3, $4, $5), ($2, 0, 'entry', $3, $6, $7)
    `, [edit!.id, deletion!.id, planner!.id,
      { ...editedNote, body: oldBody, version: editedNote.version - 1 }, editedNote,
      { ...deletedEntry, archived: false, version: deletedEntry.version - 1 }, deletedEntry])

    const readRelatedData = async () => ({
      chats: await database.select().from(chats).orderBy(chats.id),
      messages: await database.select(legacyMessages).from(messages).orderBy(messages.position),
      memory: await database.select().from(rules).orderBy(rules.position),
      groups: await database.select().from(groupsBefore0031).orderBy(groupsBefore0031.position),
      journal: await database.select().from(journal).orderBy(journal.groupId, journal.position),
    })
    const originalData = await readRelatedData()
    await dialect.migrate(files, session, config)
    const { rows: applied } = await pool.query<{ hash: string }>('select hash from drizzle.__drizzle_migrations order by created_at')
    expect(applied.map(row => row.hash)).toEqual(files.map(file => file.hash))
    await indexLegacyLinks(pool)
    await indexLegacyLinks(pool)
    expect((await readEntry(noteChildId, { pool })).links).toEqual([
      { at: 6, title: 'Карандаш', targetId: noteLeafId, area: 'notes' },
    ])

    const sectionRows = await database.select().from(sections)
    const notebook = sectionRows.find(section => section.builtin === 'notes')
    expect(sectionRows).toHaveLength(4)
    expect(sectionRows).toEqual(expect.arrayContaining([
      planner,
      sameName,
      expect.objectContaining({ name: 'Заметки', builtin: 'notes', archived: false }),
      expect.objectContaining({ name: 'Доски', builtin: 'boards', archived: false }),
    ]))
    expect(await readRelatedData()).toEqual(originalData)
    const movedIds = new Set<string>([noteRootId, noteChildId, noteLeafId])
    const path = (await readEntry(noteLeafId, { pool })).path
    expect(path.map(item => item.title)).toEqual(['Альбом', 'Наброски'])
    expect(await database.select({ ...legacyColumns, area }).from(entries).where(eq(folder, false)).orderBy(entries.position))
      .toEqual(originalRows.map(row => movedIds.has(row.id)
        ? { ...row, area: 'notes', parentId: path[row.id === noteRootId ? 0 : 1]!.id }
        : { ...row, area: 'planner' }))

    await expect(undoGroup(deletion!.id, { pool, clientId: 'undo-legacy-session', source: 'Сеанс' }))
      .rejects.toMatchObject({ code: 'DEPENDENCY', message: expect.stringContaining('Сначала верните родителя') })
    expect(await database.select().from(entries).where(eq(entries.id, archivedChildId)))
      .toMatchObject([{ ...deletedEntry, area: 'planner' }])
    expect(await readRelatedData()).toEqual(originalData)
    const undone = await undoGroup(edit!.id, { pool, clientId: 'undo-legacy-album', source: 'Альбом' })
    expect(await database.select().from(entries).where(eq(entries.id, noteRootId)))
      .toMatchObject([{ id: noteRootId, area: 'notes', body: oldBody, version: editedNote.version + 1 }])
    expect(await database.select().from(journal).where(eq(journal.groupId, undone.groupId))).toMatchObject([{
      kind: 'entry', parentId: notebook!.id, before: { id: noteRootId, area: 'notes' },
      after: { id: noteRootId, area: 'notes', body: oldBody, version: editedNote.version + 1 },
    }])

    const defaultEntry = await pool.query("insert into app.entries (title) values ('Пробная запись') returning area")
    expect(defaultEntry.rows).toEqual([{ area: 'planner' }])
    await expect(pool.query("insert into app.entries (area) values ('unknown')"))
      .rejects.toMatchObject({ code: '23514', constraint: 'entry_area' })
    await expect(pool.query("update app.sections set builtin = null, name = 'Другой встроенный раздел' where builtin = 'notes'"))
      .rejects.toMatchObject({ code: '23503', constraint: 'entries_area_sections_builtin_fk' })
    await expect(pool.query('insert into app.entries (area) values (null)')).rejects.toMatchObject({ code: '23502' })
    await expect(pool.query("insert into app.sections (name, builtin) values ('Другие заметки', 'notes')"))
      .rejects.toMatchObject({ code: '23505' })
    await expect(pool.query("insert into app.sections (name) values ('ЗАМЕТКИ')"))
      .rejects.toMatchObject({ code: '23505' })

    // Эти значения допустимы в ежедневнике, поэтому отказ даёт именно ограничение области заметок.
    for (const fields of [
      "start_date = '2032-04-01', end_date = '2032-04-02'",
      "start_at = '2032-04-01 10:00+00', end_at = '2032-04-01 11:00+00'",
      'done = false',
      "done = true, done_at = '2032-04-01 10:00+00'",
      "checked_lines = '{}'",
      "expires_at = '2032-04-01 00:00+00'",
      "cleared_at = '2032-04-01 00:00+00'",
    ]) {
      await expect(pool.query(`update app.entries set ${fields} where id = $1`, [noteRootId]))
        .rejects.toMatchObject({ code: '23514', constraint: 'entry_area' })
    }
  }
  finally { await instance.close() }
})
