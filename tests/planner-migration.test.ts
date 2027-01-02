import { randomUUID } from 'node:crypto'
import { eq, getTableColumns } from 'drizzle-orm'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { PgDialect, type PgSession } from 'drizzle-orm/pg-core'
import { expect, it } from 'vitest'
import { db } from '../server/db'
import { changeGroups, entries, journal, sections, tags } from '../server/db/schema'
import { listNotes, undoGroup } from '../server/engine'
import { temporaryDatabase, withTemporaryDatabase } from './temp-db'

it('пустая база и повторный запуск миграций создают по одному встроенному разделу', async () => {
  await withTemporaryDatabase(async (pool) => {
    const database = db(pool)
    const builtins = await database.select().from(sections).orderBy(sections.builtin)
    expect(builtins).toMatchObject([
      { name: 'Доски', builtin: 'boards', archived: false },
      { name: 'Заметки', builtin: 'notes', archived: false },
      { name: 'Ежедневник', builtin: 'planner', archived: false },
    ])
    await migrate(database, { migrationsFolder: './drizzle' })
    expect(await database.select().from(sections).orderBy(sections.builtin)).toEqual(builtins)
    expect(await database.select().from(entries)).toEqual([])
  })
})

it('сохраняет одноимённый раздел и историю, переносит только активные выключенные записи профиля и раздела', async () => {
  const instance = temporaryDatabase()
  const { pool } = instance
  try {
    await instance.create()
    const files = readMigrationFiles({ migrationsFolder: './drizzle' })
    for (const migration of files.slice(0, 14)) await pool.query(migration.sql.join('\n'))
    const [sectionId, noteId, groupId, profileId] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()]
    const text = ' **Эскиз**\n\n' + 'Линия 🪴\n'.repeat(8000) + '  '
    await pool.query("insert into app.sections (id, name, version) values ($1, 'Ежедневник', 7)", [sectionId])
    await pool.query("insert into app.collections (section_id, name) values ($1, 'Проекты')", [sectionId])
    await pool.query(`
      insert into app.notes (id, title, text, section_id, enabled, created_by, archived, version)
      values ($1, 'Линии', $2, $3, false, 'ai', false, 4), ($4, 'План', 'Дизайн', null, false, 'user', false, 1),
             (gen_random_uuid(), 'Убирать пустые', 'Скрывать пустые строки', $3, true, 'user', false, 2),
             (gen_random_uuid(), 'Удалённая', 'Старая подпись', null, false, 'user', true, 3)`,
    [noteId, text, sectionId, profileId])
    await pool.query(`insert into app.change_groups (id,client_id,source,schema_version,refs)
      values ($1,'previous-edit','Память',0,jsonb_build_object('rule', $2::uuid))`, [groupId, noteId])
    await pool.query(`insert into app.journal (group_id,position,kind,before,after)
      select $1,0,'rule',to_jsonb(n) || '{"version":3,"text":"Первые линии"}',to_jsonb(n)
      from app.notes n where n.id=$2`, [groupId, noteId])
    const history = () => pool.query('select * from app.journal where group_id=$1', [groupId]).then(r => r.rows)
    const original = await history()
    for (const migration of files.slice(14)) await pool.query(migration.sql.join('\n'))
    const database = db(pool)
    const all = await database.select().from(sections)
    expect(all).toHaveLength(4)
    expect(all).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: sectionId, name: 'Ежедневник', builtin: null, archived: false, version: 7 }),
      expect.objectContaining({ name: 'Ежедневник', builtin: 'planner', archived: false }),
      expect.objectContaining({ name: 'Заметки', builtin: 'notes', archived: false }),
      expect.objectContaining({ name: 'Доски', builtin: 'boards', archived: false }),
    ]))
    expect((await pool.query('select section_id, name from app.collections')).rows)
      .toEqual([{ section_id: sectionId, name: 'Проекты' }])
    const migrated = await database.select().from(entries).orderBy(entries.position)
    expect(migrated).toMatchObject([
      { id: noteId, title: 'Линии', labelSectionId: sectionId, body: text, createdBy: 'ai', area: 'notes' },
      { id: profileId, title: 'План', labelSectionId: null, body: 'Дизайн', createdBy: 'user', area: 'notes' },
    ])
    expect(await listNotes({ pool, sectionId })).toMatchObject({ total: 1, items: [{ enabled: true, title: 'Убирать пустые' }] })
    await expect(undoGroup(groupId!, { pool, clientId: randomUUID(), source: 'Старая отмена' }))
      .rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringContaining('перенесена') })
    expect(await history()).toEqual(original)
    expect(await database.select().from(entries).orderBy(entries.position)).toEqual(migrated)
    await expect(pool.query("insert into app.sections(name) values ('ЕЖЕДНЕВНИК')")).rejects.toMatchObject({ code: '23505' })
  }
  finally { await instance.close() }
})

it('добавляет важность к 0033, сохраняет старые теги и позволяет отменить правку из прежнего журнала', async () => {
  const instance = temporaryDatabase()
  const { pool } = instance
  const config = { migrationsFolder: './drizzle' }
  try {
    await instance.create()
    const database = db(pool)
    await new PgDialect().migrate(readMigrationFiles(config).slice(0, 34), database._.session as PgSession, config)
    const [task, event, quick, note, board, column, card] = Array.from({ length: 7 }, () => randomUUID())
    const [tag] = await database.insert(tags).values({ name: 'Оформление', color: 'green' }).returning()
    await pool.query(`insert into app.entries (id, area, title, folder, parent_id, done, start_date, expires_at, tags, version)
      values ($1, 'planner', 'Разложить эскизы', false, null, false, null, null, '{}', 4),
        ($2, 'planner', 'Выставка', false, $1, null, '2033-06-11', null, '{}', 1),
        ($3, 'planner', 'Быстрая запись', false, null, null, null, '2033-06-12 00:00:00+00', '{}', 1),
        ($4, 'notes', 'Размеры листов', false, null, null, null, null, '{}', 1),
        ($5, 'boards', 'Мастерская', true, null, null, null, null, '{}', 1),
        ($6, 'boards', 'Работа', true, $5, null, null, null, '{}', 1),
        ($7, 'boards', 'Обложка', false, $6, null, null, null, array[$8::uuid], 2)`,
    [task, event, quick, note, board, column, card, tag!.id])

    const { important: _important, template: _template, ...legacyColumns } = getTableColumns(entries)
    const before = await database.select(legacyColumns).from(entries).orderBy(entries.position)
    const [section] = await database.select({ id: sections.id }).from(sections).where(eq(sections.builtin, 'planner'))
    const [group] = await database.insert(changeGroups).values({
      clientId: 'legacy-entry-edit', source: 'Ручная правка', schemaVersion: 0, refs: {},
    }).returning()
    const history = () => database.select().from(journal).where(eq(journal.groupId, group!.id))
    await database.insert(journal).values({
      groupId: group!.id, position: 0, kind: 'entry', parentId: section!.id, after: before[0]!,
      before: { ...before[0]!, title: 'Проверить эскизы', version: 3 },
    })
    const oldJournal = await history()

    await migrate(database, config)
    expect(await database.select().from(entries).orderBy(entries.position))
      .toEqual(before.map(row => ({ ...row, important: false, template: false })))
    expect(await history()).toEqual(oldJournal)
    await undoGroup(group!.id, { pool, clientId: randomUUID(), source: 'Отмена старой правки' })
    expect(await database.select().from(entries).where(eq(entries.id, task!)))
      .toMatchObject([{ title: 'Проверить эскизы', version: 5, important: false, tags: [] }])

    await pool.query('update app.entries set important = true, tags = array[$1::uuid] where id in ($2, $3)', [tag!.id, task, event])
    expect(await database.select({ important: entries.important, tags: entries.tags }).from(entries).where(eq(entries.id, event!)))
      .toEqual([{ important: true, tags: [tag!.id] }])
    for (const id of [quick, note, card, column]) {
      await expect(pool.query('update app.entries set important = true where id = $1', [id]))
        .rejects.toMatchObject({ constraint: 'entry_important' })
    }
    expect((await pool.query('update app.entries set tags = array[$1::uuid] where id = $2 returning tags, important', [tag!.id, note])).rows)
      .toEqual([{ tags: [tag!.id], important: false }])
    for (const id of [quick, column]) {
      await expect(pool.query('update app.entries set tags = array[$1::uuid] where id = $2', [tag!.id, id]))
        .rejects.toMatchObject({ constraint: 'entry_card' })
    }
  }
  finally { await instance.close() }
})
