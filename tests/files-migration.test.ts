import { readMigrationFiles } from 'drizzle-orm/migrator'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { PgDialect, type PgSession } from 'drizzle-orm/pg-core'
import { expect, it } from 'vitest'
import { db } from '../server/db'
import { entries, files } from '../server/db/schema'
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
    const [original] = await database.insert(entries).values({ area: 'notes', body }).returning()
    await migrate(database, config)
    expect(await database.select().from(files)).toEqual([])
    expect(await database.select().from(entries)).toEqual([original])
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
