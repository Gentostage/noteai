import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { beforeAll, expect, it, vi } from 'vitest'
import type { ChatScope } from '../shared/chat'
import { maxEntryRelations } from '../shared/planner'
import { db } from '../server/db'
import { chats, entries, journal, sections } from '../server/db/schema'
import { applyPlan, changeEntries, findEntries, findEntryLinks, readBoard, readBoards, readEntry, savedEntryLinks, undoGroup } from '../server/engine'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const database = db(pool)
const context = (scope?: ChatScope) => ({
  pool, scope, clientId: randomUUID(), source: 'Тест досок', now: new Date('2032-04-16T12:00:00Z'),
})
const invalid = { code: 'VALIDATION' }
const denied = { code: 'SCOPE_VIOLATION' }
const missing = { code: 'NOT_FOUND' }
let scopes: Record<'boards' | 'home' | 'custom' | 'planner' | 'notes', ChatScope>

async function createChat(sectionId: string | null): Promise<ChatScope> {
  const [chat] = await database.insert(chats).values({ sectionId, title: 'Пробный чат' }).returning({ chatId: chats.id })
  return { sectionId, chatId: chat!.chatId }
}

beforeAll(async () => {
  const { refs } = await applyPlan([{ op: 'createSection', name: 'Мастерская', ref: 'custom' }], context())
  const builtin = await database.select({ id: sections.id, area: sections.builtin }).from(sections)
  const sectionId = (area: 'boards' | 'planner' | 'notes') => builtin.find(row => row.area === area)!.id
  scopes = {
    boards: await createChat(sectionId('boards')), planner: await createChat(sectionId('planner')),
    notes: await createChat(sectionId('notes')), home: await createChat(null), custom: await createChat(refs.custom!),
  }
})

async function createBoard(title: string, scope: ChatScope = scopes.boards) {
  const { refs, groupId } = await changeEntries([
    { op: 'create', title, folder: true, ref: 'board' },
    { op: 'create', title: 'Ожидание', folder: true, parentId: '$board', ref: 'first' },
    { op: 'create', title: 'В работе', folder: true, parentId: '$board', ref: 'second' },
    { op: 'create', title: 'Сделать набросок', body: 'Схема рамы', parentId: '$first', ref: 'card' },
    { op: 'create', title: 'Выбрать бумагу', parentId: '$second', ref: 'other' },
  ], context(scope))
  return { board: refs.board!, first: refs.first!, second: refs.second!, card: refs.card!, other: refs.other!, groupId }
}

it('создаёт три уровня в общей группе, по умолчанию использует область чата и сортирует по position', async () => {
  const { board, first, second, card, other, groupId } = await createBoard('Выставка акварели')
  expect(await readEntry(board, context(scopes.boards))).toMatchObject({
    entry: { area: 'boards', parentId: null, folder: true, labelSectionId: null },
    children: [{ id: first, folder: true }, { id: second, folder: true }],
  })
  expect(await readEntry(card, context(scopes.boards))).toMatchObject({
    entry: { folder: false, body: 'Схема рамы' }, path: [{ id: board }, { id: first }], related: [],
  })
  for (const area of [undefined, 'boards']) {
    const found = await findEntries({ area, folder: true, parentId: board }, context(scopes.boards))
    expect(found.items.map(row => row.id)).toEqual([first, second])
  }
  const found = await findEntries({ query: 'Схема рамы' }, context(scopes.boards))
  expect(found.items.map(row => row.id)).toEqual([card])

  await undoGroup(groupId, context())
  for (const id of [board, first, second, card, other]) await expect(readEntry(id, context())).rejects.toMatchObject(missing)
})

it('читает доску без описаний, с пустыми колонками и связанными записями в порядке добавления', async () => {
  const { board, first, second, card } = await createBoard('Альбом')
  const onCommit = vi.fn()
  const { refs } = await changeEntries([
    { op: 'create', area: 'notes', ref: 'note', title: 'Палитра', body: 'Описание палитры' },
    { op: 'create', area: 'planner', ref: 'task', title: 'Подобрать цвет', startDate: '2032-04-20', done: false },
    { op: 'update', id: card, relate: ['$task', '$note'] },
    { op: 'move', id: card, parentId: second },
  ], { ...context(), onCommit })
  expect(onCommit).toHaveBeenCalledWith(expect.objectContaining({
    targets: expect.arrayContaining(['boards', 'planner', 'notes']), entryIds: expect.arrayContaining([card, refs.note, refs.task]),
  }))
  const titles = { query: 'Подобрать цвет' }
  expect((await findEntryLinks(titles, context())).items).toEqual([
    { id: refs.task, title: titles.query, area: 'planner', path: [], task: true },
  ])
  expect((await findEntryLinks(titles, context(scopes.boards))).items).toEqual([
    { id: refs.task, title: titles.query, area: 'planner', path: [] },
  ])
  const data = await readBoard(board, context())
  expect(data).toMatchObject({
    title: 'Альбом', columns: [{ id: first, cards: [] }, { id: second, cards: [
      { title: 'Выбрать бумагу' },
      { id: card, title: 'Сделать набросок', related: [
        { id: refs.task, startDate: '2032-04-20', done: false, title: 'Подобрать цвет' },
        { id: refs.note, done: null, title: 'Палитра' },
      ] },
    ] }],
  })
  expect(JSON.stringify(data)).not.toContain('Схема рамы')
  expect(JSON.stringify(data)).not.toContain('Описание палитры')
  expect((await readBoards(context())).items.find(row => row.id === board)).toMatchObject({ cardCount: 2 })
  await expect(readBoard(card, context())).rejects.toMatchObject(missing)

  const unlink = vi.fn()
  await changeEntries([{ op: 'update', id: card, unrelate: [refs.note] }], { ...context(), onCommit: unlink })
  expect(unlink).toHaveBeenCalledWith(expect.objectContaining({ targets: ['boards'], entryIds: expect.arrayContaining([refs.note]) }))
  await changeEntries([{ op: 'delete', id: refs.task }], context())
  expect((await readBoard(board, context())).columns[1]?.cards[1]?.related).toEqual([])
})

it('откатывает весь план при неверном уровне, содержимом или переносе в другую область', async () => {
  const { board, first, card } = await createBoard('Школьная выставка')
  const long = 'Подпись. '.repeat(1000)
  await changeEntries([{ op: 'update', id: card, body: long }], context())
  for (const scope of [scopes.boards, scopes.home]) {
    await expect(changeEntries([{ op: 'update', id: card, expectedVersion: 2, body: 'Только начало' }], context(scope)))
      .rejects.toMatchObject(invalid)
  }
  const note = (await changeEntries([{ op: 'create', area: 'notes', title: 'Черновик' }], context())).entries[0]!.id
  const headline = 'Дополнительная запись'
  for (const operation of [
    { op: 'create', area: 'boards', title: headline },
    { op: 'create', title: headline, parentId: board },
    { op: 'create', title: headline, folder: true, parentId: first },
    { op: 'create', title: headline, parentId: card },
    { op: 'create', area: 'boards', title: headline, folder: true, body: 'Описание' },
    { op: 'create', title: ' ', body: 'Описание', parentId: first },
    { op: 'create', title: headline, parentId: first, quick: true },
    { op: 'update', id: card, title: ' ' },
    { op: 'update', id: card, startDate: '2032-04-17' },
    { op: 'update', id: card, reminder: 'off' },
    { op: 'update', id: card, checkedLines: [] },
    { op: 'update', id: card, labelSectionId: scopes.custom.sectionId },
    { op: 'mark', id: card, done: true },
    { op: 'pin', id: card, expectedVersion: 3, pinned: true },
    { op: 'move', id: first, parentId: null },
    { op: 'move', id: board, parentId: board },
    { op: 'move', id: card, parentId: board },
    { op: 'move', id: card, area: 'notes', parentId: null },
    { op: 'move', id: note, area: 'boards', parentId: first },
  ]) {
    await expect(changeEntries([
      { op: 'update', id: card, title: 'Правка перед ошибкой' }, operation,
    ], context())).rejects.toMatchObject(invalid)
  }
  expect((await readEntry(card, context())).entry).toMatchObject({ title: 'Сделать набросок', body: long, version: 2, parentId: first })
})

it('переносит между колонками и досками, проверяет версию и отменяет удаление колонки с содержимым', async () => {
  const source = await createBoard('Иллюстрации')
  const target = await createBoard('Подготовка афиши')
  const moved = await changeEntries([
    { op: 'move', id: source.card, parentId: target.second, beforeId: target.other, expectedVersion: 1 },
  ], context(scopes.boards))
  expect((await readEntry(target.second, context())).children.map(row => row.id)).toEqual([source.card, target.other])
  await expect(changeEntries([{ op: 'update', id: source.card, title: 'Старый черновик', expectedVersion: 1 }], context()))
    .rejects.toMatchObject({ code: 'CONFLICT' })
  await undoGroup(moved.groupId, context())
  expect((await readEntry(source.first, context())).children.map(row => row.id)).toEqual([source.card])
  expect((await readEntry(target.second, context())).children.map(row => row.id)).toEqual([target.other])

  const ordered = await changeEntries([{ op: 'move', id: source.second, parentId: source.board, beforeId: source.first }], context())
  expect((await readEntry(source.board, context())).children.map(row => row.id)).toEqual([source.second, source.first])
  await undoGroup(ordered.groupId, context())
  const { refs } = await changeEntries([
    { op: 'create', area: 'notes', title: 'Подборка оттенков', ref: 'note' },
    { op: 'update', id: source.card, relate: ['$note'] },
  ], context(scopes.home))
  for (const [id, count] of [[source.board, 1], [source.first, 0]] as const) {
    const { entry } = await readEntry(id, context())
    await expect(changeEntries([{ op: 'delete', id, expectedVersion: entry.version, expectedCardCount: count }], context()))
      .rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringContaining('Число карточек') })
  }
  const removed = await changeEntries([{ op: 'delete', id: source.first, expectedCardCount: 1 }], context(scopes.boards))
  await expect(readEntry(source.card, context())).rejects.toMatchObject(missing)
  expect((await readEntry(refs.note!, context())).backlinks).toEqual([])
  await undoGroup(removed.groupId, context())
  expect(await readEntry(source.card, context())).toMatchObject({
    path: [{ id: source.board }, { id: source.first }], related: [{ id: refs.note }],
  })
})

it('проверяет область при чтении, записи, отмене и возврате квитанции повтора', async () => {
  const board = await createBoard('Макет приглашения')
  const note = (await changeEntries([{ op: 'create', area: 'notes', title: 'Бумага', body: 'Фактура и плотность' }], context())).entries[0]!.id
  for (const name of ['planner', 'notes', 'custom'] as const) {
    const ctx = context(scopes[name])
    await expect(readEntry(board.card, ctx)).rejects.toMatchObject(denied)
    await expect(findEntries({ area: 'boards', folder: true }, ctx)).rejects.toMatchObject(denied)
    await expect(changeEntries([{ op: 'create', area: 'boards', title: 'Чужая доска', folder: true }], ctx)).rejects.toMatchObject(denied)
    await expect(changeEntries([{ op: 'update', id: board.card, title: 'Чужая правка' }], ctx)).rejects.toMatchObject(denied)
    await expect(undoGroup(board.groupId, ctx)).rejects.toMatchObject(denied)
  }
  await expect(readEntry(note, context(scopes.boards))).rejects.toMatchObject(denied)
  await expect(findEntries({ area: 'notes', query: 'Фактура' }, context(scopes.boards))).rejects.toMatchObject(denied)
  await expect(changeEntries([{ op: 'update', id: note, body: 'Чужая правка' }], context(scopes.boards))).rejects.toMatchObject(denied)
  expect(await findEntryLinks({ query: 'Бумага' }, context(scopes.boards))).toMatchObject({
    items: expect.arrayContaining([{ id: note, title: 'Бумага', area: 'notes', path: [] }]),
  })

  const scope = await createChat(scopes.boards.sectionId)
  const onCommit = vi.fn()
  const request = { ...context(scope), onCommit }
  const update = [{ op: 'update', id: board.card, relate: [note], expectedVersion: 1 }]
  const saved = await changeEntries(update, request)
  expect(await changeEntries(update, request)).toEqual(saved)
  expect(onCommit).toHaveBeenCalledTimes(1)
  expect((await readEntry(board.card, request)).related).toEqual([{ id: note, title: 'Бумага', area: 'notes' }])
  expect((await readEntry(note, context(scopes.notes))).backlinks).toEqual([])

  await database.update(chats).set({ sectionId: scopes.notes.sectionId }).where(eq(chats.id, scope.chatId))
  await expect(changeEntries(update, { ...request, scope: { ...scope, sectionId: scopes.notes.sectionId } }))
    .rejects.toMatchObject(denied)
  expect(onCommit).toHaveBeenCalledTimes(1)
})

it('связывает в порядке добавления, откатывает связь и возвращает скрытую цель после отмены удаления', async () => {
  const board = await createBoard('Подборка рисунков')
  const { refs } = await changeEntries([
    { op: 'create', area: 'notes', ref: 'note', title: 'Техника штриховки' },
    { op: 'create', area: 'planner', ref: 'task', title: 'Заказать рамки', done: false },
    { op: 'update', id: board.card, relate: ['$task', '$note', '$task'] },
  ], context(scopes.home))
  const related = [
    { id: refs.task!, title: 'Заказать рамки', area: 'planner' },
    { id: refs.note!, title: 'Техника штриховки', area: 'notes' },
  ]
  expect((await readEntry(board.card, context())).related).toEqual(related)
  const notice = vi.fn()
  await expect(changeEntries([{ op: 'update', id: board.card, relate: [refs.task] }], { ...context(), onCommit: notice }))
    .rejects.toMatchObject(invalid)
  expect(notice).not.toHaveBeenCalled()
  expect((await readEntry(board.card, context())).entry.version).toBe(2)
  const removedLink = await changeEntries([{ op: 'update', id: board.card, unrelate: [refs.task] }], context(scopes.boards))
  expect((await readEntry(board.card, context())).related).toEqual(related.slice(1))
  await undoGroup(removedLink.groupId, context())
  expect((await readEntry(board.card, context())).related).toEqual(related)

  const removedTask = await changeEntries([{ op: 'delete', id: refs.task }], context())
  expect((await readEntry(board.card, context())).related).toEqual(related.slice(1))
  await expect(changeEntries([{ op: 'update', id: board.card, relate: [refs.task] }], context())).rejects.toMatchObject(invalid)
  await undoGroup(removedTask.groupId, context())
  expect((await readEntry(board.card, context())).related).toEqual(related)
})

it('проверяет цели и предел связей по итогу изменения и сохраняет их при отмене старого снимка', async () => {
  const board = await createBoard('Техника иллюстрации')
  const { refs } = await changeEntries([
    { op: 'create', area: 'notes', folder: true, title: 'Подборка', ref: 'folder' },
    { op: 'create', area: 'notes', title: 'Запасной набросок', ref: 'spare' },
  ], context())
  for (const id of [board.other, refs.folder, randomUUID()]) {
    await expect(changeEntries([{ op: 'update', id: board.card, relate: [id] }], context())).rejects.toMatchObject(invalid)
  }
  for (const id of [board.board, board.first, refs.spare]) {
    await expect(changeEntries([{ op: 'update', id, relate: [refs.spare] }], context())).rejects.toMatchObject(invalid)
  }
  const notes = await database.insert(entries).values(Array.from({ length: maxEntryRelations }, (_, index) => ({
    area: 'notes' as const, title: `Вариант рисунка ${index + 1}`,
  }))).returning({ id: entries.id })
  const ids = notes.map(row => row.id)
  await changeEntries([{ op: 'update', id: board.card, relate: ids }], context())
  await expect(changeEntries([{ op: 'update', id: board.card, relate: [refs.spare] }], context())).rejects.toMatchObject(invalid)
  await changeEntries([{ op: 'update', id: board.card, unrelate: ids.slice(0, 1), relate: [refs.spare] }], context())

  const renamed = await changeEntries([{ op: 'update', id: board.card, title: 'Подготовить набросок' }], context())
  await database.update(journal).set({ before: sql`${journal.before} - 'related'` }).where(eq(journal.groupId, renamed.groupId))
  await undoGroup(renamed.groupId, context())
  const detail = await readEntry(board.card, context())
  expect(detail.entry.title).toBe('Сделать набросок')
  expect(detail.related?.map(row => row.id)).toEqual([...ids.slice(1), refs.spare])
})

it('исключает карточки из целей Markdown и объединяет два вида обратных ссылок', async () => {
  const board = await createBoard('Эскизы витрины')
  const title = 'Выставочная рамка'
  const body = `Размеры в [[${title}]].`
  const { refs } = await changeEntries([
    { op: 'create', area: 'notes', ref: 'note', title },
    { op: 'create', area: 'boards', ref: 'card', title, parentId: board.first },
    { op: 'create', area: 'boards', ref: 'both', title: 'Подготовить рамки', body, parentId: board.second, relate: ['$note'] },
    { op: 'create', area: 'boards', ref: 'relation', title: 'Подобрать рамки', parentId: board.second, relate: ['$note'] },
  ], context(scopes.home))
  const source = await readEntry(refs.both!, context())
  expect(source.links).toMatchObject([{ targetId: refs.note, title }])
  expect((await savedEntryLinks(pool, refs.both!, source.entry.version)).links).toEqual(source.links)
  expect((await readEntry(refs.note!, context())).backlinks).toEqual(expect.arrayContaining([
    { id: refs.both, area: 'boards', title: 'Подготовить рамки', excerpt: `Размеры в ${title}.`, boardId: board.board, boardTitle: 'Эскизы витрины' },
    { id: refs.relation, area: 'boards', title: 'Подобрать рамки', excerpt: '', boardId: board.board, boardTitle: 'Эскизы витрины' },
  ]))
  expect((await readEntry(refs.note!, context())).backlinks).toHaveLength(2)
  expect((await readEntry(refs.card!, context())).backlinks).toEqual([])
  const suggestions = await findEntryLinks({ query: title }, context(scopes.boards))
  expect(suggestions.items.map(row => row.id)).toEqual([refs.note])
  await expect(changeEntries([{ op: 'update', id: refs.both, links: [{ at: body.indexOf('[['), targetId: refs.card }] }], context()))
    .rejects.toMatchObject(invalid)
  await expect(changeEntries([{ op: 'update', id: refs.both, linkTo: refs.card }], context())).rejects.toMatchObject(missing)

  const edited = await changeEntries([{ op: 'update', id: refs.both, body: 'Уточнить размеры' }], context())
  await database.update(journal).set({
    before: sql`jsonb_set(${journal.before}, '{links}', ${JSON.stringify([{ at: body.indexOf('[['), targetId: refs.card }])}::jsonb)`,
  }).where(eq(journal.groupId, edited.groupId))
  await undoGroup(edited.groupId, context())
  expect((await readEntry(refs.both!, context())).links).toMatchObject([{ targetId: null }])
  expect((await readEntry(refs.card!, context())).backlinks).toEqual([])
})
