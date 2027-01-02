import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import type { Pool } from 'pg'
import { expect, it, vi } from 'vitest'
import type { ChatScope } from '../shared/chat'
import { db } from '../server/db'
import { journalPage } from '../server/assistant/feed'
import { chats, entries, files, journal, messages, sections, tags } from '../server/db/schema'
import { applyPlan, changeEntries, findEntries, readBoard, readBoards, readEntry, undoGroup, undoMessage } from '../server/engine'
import { search } from '../server/engine/search'
import { withTemporaryDatabase } from './temp-db'

const invalid = { code: 'VALIDATION' }
const denied = { code: 'SCOPE_VIOLATION' }
const conflict = { code: 'CONFLICT' }

async function setup(pool: Pool) {
  const database = db(pool)
  const context = (scope?: ChatScope) => ({
    pool, scope, clientId: randomUUID(), source: 'Тест досок', now: new Date('2032-04-16T12:00:00Z'),
  })
  const { refs } = await applyPlan([{ op: 'createSection', name: 'Мастерская', ref: 'custom' }], context())
  const builtin = await database.select({ id: sections.id, area: sections.builtin }).from(sections)
  async function chat(sectionId: string | null): Promise<ChatScope> {
    const [chat] = await database.insert(chats).values({ sectionId, title: 'Пробный чат' }).returning({ chatId: chats.id })
    return { sectionId, chatId: chat!.chatId }
  }
  const id = (area: string) => builtin.find(row => row.area === area)!.id
  const scopes = {
    boards: await chat(id('boards')), planner: await chat(id('planner')), notes: await chat(id('notes')),
    home: await chat(null), custom: await chat(refs.custom!),
  }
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
  return { context, scopes, createBoard }
}

it('добавляет теги по порядку, считает пункты вне кода и отменяет срок вместе с тегами', () => withTemporaryDatabase(async (pool) => {
  const { context, scopes, createBoard } = await setup(pool)
  const { board, first, card } = await createBoard('Работа над эскизами')
  const ctx = { ...context(), onCommit: vi.fn() }
  const commands = [{
    op: 'update', id: card, expectedVersion: 1, dueDate: '2032-04-20', addTags: ['Мастер', 'Печать', 'мастер'],
    body: '- [X] Бумага\n- [ ] Чернила\n\n```\n- [ ] Пример\n```',
  }]
  const result = await changeEntries(commands, ctx)
  expect(result.entries).toEqual([{ id: card, version: 2 }])
  expect(await changeEntries(commands, ctx)).toEqual(result)
  expect(ctx.onCommit).toHaveBeenCalledTimes(1)
  const data = await readBoard(board, context())
  const master = data.tags.find(tag => tag.name === 'Мастер')!
  const print = data.tags.find(tag => tag.name === 'Печать')!
  expect(master).toMatchObject({ color: 'orange', version: 1, cardCount: 1 })
  expect(print).toMatchObject({ color: 'blue', cardCount: 1 })
  expect(data.columns[0]!.cards[0]).toMatchObject({
    tags: [master.id, print.id], dueDate: '2032-04-20', checklist: { done: 1, total: 2 },
  })
  expect(JSON.stringify(data)).not.toContain('Чернила')
  expect(JSON.stringify(await journalPage(pool, {}, 'UTC'))).toContain('Мастер')
  for (const scope of [scopes.planner, scopes.notes, scopes.custom]) {
    await expect(changeEntries([{ op: 'update', id: card, removeTags: ['мастер'] }], context(scope))).rejects.toMatchObject(denied)
    await expect(undoGroup(result.groupId, context(scope))).rejects.toMatchObject(denied)
  }
  for (const cmd of [
    { op: 'update', id: first, addTags: ['Мастер'] },
    { op: 'create', area: 'planner', title: 'Проба', dueDate: '2032-04-20' },
    { op: 'create', area: 'notes', folder: true, title: 'Проба', addTags: ['Материалы'] },
    { op: 'update', id: card, dueDate: '0000-01-01' },
    { op: 'update', id: card, addTags: ['Я'.repeat(41)] },
    { op: 'update', id: card, addTags: Array.from({ length: 19 }, (_, i) => 'Номер ' + i) },
  ]) await expect(changeEntries([cmd], context())).rejects.toMatchObject(invalid)
  await undoGroup(result.groupId, context())
  const reverted = await readBoard(board, context())
  expect(reverted.tags).toEqual([])
  expect(reverted.columns[0]!.cards[0]).toMatchObject({ tags: [], dueDate: null, checklist: null, version: 3 })
}))

it('отменяет сообщение и убирает только его неизменённые теги без оставшихся карточек', () => withTemporaryDatabase(async (pool) => {
  const { context, scopes, createBoard } = await setup(pool)
  const { board, first, other } = await createBoard('Выставка')
  const database = db(pool)
  const messageId = randomUUID()
  await database.insert(messages).values({
    id: messageId, chatId: scopes.boards.chatId, clientId: randomUUID(), role: 'user', status: 'done', text: 'Добавь две карточки с тегами',
  })
  await changeEntries([
    { op: 'create', parentId: first, title: 'Афиша', addTags: ['Общий', 'Окрашенный', 'Удалённый', 'Временный'] },
    { op: 'create', parentId: first, title: 'Приглашение', addTags: ['Временный'] },
  ], { ...context(scopes.boards), messageId })
  const original = (await readBoard(board, context())).tags
  const id = (name: string) => original.find(tag => tag.name === name)!.id
  await changeEntries([
    { op: 'update', id: other, expectedVersion: 1, addTags: ['Общий'] },
    { op: 'updateTag', id: id('Окрашенный'), expectedVersion: 1, color: 'purple' },
    { op: 'deleteTag', id: id('Удалённый'), expectedVersion: 1, expectedCardCount: 1, expectedTaskCount: 0 },
  ], context())

  const undo = { ...context(scopes.boards), onCommit: vi.fn() }
  await expect(undoMessage(messageId, context(scopes.planner))).rejects.toMatchObject(denied)
  const result = await undoMessage(messageId, undo)
  expect(await undoMessage(messageId, undo)).toEqual(result)
  expect(undo.onCommit).toHaveBeenCalledTimes(1)
  const reverted = await readBoard(board, context())
  expect(reverted.columns[0]!.cards.map(card => card.title)).toEqual(['Сделать набросок'])
  expect(reverted.columns[1]!.cards[0]!.tags).toEqual([id('Общий')])
  expect(reverted.tags).toMatchObject([
    { name: 'Общий', cardCount: 1, version: 1 }, { name: 'Окрашенный', color: 'purple', cardCount: 0, version: 2 },
  ])
  expect(await database.select().from(tags).where(eq(tags.id, id('Удалённый')))).toMatchObject([{ archived: true, version: 2 }])
  const changes = await database.select().from(journal).where(eq(journal.groupId, result.groupId))
  expect(changes.filter(row => row.kind === 'tag').map(row => row.after.id)).toEqual([id('Временный')])
}))

it('меняет тег во всех досках, сверяет число карточек и не склеивает тёзок при отмене удаления', () => withTemporaryDatabase(async (pool) => {
  const { context, scopes, createBoard } = await setup(pool)
  const { board, card } = await createBoard('Оформление')
  const other = await createBoard('Макеты')
  await changeEntries([{ op: 'update', id: card, addTags: ['Цвет'] }], context(scopes.boards))
  const current = async () => (await readBoard(board, context())).tags[0]!
  const { id } = await current()
  await changeEntries([{ op: 'update', id: other.card, addTags: ['ЦВЕТ'] }], context(scopes.home))
  expect(await current()).toMatchObject({ id, cardCount: 2 })
  const change = [{ op: 'updateTag', id, name: 'Акцент', color: 'green', expectedVersion: 1 }]
  const ctx = { ...context(), onCommit: vi.fn() }
  for (const scope of [scopes.planner, scopes.notes, scopes.custom]) {
    await expect(changeEntries(change, context(scope))).rejects.toMatchObject(denied)
  }
  const renamed = await changeEntries(change, ctx)
  expect(await changeEntries(change, ctx)).toEqual(renamed)
  expect(ctx.onCommit).toHaveBeenCalledExactlyOnceWith({ targets: ['boards', 'planner', 'notes'] })
  expect((await readBoard(other.board, context())).tags[0]).toMatchObject({ id, name: 'Акцент', color: 'green' })
  await expect(changeEntries(change, context())).rejects.toMatchObject(conflict)
  await undoGroup(renamed.groupId, context())
  expect(await current()).toMatchObject({ id, version: 3, name: 'Цвет' })
  const remove = { op: 'deleteTag', id, expectedVersion: 3, expectedCardCount: 2, expectedTaskCount: 0 }
  await expect(changeEntries([{ ...remove, expectedCardCount: 1 }], context())).rejects.toMatchObject(conflict)
  const deletion = context()
  const removed = await changeEntries([remove], deletion)
  expect(await changeEntries([remove], deletion)).toEqual(removed)
  expect((await readBoard(board, context())).columns[0]!.cards[0]!.tags).toEqual([])
  await changeEntries([{ op: 'update', id: card, dueDate: '2032-04-22' }], context())
  const replacement = await changeEntries([{ op: 'update', id: other.other, addTags: ['цвет'] }], context())
  await expect(undoGroup(removed.groupId, context())).rejects.toMatchObject(conflict)
  expect((await current()).id).not.toBe(id)
  await undoGroup(replacement.groupId, context())
  await undoGroup(removed.groupId, context())
  expect((await readBoard(board, context())).columns[0]!.cards[0]!.tags).toEqual([id])
  await changeEntries([{ op: 'update', id: other.card, removeTags: [{ id }], dueDate: null }], context())
  expect(await current()).toMatchObject({ id, cardCount: 1 })
}))

it('архив скрывает карточку из списков, сохраняет обратную ссылку и учитывается при удалении ветки', () => withTemporaryDatabase(async (pool) => {
  const { context, scopes, createBoard } = await setup(pool)
  const { board, first, card } = await createBoard('Макеты')
  const { refs } = await changeEntries([
    { op: 'create', area: 'notes', title: 'План', ref: 'note' },
    { op: 'create', parentId: first, title: 'Чертёж', ref: 'next' },
    { op: 'update', id: card, relate: ['$note'], dueDate: '2032-04-16' },
  ], context())
  const command = [{ op: 'shelve', id: card, expectedVersion: 2, shelved: true }]
  const ctx = { ...context(scopes.boards), onCommit: vi.fn() }
  const receipt = await changeEntries(command, ctx)
  expect(await changeEntries(command, ctx)).toEqual(receipt)
  expect(ctx.onCommit).toHaveBeenCalledTimes(1)
  await expect(changeEntries(command, context())).rejects.toMatchObject(conflict)
  const data = await readBoard(board, context())
  expect(data.archive).toMatchObject([{ id: card, parentId: first, shelvedAt: expect.stringContaining('2032-04-16') }])
  expect(data.columns[0]!.cards.map(c => c.id)).toEqual([refs.next])
  expect((await readBoards(context())).items).toMatchObject([{ cardCount: 2, shelvedCount: 1, columnCount: 2 }])
  expect((await readEntry(first, context())).children.map(c => c.id)).toEqual([refs.next])
  expect((await readEntry(card, context())).entry.body).toBe('Схема рамы')
  expect((await readEntry(refs.note!, context())).backlinks).toMatchObject([{ id: card, boardId: board }])
  expect((await readEntry(refs.note!, context(scopes.notes))).backlinks).toEqual([])
  for (const scope of [scopes.planner, scopes.notes, scopes.custom]) {
    await expect(findEntries({ area: 'boards', list: 'archive' }, context(scope))).rejects.toMatchObject(denied)
  }
  expect((await findEntries({ area: 'boards', query: 'набросок' }, context())).items).toEqual([])
  const hits = async () => (await search({ group: 'cards', query: 'набросок' }, { ...context(), timeZone: 'UTC' })).cards!.items
  expect(await hits()).toEqual([])
  await expect(changeEntries([{ op: 'delete', id: first, expectedCardCount: 1 }], context())).rejects.toMatchObject(conflict)
  const deletion = await changeEntries([{ op: 'delete', id: first, expectedCardCount: 2 }], context())
  await expect(readEntry(card, context())).rejects.toMatchObject({ code: 'NOT_FOUND' })
  await undoGroup(deletion.groupId, context())
  const { version } = (await readBoard(board, context())).archive[0]!
  const back = await changeEntries([{ op: 'shelve', id: card, shelved: false, expectedVersion: version }], context(scopes.home))
  expect((await readBoard(board, context())).columns[0]!.cards.map(c => c.id)).toEqual([refs.next, card])
  expect(await hits()).toMatchObject([{ id: card }])
  await undoGroup(back.groupId, context())
  expect(await hits()).toEqual([])
}))

it('копирует карточку рядом и доску целиком без архива, сохраняя текстовые привязки и связи', () => withTemporaryDatabase(async (pool) => {
  const { context, scopes, createBoard } = await setup(pool)
  const { board, first, card, other } = await createBoard('План работ')
  const body = 'Вариант [[Схема]]'
  const { refs } = await changeEntries([
    { op: 'create', area: 'notes', title: 'Схема', ref: 'note' },
    { op: 'update', id: card, body, relate: ['$note'], addTags: ['Проба'], dueDate: '2032-05-01' },
    { op: 'update', id: '$note', title: 'Схема 2' },
    { op: 'create', area: 'notes', title: 'Схема' },
    { op: 'create', parentId: first, title: 'После', ref: 'next' },
    { op: 'shelve', id: other, shelved: true },
  ], context())
  const ctx = context(scopes.boards)
  const command = [{ op: 'copy', id: card, expectedVersion: 2, ref: 'duplicate' }]
  const single = await changeEntries(command, ctx)
  expect(await changeEntries(command, ctx)).toEqual(single)
  expect((await readBoard(board, context())).columns[0]!.cards.map(c => c.id)).toEqual([card, single.refs.duplicate, refs.next])
  const expected = { entry: { body }, related: [{ id: refs.note }], links: [{ targetId: refs.note, title: 'Схема 2' }] }
  expect(await readEntry(single.refs.duplicate!, context())).toMatchObject(expected)
  await expect(undoGroup(single.groupId, context(scopes.boards))).rejects.toMatchObject(denied)
  await undoGroup(single.groupId, context())
  expect((await readBoard(board, context())).columns[0]!.cards.map(c => c.id)).toEqual([card, refs.next])
  const copy = await changeEntries([{ op: 'copy', id: board, ref: 'list', expectedVersion: 1 }], context(scopes.home))
  const clone = await readBoard(copy.refs.list!, context())
  expect(clone).toMatchObject({
    title: 'План работ, копия', archive: [],
    columns: [
      { title: 'Ожидание', cards: [{ title: 'Сделать набросок', dueDate: '2032-05-01', tags: [clone.tags[0]!.id] }, { title: 'После' }] },
      { title: 'В работе', cards: [] },
    ],
  })
  const newCard = clone.columns[0]!.cards[0]!.id
  expect(newCard).not.toBe(card)
  await changeEntries([{ op: 'delete', id: board, expectedCardCount: 3 }], context())
  expect(await readEntry(newCard, context())).toMatchObject(expected)
  await undoGroup(copy.groupId, context())
  expect((await readBoards(context())).items).toEqual([])
}))

it('переносит в одноимённую или первую колонку другой доски, защищает версии и права', () => withTemporaryDatabase(async (pool) => {
  const { context, scopes, createBoard } = await setup(pool)
  const from = await createBoard('Карандаши')
  const to = await createBoard('Акварель')
  const transfer = [{ op: 'moveToBoard', id: from.other, boardId: to.board, expectedVersion: 1 }]
  for (const command of [transfer, [{ op: 'copy', id: from.card }], [{ op: 'shelve', id: from.card, shelved: true }]]) {
    for (const scope of [scopes.planner, scopes.notes, scopes.custom]) {
      await expect(changeEntries(command, context(scope))).rejects.toMatchObject(denied)
    }
  }
  await expect(changeEntries([{ op: 'copy', id: from.first }], context())).rejects.toMatchObject(invalid)
  await expect(changeEntries([{ op: 'shelve', id: from.board, shelved: true }], context())).rejects.toMatchObject(invalid)
  await expect(changeEntries([{ op: 'moveToBoard', id: from.card, boardId: from.board }], context())).rejects.toMatchObject(invalid)
  const ctx = context()
  const moved = await changeEntries(transfer, ctx)
  expect(await changeEntries(transfer, ctx)).toEqual(moved)
  expect((await readEntry(to.second, ctx)).children.map(row => row.id)).toEqual([to.other, from.other])
  await expect(changeEntries(transfer, context())).rejects.toMatchObject(conflict)
  await expect(changeEntries([{ op: 'copy', id: from.other, expectedVersion: 1 }], context())).rejects.toMatchObject(conflict)
  await undoGroup(moved.groupId, context())
  expect((await readEntry(from.other, ctx)).entry.parentId).toBe(from.second)
  await changeEntries([
    { op: 'update', id: to.second, title: 'Готово' },
    { op: 'moveToBoard', id: from.other, boardId: to.board, expectedVersion: 3 },
  ], context())
  expect((await readEntry(from.other, ctx)).entry.parentId).toBe(to.first)
}))

it('сортирует колонку один раз, сохраняет порядок пустых сроков и отменяет с проверкой версии', () => withTemporaryDatabase(async (pool) => {
  const { context, scopes, createBoard } = await setup(pool)
  const { board, first, card } = await createBoard('Оттиски')
  const { refs } = await changeEntries([
    { op: 'create', parentId: first, title: 'Второй слой', dueDate: '2032-05-04', ref: 'later' },
    { op: 'create', parentId: first, title: 'Яркий свет', ref: 'light' },
    { op: 'create', parentId: first, title: 'Выбрать цвет', dueDate: '2032-05-01', ref: 'early' },
    { op: 'create', parentId: first, title: 'Альбом', dueDate: '2032-05-01', ref: 'same' },
  ], context())
  const order = async () => (await readBoard(board, context())).columns[0]!.cards.map(row => row.id)
  const original = await order()
  const cmd = [{ op: 'sortColumn', by: 'dueDate', id: first, expectedVersion: 1 }]
  const ctx = context()
  await expect(changeEntries(cmd, context(scopes.planner))).rejects.toMatchObject(denied)
  await expect(changeEntries([{ ...cmd[0], id: card }], context())).rejects.toMatchObject(invalid)
  const sorted = await changeEntries(cmd, ctx)
  expect(await changeEntries(cmd, ctx)).toEqual(sorted)
  expect(await order()).toEqual([refs.early, refs.same, refs.later, card, refs.light])
  await expect(changeEntries(cmd, context())).rejects.toMatchObject(conflict)
  await undoGroup(sorted.groupId, context())
  expect(await order()).toEqual(original)
  await changeEntries([{ op: 'sortColumn', by: 'title', id: first, expectedVersion: 3 }], context())
  expect(await order()).toEqual([refs.same, refs.later, refs.early, card, refs.light])
  await changeEntries([{ op: 'move', id: refs.same, parentId: first }], context())
  expect((await order()).at(-1)).toBe(refs.same)
}))

it('меняет и копирует цвет колонки, убирает в архив больше ста карточек и возвращает одной группой', () => withTemporaryDatabase(async (pool) => {
  const { context, createBoard, scopes } = await setup(pool)
  const { board, first, card } = await createBoard('Раскладка')
  const color = [{ op: 'update', id: first, expectedVersion: 1, color: 'purple' }]
  for (const id of [board, card]) await expect(changeEntries([{ ...color[0], id }], context())).rejects.toMatchObject(invalid)
  const edit = context()
  const painted = await changeEntries(color, edit)
  expect(await changeEntries(color, edit)).toEqual(painted)
  await expect(changeEntries(color, context())).rejects.toMatchObject(conflict)
  await db(pool).insert(entries).values(Array.from({ length: 102 }, (_, i) => ({
    area: 'boards' as const, parentId: first, title: 'Лист ' + (i + 1),
  })))
  const duplicate = await changeEntries([{ op: 'copy', id: board, ref: 'new' }], context())
  const copied = (await readBoard(duplicate.refs.new!, context())).columns[0]!
  expect(copied.color).toBe('purple')
  expect(copied.cards).toHaveLength(103)
  await undoGroup(painted.groupId, context())
  const original = await readBoard(board, context())
  expect(original.columns[0]!.color).toBeNull()
  const command = { op: 'shelveColumn', id: first, expectedVersion: 3, expectedCardCount: 103 }
  await expect(changeEntries([command], context(scopes.custom))).rejects.toMatchObject(denied)
  await expect(changeEntries([{ ...command, expectedCardCount: 102 }], context())).rejects.toMatchObject(conflict)
  const ctx = { ...context(), onCommit: vi.fn() }
  const done = await changeEntries([command], ctx)
  expect(await changeEntries([command], ctx)).toEqual(done)
  expect(ctx.onCommit).toHaveBeenCalledTimes(1)
  await expect(changeEntries([command], context())).rejects.toMatchObject(conflict)
  const hidden = await readBoard(board, context())
  expect(hidden.archive).toHaveLength(103)
  expect(hidden.columns[0]!.cards).toEqual([])
  expect(hidden.columns[1]!.cards).toEqual(original.columns[1]!.cards)
  await undoGroup(done.groupId, context())
  const restored = await readBoard(board, context())
  expect(restored.columns[0]!.cards.map(row => row.id)).toEqual(original.columns[0]!.cards.map(row => row.id))
  expect(restored.archive).toEqual([])
}))

it('берёт первую доступную картинку до 5 МБ и убирает обложку вместе со ссылкой', () => withTemporaryDatabase(async (pool) => {
  const { context, createBoard } = await setup(pool)
  const { board, card } = await createBoard('Подборка')
  const limit = 5 * 1024 * 1024
  const image = (name: string, size: number) => ({
    id: randomUUID(), clientId: randomUUID(), sha256: '0'.repeat(64), name, type: 'image/png', width: 360, height: 240, size,
  })
  const chosen = image('Афиша.png', limit)
  await db(pool).insert(files).values([
    { ...image('Текст.pdf', 200), type: 'application/pdf', width: null, height: null },
    image('Огромная.png', limit + 1), chosen, image('Пример.png', 90),
  ])
  const body = '`![[Пример.png]]`\n\n![[Текст.pdf]] ![[Нет.png]] ![[Огромная.png]] ![[афиша.png]] ![[Пример.png]]'
  const first = async () => (await readBoard(board, context())).columns[0]!.cards[0]!
  await changeEntries([{ op: 'update', id: card, body }], context())
  expect((await first()).coverId).toBe(chosen.id)
  expect(await first()).not.toHaveProperty('body')
  await changeEntries([{ op: 'update', id: card, body: 'Без вложений' }], context())
  expect((await first()).coverId).toBeNull()
}))
