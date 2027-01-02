import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import type { Pool } from 'pg'
import { expect, it, vi } from 'vitest'
import { db } from '../server/db'
import { chats, entries, journal } from '../server/db/schema'
import { changeEntries, describeCatalog, findEntries, readEntry, readNotebookPage, readNotebookTree, undoGroup } from '../server/engine'
import { withTemporaryDatabase } from './temp-db'

const context = (pool: Pool, date = '2033-06-11T08:00:00Z') => ({
  pool, timeZone: 'UTC', now: new Date(date), source: 'Тест', clientId: randomUUID(),
})

it('показывает все закреплённые и ограничивает недавние, не отдавая их тексты', () => withTemporaryDatabase(async (pool) => {
  const { refs } = await changeEntries([
    { op: 'create', folder: true, title: 'Папка', ref: 'folder' },
    { op: 'create', parentId: '$folder', title: 'Указатель', body: 'Содержимое', ref: 'note' },
    { op: 'create', title: 'Ежедневник', area: 'planner' },
    { op: 'create', area: 'notes', title: 'Удалённая заметка', ref: 'archived' },
    { op: 'delete', id: '$archived' },
  ], context(pool))
  await changeEntries([{ op: 'pin', id: refs.note, expectedVersion: 1, pinned: true }], context(pool, '2033-06-11T12:00:00Z'))
  await db(pool).insert(entries).values(Array.from({ length: 31 }, (_, i) => ({
    area: 'notes' as const, title: `Выпуск ${i + 1}`, body: 'Фрагмент', updatedAt: new Date(Date.UTC(2033, 5, 11, 9, i)).toISOString(),
  })))
  const first = await readNotebookPage(30, { pool })
  expect(first.pinned).toEqual([{
    id: refs.note, title: 'Указатель', folderName: 'Папка', version: 2, pinned: true, editedAt: '2033-06-11T08:00:00.000000Z',
  }])
  expect(first.more).toBe(true)
  expect(first.recent.map(note => note.title)).toEqual(Array.from({ length: 30 }, (_, i) => `Выпуск ${31 - i}`))
  expect(first.recent.every(note => !note.pinned && note.folderName === null)).toBe(true)
  const extended = await readNotebookPage(60, { pool })
  expect(extended).toEqual({ pinned: first.pinned, recent: [...first.recent, expect.objectContaining({ title: 'Выпуск 1' })], more: false, tags: [] })
  expect(JSON.stringify(extended)).not.toMatch(/body|preview|Фрагмент|Содержимое/)
}))

it('закрепляет с проверкой прав и версии, отменой, квитанцией и единственным событием', () => withTemporaryDatabase(async (pool) => {
  const { refs } = await changeEntries([
    { op: 'create', folder: true, title: 'Папка', ref: 'folder' },
    { op: 'create', area: 'notes', title: 'Заметка', ref: 'note' },
    { op: 'create', title: 'Ежедневник', ref: 'task' },
  ], context(pool))
  const id = refs.note!
  const catalog = await describeCatalog({ pool })
  const [planner, notes] = await db(pool).insert(chats).values([
    { sectionId: catalog.planner!.id, title: 'Дела' }, { sectionId: catalog.notes!.id, title: 'Заметки' },
  ]).returning()
  const onCommit = vi.fn()
  const request = { ...context(pool), onCommit, scope: { chatId: notes!.id, sectionId: notes!.sectionId } }
  const command = { op: 'pin', id, expectedVersion: 1, pinned: true }
  await expect(changeEntries([{ op: 'pin', id, pinned: true }], context(pool))).rejects.toMatchObject({ code: 'VALIDATION' })
  await expect(changeEntries([command], { ...context(pool), scope: { chatId: planner!.id, sectionId: planner!.sectionId } }))
    .rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
  for (const other of [refs.folder, refs.task]) {
    await expect(changeEntries([{ ...command, id: other }], context(pool))).rejects.toMatchObject({ code: 'VALIDATION' })
  }
  const first = await changeEntries([command], request)
  expect(await changeEntries([command], request)).toEqual(first)
  expect(onCommit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ entryIds: [id] }))
  await expect(changeEntries([{ ...command, pinned: false }], context(pool))).rejects.toMatchObject({ code: 'CONFLICT' })
  const [change] = await db(pool).select().from(journal).where(eq(journal.groupId, first.groupId))
  expect(change).toMatchObject({ before: { pinned: false, version: 1 }, after: { pinned: true, version: 2 } })
  expect((await readEntry(id, { pool })).entry.pinned).toBe(true)
  expect((await readNotebookTree({ pool })).items.find(row => row.id === id)?.pinned).toBe(true)
  expect((await findEntries({ area: 'notes', folder: false }, { pool })).items[0]?.pinned).toBe(true)
  await undoGroup(first.groupId, context(pool))
  expect((await readNotebookPage(30, { pool })).recent).toMatchObject([{ id, version: 3, pinned: false }])
}))

it('снимает закрепление при переносе и удалении ветки, а отмена восстанавливает его и порядок', () => withTemporaryDatabase(async (pool) => {
  const { refs } = await changeEntries([
    { op: 'create', folder: true, title: 'Каталог', ref: 'folder' },
    { op: 'create', parentId: '$folder', title: 'Тихая', ref: 'note' },
    { op: 'create', area: 'notes', title: 'Соседняя', ref: 'next' },
  ], context(pool))
  const id = refs.note!
  await changeEntries([{ op: 'pin', id, expectedVersion: 1, pinned: true }], context(pool, '2033-06-11T09:00:00Z'))
  const moved = await changeEntries([{ op: 'move', id, area: 'planner', parentId: null }], context(pool, '2033-06-11T10:00:00Z'))
  expect((await readEntry(id, { pool })).entry).toMatchObject({ area: 'planner', pinned: false })
  expect(await readNotebookPage(30, { pool })).toMatchObject({ pinned: [], recent: [{ id: refs.next }] })
  await undoGroup(moved.groupId, context(pool, '2033-06-11T11:00:00Z'))
  const deleted = await changeEntries([{ op: 'delete', id: refs.folder }], context(pool, '2033-06-11T12:00:00Z'))
  expect((await readNotebookPage(30, { pool })).pinned).toEqual([])
  await expect(changeEntries([{ op: 'pin', id, expectedVersion: 5, pinned: false }], context(pool)))
    .rejects.toMatchObject({ code: 'NOT_FOUND' })
  await undoGroup(deleted.groupId, context(pool, '2033-06-11T13:00:00Z'))
  expect((await readNotebookPage(30, { pool })).pinned).toMatchObject([{
    id, folderName: 'Каталог', pinned: true, editedAt: '2033-06-11T08:00:00.000000Z',
  }])
  await changeEntries([{ op: 'pin', id, expectedVersion: 6, pinned: false }], context(pool, '2033-06-11T14:00:00Z'))
  await changeEntries([{ op: 'move', id, parentId: null }], context(pool, '2033-06-11T15:00:00Z'))
  const current = async () => (await readNotebookPage(30, { pool })).recent.find(note => note.id === id)!
  expect(await current()).toMatchObject({ folderName: null, editedAt: '2033-06-11T08:00:00.000000Z' })
  await changeEntries([{ op: 'update', id, title: 'Тихая' }], context(pool, '2033-06-11T16:00:00Z'))
  expect((await current()).editedAt).toBe('2033-06-11T08:00:00.000000Z')
  await changeEntries([{ op: 'update', id, title: 'Сигнал' }], context(pool, '2033-06-11T17:00:00Z'))
  expect((await readNotebookPage(30, { pool })).recent[0]).toMatchObject({ id, editedAt: '2033-06-11T17:00:00.000000Z' })
  await changeEntries([{ op: 'update', id, body: 'Открываем окно' }], context(pool, '2033-06-11T18:00:00Z'))
  expect((await current()).editedAt).toBe('2033-06-11T18:00:00.000000Z')
}))
