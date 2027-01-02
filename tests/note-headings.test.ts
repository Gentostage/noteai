import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { expect, it } from 'vitest'
import { db } from '../server/db'
import { chats } from '../server/db/schema'
import { applyPlan, changeEntries, describeCatalog, findEntryLinks, readEntry } from '../server/engine'
import { readLinkContent } from '../server/engine/entry-link-preview'
import { withTemporaryDatabase } from './temp-db'

const context = (pool: Pool) => ({ pool, source: 'Тест заголовков ссылок', clientId: randomUUID() })

it('выбирает самый длинный префикс с # и ждёт явного выбора среди его тёзок', () => withTemporaryDatabase(async (pool) => {
  const short = '🪵 Чертёж'
  const long = `${short}#Эскиз`
  const query = `${long}#Шаг`
  const body = `[[${query}|подпись]]`
  const { refs } = await changeEntries([
    { op: 'create', area: 'notes', title: short, ref: 'short' },
    { op: 'create', area: 'notes', title: long, ref: 'long' },
    { op: 'create', area: 'notes', title: 'Рабочая запись', body, ref: 'source' },
  ], context(pool))
  const suggestions = () => findEntryLinks({ query }, { pool, resolve: true })
  expect(await suggestions()).toMatchObject({ items: [{ id: refs.long, title: long }], headingAt: long.length, more: false })
  expect((await readEntry(refs.source!, { pool })).links).toMatchObject([{ at: 0, targetId: refs.long, headingAt: long.length }])

  const { refs: second } = await changeEntries([
    { op: 'create', area: 'notes', title: long, ref: 'duplicate' },
    { op: 'create', area: 'notes', title: 'Вторая запись', body, ref: 'unresolved' },
  ], context(pool))
  expect(await suggestions()).toMatchObject({ items: [{ id: refs.long }, { id: second.duplicate }], headingAt: long.length })
  const unresolved = second.unresolved!
  expect((await readEntry(unresolved, { pool })).links).toEqual([{ at: 0, targetId: null, area: null, title: null }])
  await changeEntries([{
    op: 'update', id: unresolved, expectedVersion: 1, body,
    links: [{ at: 0, targetId: refs.short, headingAt: short.length }],
  }], context(pool))
  expect((await readEntry(unresolved, { pool })).links).toMatchObject([{ at: 0, targetId: refs.short, headingAt: short.length }])
  expect((await readEntry(refs.source!, { pool })).links).toMatchObject([{ at: 0, targetId: refs.long, headingAt: long.length }])
}))

it('возвращает только пригодные для ссылки названия и ограниченное превью с именем файла', () => withTemporaryDatabase(async (pool) => {
  const title = 'Материалы'
  const limit = 300 - title.length - 1
  const lastAllowed = 'я'.repeat(limit)
  const rows = Array.from({ length: 10 }, (_, index) => `Строка ${index + 1}`)
  const body = [
    'Начало заметки', '## **Сводка   дня**', '![[Чертёж.png]]', ...rows,
    '## сводка дня', 'Вторая сводка', '## Поля | края', '## \\[Внешний\\]',
    '## ' + lastAllowed, '## ' + 'б'.repeat(limit + 1), '## Размер', '🧩'.repeat(601),
  ].join('\n')
  const { refs } = await changeEntries([{ op: 'create', area: 'notes', title, body, ref: 'note' }], context(pool))
  const id = refs.note!
  expect(await readLinkContent({ id }, { pool })).toEqual({ title, headings: ['Сводка дня', lastAllowed, 'Размер'] })
  expect(await readLinkContent({ id, preview: '1', heading: 'сводка  ДНЯ' }, { pool })).toEqual({
    title, text: ['Сводка   дня', 'Чертёж.png', ...rows.slice(0, 6)].join('\n'),
  })
  expect(await readLinkContent({ id, preview: '1', heading: 'Размер' }, { pool })).toEqual({
    title, text: 'Размер\n' + '🧩'.repeat(593),
  })
  expect(await readLinkContent({ id, preview: '1', heading: 'Нет раздела' }, { pool })).toMatchObject({
    title, text: expect.stringMatching(/^Начало заметки\n/u), missing: true,
  })
}))

it('отделяет право узнать название ссылки от права читать заголовки и текст', () => withTemporaryDatabase(async (pool) => {
  const { refs: labels } = await applyPlan([
    { op: 'createSection', name: 'Пробная мастерская', ref: 'local' },
    { op: 'createSection', name: 'Пробная галерея', ref: 'foreign' },
  ], context(pool))
  const { refs } = await changeEntries([
    { op: 'create', area: 'notes', title: 'Мой лист', body: '## Схема\nМестный текст', labelSectionId: labels.local, ref: 'local' },
    { op: 'create', area: 'notes', title: 'Другой лист', body: '## План\nЗакрытый текст', labelSectionId: labels.foreign, ref: 'foreign' },
    { op: 'create', area: 'planner', title: 'Встреча', body: '## Материалы\nТекст дела', labelSectionId: labels.local, ref: 'task' },
    { op: 'create', area: 'notes', title: 'Папка', folder: true, ref: 'folder' },
    { op: 'create', area: 'notes', title: 'Удалённая', body: '## Старый план', ref: 'archived' },
  ], context(pool))
  await changeEntries([{ op: 'delete', id: refs.archived, expectedVersion: 1 }], context(pool))
  const { notes } = await describeCatalog({ pool })
  async function scopeFor(sectionId: string) {
    const [chat] = await db(pool).insert(chats).values({ sectionId, title: 'Пробный чат' }).returning({ id: chats.id })
    return { chatId: chat!.id, sectionId }
  }
  const section = await scopeFor(labels.local!)
  const notebook = await scopeFor(notes!.id)
  expect(await findEntryLinks({ query: 'Встреча#Материалы' }, { pool, scope: notebook, resolve: true })).toMatchObject({
    items: [{ id: refs.task, title: 'Встреча' }], headingAt: 'Встреча'.length,
  })
  expect(await findEntryLinks({ query: 'Другой лист#План' }, { pool, scope: section, resolve: true })).toEqual({ items: [], more: false })
  expect(await readLinkContent({ id: refs.local! }, { pool, scope: section })).toEqual({ title: 'Мой лист', headings: ['Схема'] })
  expect(await readLinkContent({ id: refs.task!, preview: '1' }, { pool, scope: section })).toEqual({ title: 'Встреча', text: 'Материалы\nТекст дела' })
  expect(await readLinkContent({ id: refs.foreign!, preview: '1' }, { pool, scope: notebook })).toEqual({ title: 'Другой лист', text: 'План\nЗакрытый текст' })
  for (const preview of [undefined, '1'] as const) {
    await expect(readLinkContent({ id: refs.foreign!, preview }, { pool, scope: section })).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
    await expect(readLinkContent({ id: refs.task!, preview }, { pool, scope: notebook })).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
    for (const id of [refs.folder!, refs.archived!]) await expect(readLinkContent({ id, preview }, { pool })).rejects.toMatchObject({ code: 'NOT_FOUND' })
  }
}))
