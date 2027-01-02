import { readMigrationFiles } from 'drizzle-orm/migrator'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { PgDialect, type PgSession } from 'drizzle-orm/pg-core'
import { expect, it } from 'vitest'
import { db } from '../server/db'
import { files } from '../server/db/schema'
import { readEntry } from '../server/engine'
import { entryFileTokens, entryTokens } from '../shared/entry-links'
import { temporaryDatabase } from './temp-db'

it('добавляет хранилище к 0020, сохраняя исходный текст с ещё неизвестным файлом', async () => {
  const instance = temporaryDatabase()
  const { pool } = instance
  const config = { migrationsFolder: './drizzle' }
  try {
    await instance.create()
    const database = db(pool)
    await new PgDialect().migrate(readMigrationFiles(config).slice(0, 21), database._.session as PgSession, config)
    const body = 'До\r\n![[Образец.png]]\r\nПосле'
    // У схемы 0020 ещё нет столбцов напоминаний.
    const { rows: [original] } = await pool.query("insert into app.entries (area, body) values ('notes', $1) returning *", [body])
    await migrate(database, config)
    expect(await database.select().from(files)).toEqual([])
    expect((await pool.query('select * from app.entries')).rows).toEqual([{
      ...original, reminder: null, reminder_version: 1, reminder_set_at: null, pinned: false, edited_at: null, related: [],
      tags: [], due_date: null, shelved_at: null, color: null, important: false, template: false,
    }])
    expect(await readEntry(original!.id, { pool })).toMatchObject({ entry: { body }, files: [], links: [] })
  }
  finally { await instance.close() }
})

it('различает вложения, обычные ссылки, имена без расширения и Markdown-код', () => {
  const text = [
    '💡![[рис. 3.JPEG]][[Сосед|см.]]![[схема 2.pdf]]',
    '![[без расширения]]',
    '`![[код.png]]`',
    '~~~',
    '![[пример.png]]',
    '~~~',
    '![[две',
    'строки.png]]',
  ].join('\r\n')
  const files = entryFileTokens(text)
  expect(files.map(item => item.name)).toEqual(['рис. 3.JPEG', 'схема 2.pdf'])
  expect(files.map(({ from, to }) => text.slice(from, to))).toEqual(['![[рис. 3.JPEG]]', '![[схема 2.pdf]]'])
  expect(entryTokens(text)).toEqual([{ at: text.indexOf('[[Сосед'), title: 'Сосед', alias: 'см.' }])
})
