import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { expect, it } from 'vitest'
import { db } from '../server/db'
import { changeGroups, chats, journal } from '../server/db/schema'
import { changeEntries, clearExpiredEntries, describeCatalog, readEntry, undoGroup } from '../server/engine'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const database = db(pool)
const context = (seconds = 0) => ({
  pool, source: 'Редактор', clientId: randomUUID(), timeZone: 'UTC',
  now: new Date(Date.UTC(2031, 0, 1) + seconds * 1000),
})
const edit = (id: string, version: number, body: string) => [{ op: 'update', id, expectedVersion: version, body }]
const snapshots = (groupId: string) => database.select().from(journal).where(eq(journal.groupId, groupId))

it('отсчитывает паузу от последней правки вкладки, сохраняет все квитанции и отделяет создание', async () => {
  const windowId = randomUUID()
  const draft = { ...context(), windowId, editId: randomUUID() }
  const created = await changeEntries([{ op: 'create', area: 'notes', title: 'Пробный текст' }], draft)
  const { id } = created.entries[0]!
  const writes = []
  for (const [i, seconds] of [1, 590, 1189, 1789].entries()) {
    const input = edit(id, i + 1, `Строка ${i}`)
    const request = { ...context(seconds), windowId, editId: i === 1 ? randomUUID() : draft.editId }
    const result = await changeEntries(input, request)
    expect(result.entries).toEqual([{ id, version: i + 2 }])
    writes.push({ input, request, result })
  }
  const [a, b, c, d] = writes.map(w => w.result.groupId)
  expect(a).not.toBe(created.groupId)
  expect([b, c]).toEqual([a, a])
  expect(d).not.toBe(a)
  expect(await snapshots(a!)).toMatchObject([{ before: { body: '', version: 1 }, after: { body: 'Строка 2', version: 4 } }])
  expect(await snapshots(d!)).toMatchObject([{ before: { body: 'Строка 2', version: 4 }, after: { body: 'Строка 3', version: 5 } }])
  for (const { input, request, result } of writes.reverse()) {
    expect(await changeEntries(input, { ...request, now: context(3600).now, windowId: randomUUID() })).toEqual(result)
  }
  await expect(changeEntries(edit(id, 4, 'Устаревший текст'), { ...draft, clientId: randomUUID() })).rejects.toMatchObject({ code: 'CONFLICT' })
  expect((await readEntry(id, context())).entry).toMatchObject({ body: 'Строка 3', version: 5 })
})

it('не дописывает в сессию старого формата и возвращает её квитанцию при повторе', async () => {
  const { refs } = await changeEntries([{ op: 'create', area: 'notes', title: 'Фрагмент', ref: 'a' }], context())
  const editId = randomUUID()
  const request = { ...context(), editId }
  const input = edit(refs.a!, 1, 'Ранее сохранённый текст')
  const first = await changeEntries(input, request)
  await database.update(changeGroups).set({ clientId: 'note-edit:' + editId }).where(eq(changeGroups.id, first.groupId))
  const old = await snapshots(first.groupId)
  const later = await changeEntries(edit(refs.a!, 2, 'Продолжение'), { ...context(), editId })
  expect(later.groupId).not.toBe(first.groupId)
  expect(await changeEntries(input, request)).toEqual(first)
  expect(await snapshots(first.groupId)).toEqual(old)
})

it('чужая вкладка, другая запись, чат, перенос, удаление и отмена обрывают шаг даже при прежнем editId', async () => {
  const { refs } = await changeEntries([
    { op: 'create', area: 'notes', ref: 'a', title: 'Сцена' },
    { op: 'create', area: 'notes', ref: 'b', title: 'Площадка' },
    { op: 'create', folder: true, ref: 'folder', title: 'Подготовка' },
  ], context())
  const id = refs.a!
  const windowId = randomUUID()
  const editId = randomUUID()
  const groups = new Set<string>()
  const write = async (version: number, window = windowId) => {
    const saved = await changeEntries(edit(id, version, String(version)), { ...context(), editId, windowId: window })
    expect(groups.has(saved.groupId)).toBe(false)
    groups.add(saved.groupId)
    return saved.groupId
  }
  const before = await write(1)
  await write(2, randomUUID())
  await write(3)
  await changeEntries(edit(refs.b!, 1, 'Наблюдения'), { ...context(), windowId, editId: randomUUID() })
  await write(4)
  const sectionId = (await describeCatalog({ pool })).notes!.id
  const [chat] = await database.insert(chats).values({ sectionId, title: 'Диалог' }).returning()
  const scope = { chatId: chat!.id, sectionId }
  await changeEntries([{ op: 'update', id, append: 'Строка из чата' }], { ...context(), scope })
  const afterChat = await write(6)
  expect(await snapshots(afterChat)).toMatchObject([{ before: { body: '4\nСтрока из чата' } }])
  await changeEntries([{ op: 'move', id, parentId: refs.folder }], context())
  await write(8)
  const removed = await changeEntries([{ op: 'delete', id }], context())
  await undoGroup(removed.groupId, context())
  await write(11)
  expect(await snapshots(before)).toMatchObject([{ before: { version: 1 }, after: { version: 2 } }])
  await expect(undoGroup(before, context())).rejects.toMatchObject({ code: 'CONFLICT' })
})

it('отмена шага восстанавливает первые текст и привязку одноимённой ссылки, удаляет последнюю обратную ссылку', async () => {
  const body = '[[Панорама|снимок]]'
  const { refs } = await changeEntries([
    { op: 'create', ref: 'a', area: 'notes', title: 'Панорама' },
    { op: 'create', ref: 'b', area: 'notes', title: 'Панорама' },
    { op: 'create', ref: 'page', area: 'notes', body, links: [{ at: 0, targetId: '$a' }] },
  ], context())
  const id = refs.page!
  const editId = randomUUID()
  const first = await changeEntries(edit(id, 1, 'Промежуточный текст'), { ...context(), editId })
  const second = await changeEntries([{ ...edit(id, 2, body)[0], links: [{ at: 0, targetId: refs.b }] }], { ...context(), editId })
  expect(second.groupId).toBe(first.groupId)
  expect((await readEntry(refs.b!, context())).backlinks).toMatchObject([{ id }])
  await undoGroup(first.groupId, context())
  expect(await readEntry(id, context())).toMatchObject({ entry: { body, version: 4 }, links: [{ at: 0, targetId: refs.a }] })
  expect((await readEntry(refs.a!, context())).backlinks).toMatchObject([{ id }])
  expect((await readEntry(refs.b!, context())).backlinks).toEqual([])
})

it('стирает оба снимка шага быстрой записи, оставляет квитанции без текста', async () => {
  const { entries } = await changeEntries([{ op: 'create', quick: true, body: 'Первое уточнение' }], context())
  const id = entries[0]!.id
  const editId = randomUUID()
  const request = { ...context(), editId }
  const input = edit(id, 1, 'Второе уточнение')
  const first = await changeEntries(input, request)
  const last = await changeEntries(edit(id, 2, 'Последнее уточнение'), { ...context(), editId })
  expect(first.groupId).toBe(last.groupId)
  expect(await clearExpiredEntries(context(38 * 86400))).toBe(1)
  expect(await snapshots(first.groupId)).toMatchObject([{ before: { body: '', title: '' }, after: { body: '', title: '' } }])
  expect(await changeEntries(input, request)).toEqual(first)
  await expect(undoGroup(first.groupId, context())).rejects.toMatchObject({ code: 'CONFLICT' })
})
