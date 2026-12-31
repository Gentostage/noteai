import { randomUUID } from 'node:crypto'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { expect, it } from 'vitest'
import { db } from '../server/db'
import { entries, sections } from '../server/db/schema'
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
