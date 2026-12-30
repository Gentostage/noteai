import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { expect, it, vi } from 'vitest'
import { entryCommandsSchema } from '../shared/planner'
import { db } from '../server/db'
import { chats, entries, journal, messages } from '../server/db/schema'
import { changeEntries, clearExpiredEntries, describeCatalog, readEntry, readNotebookVersion, readNotebookVersions, undoGroup } from '../server/engine'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const database = db(pool)
const context = (seconds = 0) => ({
  pool, source: 'Тест истории заметок', clientId: randomUUID(), timeZone: 'UTC',
  now: new Date(Date.UTC(2031, 0, 1) + seconds * 1000),
})
const list = (id: string, before?: number, limit = 30) => readNotebookVersions(id, before, limit, { pool })
const detail = (id: string, version: number) => readNotebookVersion(id, version, { pool })
const versions = async (id: string) => (await list(id)).items.map(item => item.version)
const restore = (id: string, expectedVersion: number, restoreVersion: number) => ({ op: 'update', id, expectedVersion, restoreVersion })
const notFound = { code: 'NOT_FOUND' }

it('показывает один итог шага, автора из чата и страницы без содержимого', async () => {
  const { refs } = await changeEntries([
    { op: 'create', area: 'notes', ref: 'note', title: 'Пробный альбом', body: 'Первый лист' },
    { op: 'create', folder: true, ref: 'folder', title: 'Материалы' },
  ], context())
  const id = refs.note!
  const windowId = randomUUID()
  await changeEntries([{ op: 'update', id, expectedVersion: 1, body: 'Черновой лист' }],
    { ...context(1), windowId, editId: randomUUID() })
  await changeEntries([{ op: 'update', id, expectedVersion: 2, body: 'Второй лист' }],
    { ...context(2), windowId, editId: randomUUID() })
  await changeEntries([{ op: 'pin', id, expectedVersion: 3, pinned: true }], context(3))
  await changeEntries([{ op: 'move', id, parentId: refs.folder }], context(4))

  const sectionId = (await describeCatalog({ pool })).notes!.id
  const [chat] = await database.insert(chats).values({ sectionId, title: 'Пробный чат' }).returning()
  const scope = { chatId: chat!.id, sectionId }
  const [message] = await database.insert(messages).values({
    chatId: scope.chatId, role: 'user', text: 'Уточни альбом', status: 'done', clientId: randomUUID(),
  }).returning()
  await changeEntries([
    { op: 'update', id, expectedVersion: 5, title: 'Альбом набросков' },
    { op: 'update', id, expectedVersion: 6, append: 'Список листов' },
  ], { ...context(5), scope, messageId: message!.id })
  await changeEntries([
    { op: 'update', id, title: 'Промежуточное название' },
    { op: 'update', id, title: 'Альбом набросков' },
  ], context(6))

  expect(await list(id, undefined, 2)).toEqual({ entryVersion: 9, more: true, items: [
    { version: 7, chat: true, at: context(5).now.toISOString() },
    { version: 3, chat: false, at: context(2).now.toISOString() },
  ] })
  expect(await list(id, 3, 1)).toEqual({ entryVersion: 9, more: false, items: [
    { version: 1, chat: false, at: context().now.toISOString() },
  ] })
  expect(await list(id, 1, 1)).toEqual({ entryVersion: 9, more: false, items: [] })
  expect(await detail(id, 7)).toEqual({
    version: 7, title: 'Альбом набросков', body: 'Второй лист\nСписок листов',
    previous: { title: 'Пробный альбом', body: 'Второй лист' },
  })
  expect(await detail(id, 1)).toEqual({ version: 1, title: 'Пробный альбом', body: 'Первый лист', previous: null })
  for (const version of [2, 4, 5, 6, 8, 9]) await expect(detail(id, version)).rejects.toMatchObject(notFound)
  expect(entryCommandsSchema.safeParse([restore(id, 9, 1)]).success).toBe(false)
  await expect(changeEntries([restore(id, 9, 1)], { ...context(), scope })).rejects.toMatchObject({ code: 'VALIDATION' })
})

it('показывает содержимое до 0019, исходный снимок и изменения до переноса из ежедневника', async () => {
  const [source] = await database.insert(entries).values({
    title: 'Опыты', body: 'Начальный набросок', version: 7, area: 'planner', updatedAt: context().now.toISOString(),
  }).returning()
  const id = source!.id
  const old = await changeEntries([{ op: 'update', id, body: 'Рабочий набросок' }], context(1))
  const withoutDetails = (column: typeof journal.before | typeof journal.after) =>
    sql`${column} - 'area' - 'folder' - 'pinned' - 'editedAt' - 'links'`
  await database.update(journal)
    .set({ before: withoutDetails(journal.before), after: withoutDetails(journal.after) })
    .where(eq(journal.groupId, old.groupId))
  await changeEntries([{ op: 'mark', id, done: true }], context(2))
  await changeEntries([{ op: 'update', id, done: null }], context(3))
  await expect(list(id)).rejects.toMatchObject(notFound)
  await changeEntries([{ op: 'move', id, area: 'notes', parentId: null }], context(4))
  expect(await list(id)).toEqual({ entryVersion: 11, more: false, items: [
    { version: 8, chat: false, at: context(1).now.toISOString() },
    { version: 7, chat: false, at: context().now.toISOString() },
  ] })
  expect(await detail(id, 8)).toEqual({
    version: 8, title: 'Опыты', body: 'Рабочий набросок', previous: { title: 'Опыты', body: 'Начальный набросок' },
  })
  await changeEntries([restore(id, 11, 7)], context(5))
  expect((await readEntry(id, context())).entry).toMatchObject({ body: 'Начальный набросок', version: 12, area: 'notes' })
})

it('показывает текущий снимок после импорта, пока в журнале нет изменений', async () => {
  const [source] = await database.insert(entries).values({
    title: 'Альбом из архива', body: 'Подпись\n'.repeat(12500), version: 15, area: 'notes',
    updatedAt: context(1).now.toISOString(), editedAt: context().now.toISOString(),
  }).returning()
  const id = source!.id
  expect(await list(id)).toEqual({ entryVersion: 15, items: [
    { version: 15, chat: false, at: context().now.toISOString() },
  ], more: false })
  expect(await detail(id, 15)).toEqual({ version: 15, title: source!.title, body: source!.body, previous: null })
  await changeEntries([{ op: 'pin', id, expectedVersion: 15, pinned: true }], context(2))
  expect(await versions(id)).toEqual([15])
  await expect(changeEntries([restore(id, 16, 15)], context(2))).rejects.toMatchObject({ code: 'VALIDATION' })
  await changeEntries([{ op: 'update', id, title: 'Новый альбом' }], context(3))
  expect(await versions(id)).toEqual([17, 15])
  expect((await detail(id, 17)).previous).toEqual({ title: source!.title, body: source!.body })
})

it('возвращает текст и снимок ссылок отдельной правкой, повторяет квитанцию и поддерживает отмену', async () => {
  const oldBody = '🧭\r\n[[Лист|эскиз]]\r\n[[Номер]]\r\n[[Несколько штрихов]]'
  const { refs } = await changeEntries([
    { op: 'create', ref: 'target', area: 'notes', title: 'Лист' },
    { op: 'create', ref: 'archived', area: 'notes', title: 'Номер' },
    { op: 'create', ref: 'folder', folder: true, title: 'Мастерская' },
    { op: 'create', ref: 'source', area: 'notes', title: 'Гравюра', body: oldBody, links: [{ at: 3, targetId: '$target' }] },
    { op: 'create', ref: 'sameTitle', area: 'notes', title: 'Лист' },
  ], context())
  const id = refs.source!
  const windowId = randomUUID()
  const editId = randomUUID()
  const edit = { editId, windowId }
  await changeEntries([
    { op: 'update', id: refs.target, title: 'Подписанный лист' },
    { op: 'delete', id: refs.archived },
    { op: 'create', area: 'notes', title: 'Несколько штрихов' },
    { op: 'move', id, parentId: refs.folder },
    { op: 'pin', id, expectedVersion: 2, pinned: true },
  ], context(1))
  const currentBody = '[[Лист]]'
  const before = await changeEntries([
    { op: 'update', id, expectedVersion: 3, title: 'Оттиск', body: currentBody, links: [{ at: 0, targetId: refs.sameTitle }] },
  ], { ...context(2), ...edit })
  const onCommit = vi.fn()
  const request = { ...context(4), windowId, onCommit }
  expect(await versions(id)).toEqual([4, 1])
  await expect(changeEntries([restore(id, 3, 1)], request)).rejects.toMatchObject({ code: 'CONFLICT' })
  await expect(changeEntries([restore(id, 4, 4)], request)).rejects.toMatchObject({ code: 'VALIDATION' })
  await expect(changeEntries([restore(id, 4, 2)], request)).rejects.toMatchObject(notFound)
  await expect(changeEntries([restore(id, 4, 1)], { ...request, editId })).rejects.toMatchObject({ code: 'VALIDATION' })
  const input = [restore(id, 4, 1)]
  const returned = await changeEntries(input, request)
  expect(returned.groupId).not.toBe(before.groupId)
  expect(returned.entries).toEqual([{ id, version: 5 }])
  expect(await changeEntries(input, request)).toEqual(returned)
  expect(onCommit).toHaveBeenCalledTimes(1)
  expect(onCommit).toHaveBeenCalledWith(expect.objectContaining({ targets: ['notes'], entryIds: expect.arrayContaining([id]) }))
  expect(await versions(id)).toEqual([5, 4, 1])
  expect(await readEntry(id, context())).toMatchObject({
    entry: { version: 5, title: 'Гравюра', body: oldBody, pinned: true, parentId: refs.folder },
    links: [
      { at: 3, targetId: refs.target, title: 'Подписанный лист' },
      { targetId: refs.archived, title: null },
      { targetId: null, title: null },
    ],
  })
  await undoGroup(returned.groupId, context(5))
  expect(await versions(id)).toEqual([6, 5, 4, 1])
  expect(await readEntry(id, context())).toMatchObject({
    entry: { version: 6, title: 'Оттиск', body: currentBody, pinned: true, parentId: refs.folder },
    links: [{ at: 0, targetId: refs.sameTitle, title: 'Лист' }],
  })

  const again = await changeEntries([restore(id, 6, 1)], { ...context(6), windowId })
  const later = await changeEntries([{ op: 'update', id, expectedVersion: 7, body: 'Дополнение' }], { ...context(7), ...edit })
  expect(later.groupId).not.toBe(again.groupId)
  expect(await versions(id)).toEqual([8, 7, 6, 5, 4, 1])
  expect(await changeEntries(input, request)).toEqual(returned)
  expect(onCommit).toHaveBeenCalledTimes(1)
})

it('сохраняет привязки шага с закреплением после правки и не подбирает цели для старого снимка', async () => {
  const { refs, groupId } = await changeEntries([
    { op: 'create', ref: 'source', area: 'notes', body: '[[Образец]]' },
    { op: 'create', ref: 'target', area: 'notes', title: 'Образец' },
  ], context())
  await database.update(journal).set({ after: sql`${journal.after} - 'links' - 'folder'` }).where(eq(journal.groupId, groupId))
  const id = refs.source!
  await changeEntries([
    { op: 'update', id, body: 'См. [[Образец]]', links: [{ at: 4, targetId: refs.target }] },
    { op: 'pin', id, expectedVersion: 2, pinned: true },
  ], context(1))
  await changeEntries([{ op: 'update', id, body: 'Уточнить состав' }], context(2))
  await changeEntries([restore(id, 4, 3)], context(3))
  expect((await readEntry(id, context())).links).toMatchObject([{ at: 4, targetId: refs.target }])
  await changeEntries([restore(id, 5, 1)], context(4))
  expect((await readEntry(id, context())).links).toMatchObject([{ at: 0, targetId: null }])
})

it('закрывает старые версии удалённой заметки, папки и очищенной записи', async () => {
  const { refs } = await changeEntries([
    { op: 'create', ref: 'note', area: 'notes', title: 'Лист для проверки' },
    { op: 'create', ref: 'folder', folder: true, title: 'Листы' },
    { op: 'create', ref: 'quick', quick: true, body: 'Временная подпись' },
  ], context())
  await changeEntries([{ op: 'delete', id: refs.note }], context(1))
  expect(await clearExpiredEntries(context(38 * 86400))).toBe(1)
  for (const id of [refs.note!, refs.folder!, refs.quick!, randomUUID()]) {
    await expect(list(id)).rejects.toMatchObject(notFound)
    await expect(detail(id, 1)).rejects.toMatchObject(notFound)
  }
})

it('для начальной версии из архива сохраняет старую цель ссылки даже после первого закрепления', async () => {
  const { refs } = await changeEntries([
    { op: 'create', area: 'notes', title: 'Первая цель', ref: 'target' },
    { op: 'create', area: 'notes', title: 'Источник', body: '[[Первая цель]]', ref: 'source' },
  ], context())
  const id = refs.source!
  // После восстановления из архива есть индекс ссылок, но нет журнала исходного сервера.
  await database.delete(journal).where(sql`${journal.after}->>'id' = ${id}`)
  await changeEntries([{ op: 'pin', id, expectedVersion: 1, pinned: true }], context(1))
  await changeEntries([
    { op: 'update', id: refs.target, title: 'Новое название' },
    { op: 'create', area: 'notes', title: 'Первая цель' },
    { op: 'update', id, body: 'Без ссылки' },
  ], context(2))
  await changeEntries([restore(id, 3, 1)], context(3))
  expect((await readEntry(id, context())).links).toMatchObject([{ at: 0, title: 'Новое название', targetId: refs.target }])
})
