import { randomUUID } from 'node:crypto'
import { eq, inArray } from 'drizzle-orm'
import type { Pool } from 'pg'
import { expect, it, vi } from 'vitest'
import type { ChatScope } from '../shared/chat'
import { db } from '../server/db'
import { chats, entries, messages } from '../server/db/schema'
import { applyPlan, changeEntries, describeCatalog, findEntries, readBoard, readEntry, undoGroup, undoMessage } from '../server/engine'
import { withTemporaryDatabase } from './temp-db'

const denied = { code: 'SCOPE_VIOLATION' }
const invalid = { code: 'VALIDATION' }
const conflict = { code: 'CONFLICT' }
const context = (pool: Pool, scope?: ChatScope) => ({
  pool, scope, clientId: randomUUID(), source: 'Тест тегов ежедневника', now: new Date('2032-05-04T10:00:00Z'),
})

async function chatScope(pool: Pool, sectionId: string | null): Promise<ChatScope> {
  const [chat] = await db(pool).insert(chats).values({ sectionId, title: 'Пробный чат' }).returning({ id: chats.id })
  return { sectionId, chatId: chat!.id }
}

async function boardWithCard(pool: Pool, addTags?: string[]) {
  const { refs } = await changeEntries([
    { op: 'create', area: 'boards', ref: 'board', title: 'Выставка', folder: true },
    { op: 'create', parentId: '$board', ref: 'column', title: 'Подготовка', folder: true },
    { op: 'create', parentId: '$column', ref: 'card', title: 'Сверить макет', addTags },
  ], context(pool))
  return { board: refs.board!, card: refs.card! }
}

it('в чате раздела назначает тег по имени и ищет только по своей метке', () => withTemporaryDatabase(async (pool) => {
  const { refs: labels } = await applyPlan([
    { op: 'createSection', name: 'Макеты', ref: 'own' },
    { op: 'createSection', name: 'Афиши', ref: 'foreign' },
  ], context(pool))
  const section = await chatScope(pool, labels.own!)
  const home = await chatScope(pool, null)
  const { planner } = await describeCatalog({ pool })
  const plannerChat = await chatScope(pool, planner!.id)
  const { board, card } = await boardWithCard(pool, ['Материалы'])
  const { refs } = await changeEntries([
    { op: 'create', ref: 'local', title: 'Выбрать бумагу', labelSectionId: labels.own, done: false },
    { op: 'create', ref: 'foreign', title: 'Выбрать краску', labelSectionId: labels.foreign, done: true, addTags: ['Материалы', 'Палитра'] },
  ], context(pool))
  const local = refs.local!
  const tag = (await readBoard(board, context(pool))).tags.find(tag => tag.name === 'Материалы')!
  await expect(changeEntries([{ op: 'update', id: local, addTags: [{ id: tag.id }] }], context(pool, section))).rejects.toMatchObject(denied)
  await changeEntries([{ op: 'update', id: local, expectedVersion: 1, addTags: ['материалы'], important: true }], context(pool, section))
  await expect(changeEntries([{ op: 'update', id: local, removeTags: [{ id: tag.id }] }], context(pool, section))).rejects.toMatchObject(denied)
  await expect(changeEntries([{ op: 'update', id: refs.foreign, removeTags: ['Материалы'] }], context(pool, section))).rejects.toMatchObject(denied)
  await expect(readEntry(refs.foreign!, context(pool, section))).rejects.toMatchObject(denied)

  const own = { id: local, important: true, tags: ['Материалы'] }
  expect((await readEntry(local, context(pool, section))).entry).toMatchObject(own)
  const filter = { tag: 'МАТЕРИАЛЫ' }
  for (const input of [filter, { ...filter, area: 'planner' }]) {
    expect(await findEntries(input, context(pool, section))).toMatchObject({ items: [own], more: false })
  }
  expect((await findEntries({ tag: 'Палитра' }, context(pool, section))).items).toEqual([])
  expect((await findEntries(filter, context(pool, plannerChat))).items.map(item => item.id).sort()).toEqual([local, refs.foreign!].sort())
  expect((await findEntries(filter, context(pool, home))).items).toMatchObject([{ id: card, area: 'boards' }])
  await expect(findEntries({ ...filter, area: 'boards' }, context(pool, section))).rejects.toMatchObject(denied)

  for (const scope of [section, plannerChat, home]) {
    const target = { id: tag.id, expectedVersion: tag.version }
    await expect(changeEntries([{ op: 'updateTag', ...target, name: 'Абажур', color: 'green' }], context(pool, scope))).rejects.toMatchObject(denied)
    await expect(changeEntries([{ op: 'deleteTag', ...target, expectedCardCount: 1, expectedTaskCount: 2 }], context(pool, scope))).rejects.toMatchObject(denied)
  }
  await changeEntries([{ op: 'update', id: local, expectedVersion: 2, removeTags: ['материалы'] }], context(pool, section))
  expect((await findEntries(filter, context(pool, section))).items).toEqual([])
  expect((await readEntry(local, context(pool, section))).entry.important).toBe(true)
}))

it('повторяет квитанцию своего сообщения с новым тегом и проверяет метку при повторе и отмене', () => withTemporaryDatabase(async (pool) => {
  const { refs: labels } = await applyPlan([
    { op: 'createSection', name: 'Упаковка', ref: 'own' },
    { op: 'createSection', name: 'Печать', ref: 'foreign' },
  ], context(pool))
  const scope = await chatScope(pool, labels.own!)
  const { board } = await boardWithCard(pool)
  const create = [{ op: 'create', title: 'Подобрать ленту', ref: 'item', addTags: ['Отделка'], important: true }]
  const request = async () => {
    const [message] = await db(pool).insert(messages).values({
      chatId: scope.chatId, role: 'user', status: 'done', clientId: randomUUID(), text: 'Добавь важное дело с тегом «Отделка»',
    }).returning({ id: messages.id })
    return { ...context(pool, scope), messageId: message!.id, onCommit: vi.fn() }
  }
  const first = await request()
  const saved = await changeEntries(create, first)
  expect(await changeEntries(create, first)).toEqual(saved)
  expect(first.onCommit).toHaveBeenCalledTimes(1)
  expect((await readBoard(board, context(pool))).tags).toMatchObject([{ name: 'Отделка', taskCount: 1, cardCount: 0 }])
  await undoMessage(first.messageId, context(pool, scope))
  await expect(readEntry(saved.refs.item!, context(pool))).rejects.toMatchObject({ code: 'NOT_FOUND' })
  expect((await readBoard(board, context(pool))).tags).toEqual([])

  const next = await request()
  const { refs } = await changeEntries(create, next)
  await changeEntries([{ op: 'update', id: refs.item, expectedVersion: 1, labelSectionId: labels.foreign }], context(pool))
  await expect(changeEntries(create, next)).rejects.toMatchObject(denied)
  await expect(undoMessage(next.messageId, context(pool, scope))).rejects.toMatchObject(denied)
  expect((await readEntry(refs.item!, context(pool))).entry).toMatchObject({
    labelSectionId: labels.foreign, important: true, tags: ['Отделка'], version: 2,
  })
}))

it('учитывает заметку, выполненное дело и карточку в архиве при удалении общего тега', () => withTemporaryDatabase(async (pool) => {
  const { board, card } = await boardWithCard(pool, ['Выставка'])
  const { entries: [task, note] } = await changeEntries([
    { op: 'create', title: 'Подписать паспорт', done: true, addTags: ['выставка'] },
    { op: 'create', title: 'Паспорт', area: 'notes', addTags: ['выставка'] },
  ], context(pool))
  await changeEntries([{ op: 'shelve', id: card, expectedVersion: 1, shelved: true }], context(pool))
  const read = () => readBoard(board, context(pool))
  const [tag] = (await read()).tags
  expect(tag).toMatchObject({ name: 'Выставка', taskCount: 1, cardCount: 1, noteCount: 1 })
  const target = { op: 'deleteTag', id: tag!.id, expectedVersion: tag!.version, expectedCardCount: 1 }
  await expect(changeEntries([target], context(pool))).rejects.toMatchObject(invalid)
  for (const counts of [
    { expectedCardCount: 0, expectedTaskCount: 1, expectedNoteCount: 1 },
    { expectedCardCount: 1, expectedTaskCount: 0, expectedNoteCount: 1 },
    { expectedCardCount: 1, expectedTaskCount: 1 },
  ]) {
    await expect(changeEntries([{ ...target, ...counts }], context(pool))).rejects.toMatchObject(conflict)
  }
  expect((await read()).tags).toEqual([tag])
  const onCommit = vi.fn()
  const removed = await changeEntries([{ ...target, expectedTaskCount: 1, expectedNoteCount: 1 }], { ...context(pool), onCommit })
  expect(onCommit).toHaveBeenCalledExactlyOnceWith({ targets: ['boards', 'planner', 'notes'] })
  expect(await read()).toMatchObject({ tags: [], archive: [{ id: card, tags: [] }] })
  expect((await readEntry(task!.id, context(pool))).entry.tags ?? []).toEqual([])
  expect((await readEntry(note!.id, context(pool))).entry.tags).toEqual([])
  const filter = { area: 'planner', state: 'done', tag: 'Выставка' }
  expect((await findEntries(filter, context(pool))).items).toEqual([])
  await undoGroup(removed.groupId, context(pool))
  expect(await read()).toMatchObject({ tags: [{ id: tag!.id, taskCount: 1, cardCount: 1, noteCount: 1 }], archive: [{ id: card, tags: [tag!.id] }] })
  expect((await findEntries(filter, context(pool))).items).toMatchObject([{ id: task!.id, tags: ['Выставка'], version: 1 }])
  expect((await findEntries({ area: 'notes', tag: 'Выставка' }, context(pool))).items).toMatchObject([{ id: note!.id, tags: ['Выставка'], version: 1 }])
}))

it('отмена первого назначения сохраняет тег, если его назначили в другой области', () => withTemporaryDatabase(async (pool) => {
  const firstTask = await changeEntries([{ op: 'create', title: 'Собрать рамку', addTags: ['Рамка'] }], context(pool))
  const { board, card } = await boardWithCard(pool, ['рамка'])
  const firstCard = await changeEntries([{ op: 'update', id: card, addTags: ['Паспарту'] }], context(pool))
  const { entries: [task] } = await changeEntries([{ op: 'create', title: 'Вырезать паспарту', addTags: ['паспарту'] }], context(pool))
  const original = (await readBoard(board, context(pool))).tags
  const frame = original.find(tag => tag.name === 'Рамка')!
  const mat = original.find(tag => tag.name === 'Паспарту')!

  await undoGroup(firstTask.groupId, context(pool))
  await undoGroup(firstCard.groupId, context(pool))
  const remaining = (await readBoard(board, context(pool))).tags
  expect(remaining).toHaveLength(2)
  expect(remaining).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: frame.id, version: frame.version, cardCount: 1, taskCount: 0 }),
    expect.objectContaining({ id: mat.id, version: mat.version, cardCount: 0, taskCount: 1 }),
  ]))
  expect((await readEntry(card, context(pool))).entry.tags).toEqual(['Рамка'])
  expect((await readEntry(task!.id, context(pool))).entry.tags).toEqual(['Паспарту'])
}))

it('снимает важность ветки при переносе в заметки, сохраняет теги записей и возвращает важность при отмене', () => withTemporaryDatabase(async (pool) => {
  const { refs } = await changeEntries([
    { op: 'create', title: 'Подготовка', ref: 'root', important: true, addTags: ['Студия', 'Монтаж'] },
    { op: 'create', title: 'Стойки', ref: 'child', parentId: '$root', important: true, addTags: ['Студия'] },
    { op: 'create', title: 'Распорка', ref: 'leaf', parentId: '$child', important: true, addTags: ['Студия'] },
  ], context(pool))
  const root = refs.root!
  const update = await changeEntries([
    { op: 'update', id: root, expectedVersion: 1, important: false, removeTags: ['монтаж'] },
  ], context(pool))
  const edited = (await readEntry(root, context(pool))).entry
  expect(edited.important ?? false).toBe(false)
  expect(edited.tags).toEqual(['Студия'])
  await undoGroup(update.groupId, context(pool))
  const onCommit = vi.fn()
  const moved = await changeEntries([{ op: 'move', id: root, area: 'notes', parentId: null }], { ...context(pool), onCommit })
  expect(onCommit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ targets: expect.arrayContaining(['notes', 'planner', 'boards']) }))
  const rows = () => db(pool).select({ id: entries.id, area: entries.area, important: entries.important, tags: entries.tags })
    .from(entries).where(inArray(entries.id, Object.values(refs))).orderBy(entries.id)
  expect(await rows()).toMatchObject([root, refs.child!, refs.leaf!].sort().map(id => ({ id, area: 'notes', important: false })))
  expect((await readEntry(root, context(pool))).entry.tags).toEqual(['Студия', 'Монтаж'])
  expect((await readEntry(refs.child!, context(pool))).entry.tags).toEqual(['Студия'])
  expect((await readEntry(refs.leaf!, context(pool))).entry.tags).toEqual(['Студия'])
  const folders = await db(pool).select({ tags: entries.tags }).from(entries).where(eq(entries.folder, true))
  expect(folders).toEqual([{ tags: [] }, { tags: [] }])
  await undoGroup(moved.groupId, context(pool))
  const { entry, children } = await readEntry(root, context(pool))
  expect(entry).toMatchObject({ area: 'planner', important: true, tags: ['Студия', 'Монтаж'] })
  expect(children).toMatchObject([{ id: refs.child, important: true, tags: ['Студия'] }])
  expect((await readEntry(refs.leaf!, context(pool))).entry).toMatchObject({
    area: 'planner', parentId: refs.child, important: true, tags: ['Студия'],
  })
}))

it('быстрые записи отклоняют установку важности и тегов при создании и изменении', () => withTemporaryDatabase(async (pool) => {
  const { entries: [quick] } = await changeEntries([{ op: 'create', title: 'Пробный список', quick: true }], context(pool))
  for (const metadata of [{ important: true }, { addTags: ['Черновик'] }]) {
    await expect(changeEntries([{ op: 'create', title: 'Новый список', quick: true, ...metadata }], context(pool))).rejects.toMatchObject(invalid)
    await expect(changeEntries([{ op: 'update', id: quick!.id, expectedVersion: 1, ...metadata }], context(pool))).rejects.toMatchObject(invalid)
  }
  expect((await findEntries({ list: 'quick' }, context(pool))).items).toMatchObject([{ id: quick!.id, version: 1 }])
}))
