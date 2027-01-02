import { randomUUID } from 'node:crypto'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { expect, it } from 'vitest'
import { temporaryDatabase } from './temp-db'

it('добавляет доски к базе 0028 и сохраняет старые записи и настройки панели', async () => {
  const instance = temporaryDatabase()
  const { pool } = instance
  try {
    await instance.create()
    const migrations = readMigrationFiles({ migrationsFolder: './drizzle' })
    for (const migration of migrations.slice(0, 29)) await pool.query(migration.sql.join('\n'))
    const { rows: [userSection] } = await pool.query("insert into app.sections (name) values ('Доски') returning id")
    await pool.query("update app.sidebar_groups set name = 'Мои документы', version = 3 where id = 'notes'")
    const note = randomUUID()
    const task = randomUUID()
    await pool.query(`insert into app.entries (id, area, title, version, label_section_id, done)
      values ($1, 'notes', 'Размеры стеллажа', 6, $3, null), ($2, 'planner', 'Заказать крепёж', 4, null, false)`, [note, task, userSection.id])
    const sql = 'select * from app.entries order by position'
    const before = (await pool.query(sql)).rows

    await pool.query(migrations[29]!.sql.join('\n'))
    expect((await pool.query(sql)).rows).toEqual(before.map(row => ({ ...row, related: [] })))
    expect((await pool.query("select name, builtin, hidden_on_home from app.sections where name = 'Доски' order by position")).rows)
      .toEqual([{ name: 'Доски', builtin: 'boards', hidden_on_home: true }, { name: 'Доски', builtin: null, hidden_on_home: false }])
    expect((await pool.query("select id, name, version from app.sidebar_groups where id in ('boards', 'notes') order by id")).rows)
      .toEqual([{ id: 'boards', name: 'Доски', version: 1 }, { id: 'notes', name: 'Мои документы', version: 3 }])

    const board = randomUUID()
    const column = randomUUID()
    const card = randomUUID()
    await pool.query(`insert into app.entries (id, area, folder, parent_id, title, related)
      values ($1, 'boards', true, null, 'Мастерская', '{}'), ($2, 'boards', true, $1, 'Планы', '{}'),
        ($3, 'boards', false, $2, 'Хранение', array[$5::uuid, $4::uuid])`, [board, column, card, note, task])
    expect((await pool.query('select related from app.entries where id = $1', [card])).rows)
      .toEqual([{ related: [task, note] }])

    const withBoard = (await pool.query(sql)).rows
    for (const migration of migrations.slice(30)) await pool.query(migration.sql.join('\n'))
    expect((await pool.query(sql)).rows).toEqual(withBoard.map(row => ({
      ...row, tags: [], due_date: null, shelved_at: null, color: null, important: false, template: false,
    })))
    expect((await pool.query('select * from app.tags')).rows).toEqual([])
    await expect(pool.query('update app.entries set due_date = current_date where id = $1', [task]))
      .rejects.toMatchObject({ constraint: 'entry_card' })
    await expect(pool.query('update app.entries set tags = array[gen_random_uuid()] where id = $1', [column]))
      .rejects.toMatchObject({ constraint: 'entry_card' })
    await expect(pool.query('update app.entries set shelved_at = now() where id = $1', [note]))
      .rejects.toMatchObject({ constraint: 'entry_card' })
    await expect(pool.query('update app.entries set tags = array[null]::uuid[] where id = $1', [card]))
      .rejects.toMatchObject({ constraint: 'entry_tags' })
    await expect(pool.query("update app.entries set color = 'green' where id = $1", [board]))
      .rejects.toMatchObject({ constraint: 'entry_column_color' })
    await expect(pool.query("update app.entries set color = 'unknown' where id = $1", [column]))
      .rejects.toMatchObject({ constraint: 'entry_column_color' })

    await expect(pool.query('update app.entries set related = array[$1::uuid] where id = $2', [note, column]))
      .rejects.toMatchObject({ constraint: 'entry_related' })
    await expect(pool.query('update app.entries set related = array[$1::uuid] where id = $2', [task, note]))
      .rejects.toMatchObject({ constraint: 'entry_related' })
    await expect(pool.query('update app.entries set related = array[null]::uuid[] where id = $1', [card]))
      .rejects.toMatchObject({ constraint: 'entry_related' })
    await expect(pool.query("update app.entries set title = E'\\t' where id = $1", [card]))
      .rejects.toMatchObject({ constraint: 'entry_board' })
    await expect(pool.query('update app.entries set done = false where id = $1', [card]))
      .rejects.toMatchObject({ constraint: 'entry_area' })
    await expect(pool.query('update app.entries set label_section_id = $1 where id = $2', [userSection.id, card]))
      .rejects.toMatchObject({ constraint: 'entry_board' })
    await expect(pool.query("update app.entries set body = 'Описание' where id = $1", [board]))
      .rejects.toMatchObject({ constraint: 'entry_folder' })
  }
  finally { await instance.close() }
})
