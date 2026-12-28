import { randomUUID } from 'node:crypto'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { expect, it } from 'vitest'
import { listChats } from '../server/assistant/threads'
import { messagePage } from '../server/assistant/feed'
import { listNotes, listRules, undoGroup } from '../server/engine'
import { temporaryDatabase } from './temp-db'

it('добавляет фото и диктовки к 0022, оставляя прежнюю переписку и стоимость без изменений', async () => {
  const instance = temporaryDatabase()
  const { pool } = instance
  const chatId = randomUUID()
  const messageId = randomUUID()
  try {
    await instance.create()
    const migrations = readMigrationFiles({ migrationsFolder: './drizzle' })
    for (const migration of migrations.slice(0, 23)) await pool.query(migration.sql.join('\n'))
    await pool.query("insert into app.chats (id, title) values ($1, 'До обновления')", [chatId])
    await pool.query(`insert into app.messages (id, chat_id, role, client_id, text, status, reply_to) values
      ($2, $1, 'user', 'text', 'Когда?', 'done', null),
      (gen_random_uuid(), $1, 'assistant', null, 'Завтра.', 'done', $2)`, [chatId, messageId])
    await pool.query(`insert into app.model_requests (message_id, model, outcome, started_at, input, output, cost)
      values ($1, 'test', 'success', now(), 88, 10, 0.00023)`, [messageId])
    for (const migration of migrations.slice(23)) await pool.query(migration.sql.join('\n'))
    const { items, chat } = await messagePage(pool, { chatId }, 'UTC')
    expect(items.map(row => row.text)).toEqual(['Когда?', 'Завтра.'])
    expect(items.every(row => !row.photos && !row.photoPlan)).toBe(true)
    expect(items[0]!.id).toBe(messageId)
    expect(chat?.totalTokens).toEqual({ tokens: 98, unknown: false })
    expect(chat?.totalCost).toEqual({ cost: '0.00023', unknown: false })
  }
  finally { await instance.close() }
})

it('переносит переписку 0006, ответы, статистику и правила в один Основной, сохраняя исходные ключи', async () => {
  const instance = temporaryDatabase()
  const { pool } = instance
  try {
    await instance.create()
    const files = readMigrationFiles({ migrationsFolder: './drizzle' })
    for (const migration of files.slice(0, 7)) await pool.query(migration.sql.join('\n'))
    const id = randomUUID()
    const response = randomUUID()
    await pool.query(`
      insert into app.messages (id, role, client_id, text, status, reply_to) values
        ($1, 'user', 'old1', 'Моя   библиотека', 'done', null),
        ($2, 'assistant', null, 'Добавлено.', 'done', $1),
        (gen_random_uuid(), 'user', 'old2', 'Книги за март', 'processing', null)
    `, [id, response])
    await pool.query('insert into app.rules (text) values ($1)', ['Обычно читаю по вечерам'])
    await pool.query(`insert into app.model_requests (message_id, model, outcome, started_at, input, cost)
      values ($1, 'gpt-6.1-terra', 'success', now(), 6543, 0.00123456)`, [id])
    await pool.query(files[7]!.sql.join('\n'))
    const sectionId = randomUUID()
    await pool.query('insert into app.sections (id, name) values ($1, $2)', [sectionId, 'Архив лекций'])
    await pool.query('update app.messages set open_section_id = $1 where id = $2', [sectionId, response])
    for (const migration of files.slice(8, 13)) await pool.query(migration.sql.join('\n'))
    const aiRule = randomUUID()
    await pool.query(`
      with added_rule as (insert into app.rules (id, text) values ($1, 'Пояснение к карточке') returning *),
        added_group as (
          insert into app.change_groups (client_id, message_id, source, schema_version, refs)
          values ('old-rule', $2, 'Тест старого чата', 0, jsonb_build_object('rule', $1::uuid)) returning id
        )
      insert into app.journal (group_id, position, kind, before, after)
      select g.id, 0, 'rule', null, to_jsonb(r) from added_group g cross join added_rule r
    `, [aiRule, id])
    await pool.query(`insert into app.rules (text) values ('пояснение к   карточке'), ('Пояснение к карточке (2)')`)
    const sectionNote = randomUUID()
    const oldText = 'Пояснение к карточке\n\n' + 'Сохранять названия и номера страниц в списках. '.repeat(5)
    await pool.query('insert into app.rules (id, text, section_id, version) values ($1,$2,$3,4)', [sectionNote, oldText, sectionId])
    const deletedGroup = randomUUID()
    const deletedRule = randomUUID()
    await pool.query(`
      with old_rule as (insert into app.rules (id, text, archived, version) values ($1, 'Полный шифр', true, 2) returning *),
        old_group as (
          insert into app.change_groups (id, client_id, source, schema_version, refs)
          values ($2, 'old-deletion', 'Тест старой ручной правки', 0, jsonb_build_object('rule', $1::uuid)) returning id
        )
      insert into app.journal (group_id, position, kind, before, after)
      select g.id, 0, 'rule', to_jsonb(r) || '{"archived":false,"version":1}', to_jsonb(r)
      from old_group g cross join old_rule r
    `, [deletedRule, deletedGroup])
    for (const migration of files.slice(13)) await pool.query(migration.sql.join('\n'))
    const storage = await pool.query("select to_regclass('app.notes')::text notes, to_regclass('app.rules')::text rules")
    expect(storage.rows).toEqual([{ notes: 'app.notes', rules: null }])
    const { items } = await listChats(pool, {})
    expect(items).toMatchObject([{
      title: 'Моя библиотека', sectionId: null,
      totalTokens: { tokens: 6543, unknown: true }, totalCost: { cost: '0.00123456', unknown: false },
    }])
    const chatId = items[0]!.id
    const scope = { chatId, sectionId: null }
    expect(await listRules({ pool, scope })).toMatchObject([
      { title: 'Обычно читаю по вечерам', text: 'Обычно читаю по вечерам', sectionId: null, enabled: true, createdBy: 'user', version: 1 },
      { ruleId: aiRule, title: 'Пояснение к карточке', text: 'Пояснение к карточке', createdBy: 'ai' },
      { title: 'пояснение к карточке (3)', text: 'пояснение к   карточке', createdBy: 'user' },
      { title: 'Пояснение к карточке (2)', text: 'Пояснение к карточке (2)', createdBy: 'user' },
      { ruleId: sectionNote, text: oldText, sectionId, enabled: true, version: 4 },
    ])
    const match = await listNotes({ pool, sectionId, query: 'название страница' })
    expect(match.items).toMatchObject([{ id: sectionNote, sectionId, enabled: true, version: 4 }])
    expect(Array.from(match.items[0]!.title)).toHaveLength(100)
    expect(await listNotes({ pool, sectionId: null, query: 'название страница' })).toMatchObject({ total: 0 })
    const page = await messagePage(pool, { chatId }, 'Europe/Moscow')
    expect(page.items).toMatchObject([
      { id, chatId, clientId: 'old1', text: 'Моя   библиотека' },
      { id: response, chatId, replyTo: id, outcome: { usage: { cost: '0.00123456' } },
        transitions: [{ sectionId, name: 'Архив лекций', draft: '' }] },
      { chatId, clientId: 'old2', status: 'processing' },
    ])
    await undoGroup(deletedGroup, { pool, clientId: 'undo-old-deletion', source: 'Тест старой отмены' })
    expect((await listRules({ pool, scope })).at(-1)).toEqual({
      ruleId: deletedRule, title: 'Полный шифр', text: 'Полный шифр', sectionId: null, enabled: true, createdBy: 'user', version: 3,
    })
    await expect(pool.query('update app.messages set chat_id = null where id = $1', [id]))
      .rejects.toMatchObject({ code: '23502' })
    await expect(pool.query('update app.messages set chat_id = $1 where id = $2', [randomUUID(), id]))
      .rejects.toMatchObject({ code: '23503' })
  }
  finally { await instance.close() }
})
