import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import { expect, it, vi } from 'vitest'
import type { ChatScope } from '../shared/chat'
import { db } from '../server/db'
import { chats, entries, journal, messages } from '../server/db/schema'
import {
  applyPlan, changeEntries, describeCatalog, findEntries, readEntry, readNotebookPage, readNotebookTree, readTags, undoGroup, undoMessage,
} from '../server/engine'
import { withTemporaryDatabase } from './temp-db'

const now = '2033-06-11T08:00:00Z'
const context = (pool: Pool, scope?: ChatScope, at = now) => ({
  pool, scope, now: new Date(at), clientId: randomUUID(), source: 'Тест тегов заметок',
})
const denied = { code: 'SCOPE_VIOLATION' }
const invalid = { code: 'VALIDATION' }
const conflict = { code: 'CONFLICT' }

async function chatScope(pool: Pool, sectionId: string): Promise<ChatScope> {
  const [chat] = await db(pool).insert(chats).values({ sectionId, title: 'Пробный чат' }).returning({ id: chats.id })
  return { sectionId, chatId: chat!.id }
}

it('показывает теги всех заметок, сохраняет их порядок и делит отобранные заметки одним пределом', () => withTemporaryDatabase(async (pool) => {
  const { refs } = await changeEntries([
    { op: 'create', area: 'notes', folder: true, title: 'Папка', ref: 'folder' },
    { op: 'create', parentId: '$folder', title: 'Ранний эскиз', ref: 'early', addTags: ['Палитра', 'Альбом'] },
    { op: 'create', area: 'notes', title: 'Другой лист', ref: 'other', addTags: ['Контур'] },
    { op: 'create', area: 'notes', title: 'Удалённый лист', ref: 'archived', addTags: ['Закрытый'] },
    { op: 'delete', id: '$archived' },
    { op: 'create', title: 'Дело', addTags: ['Звонок'] },
  ], context(pool))
  const { refs: newer } = await changeEntries([
    { op: 'create', area: 'notes', title: 'Поздний эскиз', ref: 'late', addTags: ['Палитра'] },
    { op: 'create', area: 'notes', title: 'Черновой эскиз', ref: 'draft', addTags: ['Палитра'] },
  ], context(pool, undefined, '2033-06-11T09:00:00Z'))
  await changeEntries([refs.early, newer.late].map(id => ({ op: 'pin', id, expectedVersion: 1, pinned: true })), context(pool))
  const tags = await readTags(pool)
  const palette = tags.find(tag => tag.name === 'Палитра')!
  const album = tags.find(tag => tag.name === 'Альбом')!
  const unfiltered = await readNotebookPage(1, { pool })
  expect(unfiltered.pinned.map(item => item.id)).toEqual([newer.late, refs.early])
  expect(unfiltered.pinned[1]).toMatchObject({ folderName: 'Папка', tags: [palette.id, album.id] })
  expect(unfiltered.tags.map(tag => tag.name).sort()).toEqual(['Альбом', 'Контур', 'Палитра'])
  expect(unfiltered.tags.find(tag => tag.id === palette.id)).toEqual({ id: palette.id, name: palette.name, color: palette.color })
  expect(await readNotebookPage(1, { pool }, palette.id)).toEqual({ pinned: [unfiltered.pinned[0]], recent: [], more: true, tags: unfiltered.tags })
  expect(await readNotebookPage(3, { pool }, palette.id)).toMatchObject({
    pinned: unfiltered.pinned, recent: [{ id: newer.draft, tags: [palette.id] }], tags: unfiltered.tags, more: false,
  })
  expect(await readNotebookPage(1, { pool }, randomUUID())).toEqual({ pinned: [], recent: [], more: false, tags: unfiltered.tags })
  const onCommit = vi.fn()
  await changeEntries([
    { op: 'updateTag', id: palette.id, expectedVersion: palette.version, name: 'Эскиз', color: 'green' },
  ], { ...context(pool), onCommit })
  expect(onCommit).toHaveBeenCalledExactlyOnceWith({ targets: ['boards', 'planner', 'notes'] })
  expect((await readNotebookPage(3, { pool }, palette.id)).tags).toContainEqual({ id: palette.id, name: 'Эскиз', color: 'green' })
  expect((await readNotebookTree({ pool })).items.find(item => item.id === refs.early)).not.toHaveProperty('tags')
  await expect(changeEntries([{ op: 'update', id: refs.folder, addTags: ['Лишний'] }], context(pool))).rejects.toMatchObject(invalid)
}))

it('проверяет метки чата при поиске, назначении тега, копировании, повторе и отмене', () => withTemporaryDatabase(async (pool) => {
  const { refs: labels } = await applyPlan([
    { op: 'createSection', name: 'Макеты', ref: 'own' },
    { op: 'createSection', name: 'Афиши', ref: 'foreign' },
  ], context(pool))
  const own = await chatScope(pool, labels.own!)
  const catalog = await describeCatalog({ pool })
  const notebook = await chatScope(pool, catalog.notes!.id)
  const planner = await chatScope(pool, catalog.planner!.id)
  const { refs } = await changeEntries([
    { op: 'create', area: 'notes', title: 'Пример', ref: 'note', labelSectionId: labels.own },
    { op: 'create', area: 'notes', title: 'Чужой лист', ref: 'other', labelSectionId: labels.foreign, addTags: ['Тираж', 'Проба'] },
    { op: 'create', title: 'Проверить поля', ref: 'task', labelSectionId: labels.own, addTags: ['Тираж'] },
  ], context(pool))
  const [message] = await db(pool).insert(messages).values({
    chatId: own.chatId, role: 'user', status: 'done', clientId: randomUUID(), text: 'Назначь тег «Тираж» заметке «Пример».',
  }).returning({ id: messages.id })
  const request = { ...context(pool, own), messageId: message!.id, onCommit: vi.fn() }
  const assign = [{ op: 'update', id: refs.note, expectedVersion: 1, addTags: ['тираж', 'Макет'] }]
  const receipt = await changeEntries(assign, request)
  expect(await changeEntries(assign, request)).toEqual(receipt)
  expect(request.onCommit).toHaveBeenCalledTimes(1)
  await expect(changeEntries(assign, context(pool, own))).rejects.toMatchObject(conflict)
  const filter = { tag: 'ТИРАЖ' }
  expect((await findEntries(filter, context(pool, own))).items).toMatchObject([{ id: refs.task, tags: ['Тираж'] }])
  const expected = { id: refs.note, tags: ['Тираж', 'Макет'], version: 2 }
  expect((await findEntries({ ...filter, area: 'notes' }, context(pool, own))).items).toMatchObject([expected])
  expect((await readEntry(refs.note!, context(pool, own))).entry).toMatchObject(expected)
  expect((await findEntries(filter, context(pool, notebook))).items.map(item => item.id).sort()).toEqual([refs.note, refs.other].sort())
  expect((await findEntries({ area: 'notes', tag: 'Проба' }, context(pool, own))).items).toEqual([])
  await expect(findEntries({ ...filter, area: 'notes' }, context(pool, planner))).rejects.toMatchObject(denied)
  await expect(readEntry(refs.other!, context(pool, own))).rejects.toMatchObject(denied)
  await expect(changeEntries([{ ...assign[0], id: refs.other }], context(pool, own))).rejects.toMatchObject(denied)
  await expect(changeEntries([{ op: 'copy', id: refs.other }], context(pool, own))).rejects.toMatchObject(denied)
  await changeEntries([{ op: 'update', id: refs.note, expectedVersion: 2, labelSectionId: labels.foreign }], context(pool))
  await expect(changeEntries(assign, request)).rejects.toMatchObject(denied)
  await expect(undoMessage(request.messageId, context(pool, own))).rejects.toMatchObject(denied)
  expect((await readEntry(refs.note!, context(pool))).entry).toMatchObject({ ...expected, labelSectionId: labels.foreign, version: 3 })
}))

it('копирует заметку со снимком ссылок, меткой и тегами, сохраняя изначальную заметку при отмене', () => withTemporaryDatabase(async (pool) => {
  const { refs: labels } = await applyPlan([{ op: 'createSection', name: 'Листы', ref: 'label' }], context(pool))
  const labelSectionId = labels.label!
  const { refs } = await changeEntries([
    { op: 'create', area: 'notes', title: 'Альбом', folder: true, ref: 'folder', labelSectionId },
    { op: 'create', parentId: '$folder', title: 'Архив', body: '## Детали', ref: 'target' },
    { op: 'create', parentId: '$folder', title: 'Сборка', ref: 'source', addTags: ['Бумага', 'Эскиз'] },
  ], context(pool))
  const body = 'Порядок\n[[Архив#Детали]]\n[[Сборка]]'
  const links = [
    { at: body.indexOf('[['), targetId: refs.target!, headingAt: 'Архив'.length },
    { at: body.lastIndexOf('[['), targetId: refs.source! },
  ]
  await changeEntries([
    { op: 'update', id: refs.source, expectedVersion: 1, body, links },
    { op: 'update', id: refs.target, title: 'Папка материалов' },
    { op: 'pin', id: refs.source, expectedVersion: 2, pinned: true },
  ], context(pool))
  await changeEntries([{ op: 'setTemplate', id: refs.source, expectedVersion: 3, template: true }], context(pool))
  await expect(changeEntries([{ op: 'copy', id: refs.source, expectedVersion: 3 }], context(pool))).rejects.toMatchObject(conflict)
  await expect(changeEntries([{ op: 'copy', id: refs.folder }], context(pool))).rejects.toMatchObject(invalid)
  const result = await changeEntries([{ op: 'copy', id: refs.source, expectedVersion: 4, ref: 'copy' }], context(pool))
  const copy = await readEntry(result.refs.copy!, context(pool))
  expect(copy.entry).toMatchObject({
    title: 'Сборка, копия', body, parentId: refs.folder, labelSectionId, area: 'notes', tags: ['Бумага', 'Эскиз'], folder: false, pinned: false, version: 1,
  })
  expect(copy.entry).not.toHaveProperty('template')
  expect(copy.links).toMatchObject(links)
  const [change] = await db(pool).select().from(journal).where(eq(journal.groupId, result.groupId))
  expect(change).toMatchObject({ after: { id: copy.entry.id, links } })
  const source = () => readEntry(refs.source!, context(pool))
  expect((await source()).entry).toMatchObject({ pinned: true, template: true, version: 4 })
  expect((await readEntry(refs.source!, context(pool, await chatScope(pool, labelSectionId)))).entry).not.toHaveProperty('template')
  await undoGroup(result.groupId, context(pool))
  await expect(readEntry(copy.entry.id, context(pool))).rejects.toMatchObject({ code: 'NOT_FOUND' })
  expect((await source()).links).toMatchObject(links)
  expect((await readTags(pool)).map(tag => tag.noteCount)).toEqual([1, 1])
}))

it('возвращает важность и теги при отмене переноса, записанного до поддержки тегов заметок', () => withTemporaryDatabase(async (pool) => {
  const { refs } = await changeEntries([
    { op: 'create', title: 'Пробный тираж', ref: 'task', important: true, addTags: ['Печать'] },
  ], context(pool))
  const id = refs.task!
  const moved = await changeEntries([{ op: 'move', id, expectedVersion: 1, area: 'notes', parentId: null }], context(pool))
  await db(pool).update(entries).set({ tags: [] }).where(eq(entries.id, id))
  await db(pool).update(journal).set({
    before: sql`${journal.before} - 'template'`,
    after: sql`jsonb_set(${journal.after} - 'template', '{tags}', '[]'::jsonb)`,
  }).where(eq(journal.groupId, moved.groupId))
  expect((await readEntry(id, context(pool))).entry).toMatchObject({ area: 'notes', important: false, version: 2 })
  expect((await readTags(pool))[0]).toMatchObject({ noteCount: 0, taskCount: 0 })
  await undoGroup(moved.groupId, context(pool))
  expect((await readEntry(id, context(pool))).entry).toMatchObject({ area: 'planner', important: true, tags: ['Печать'], version: 3 })
}))

it('оставляет общий тег при отмене его создания, если им позже пометили заметку', () => withTemporaryDatabase(async (pool) => {
  const task = await changeEntries([{ op: 'create', title: 'Вырезать лист', addTags: ['Бумага'] }], context(pool))
  const { refs } = await changeEntries([
    { op: 'create', area: 'notes', title: 'Размеры листа', ref: 'note', addTags: ['Бумага'] },
  ], context(pool))
  const [tag] = await readTags(pool)
  await undoGroup(task.groupId, context(pool))
  expect(await readTags(pool)).toEqual([{ ...tag, taskCount: 0, noteCount: 1 }])
  expect((await readEntry(refs.note!, context(pool))).entry.tags).toEqual(['Бумага'])
}))
