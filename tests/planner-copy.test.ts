import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import type { Pool } from 'pg'
import { expect, it, vi } from 'vitest'
import type { ChatScope } from '../shared/chat'
import { db } from '../server/db'
import { chats, entries, entryReminders, files, journal } from '../server/db/schema'
import { applyPlan, changeEntries, readEntry, readReminders, respondToReminders, undoGroup } from '../server/engine'
import { withTemporaryDatabase } from './temp-db'

const context = (pool: Pool, at = '2032-04-20T08:40Z', scope?: ChatScope) => ({
  pool, timeZone: 'Europe/Berlin', now: new Date(at), source: 'Тест копирования дела', clientId: randomUUID(), scope,
})

it('копирует живую ветку одной группой и сохраняет порядок, поля, вложения и цели ссылок', () => withTemporaryDatabase(async (pool) => {
  const database = db(pool)
  const file = {
    id: randomUUID(), clientId: randomUUID(), name: 'Эскиз.png', type: 'image/png', size: 20, sha256: '0'.repeat(64),
  }
  await database.insert(files).values(file)
  const { refs: { workspace } } = await applyPlan([{ op: 'createSection', name: 'Мастерская', ref: 'workspace' }], context(pool))
  const { refs } = await changeEntries([
    { op: 'create', ref: 'parent', title: 'Пробный проект', labelSectionId: workspace },
    {
      op: 'create', ref: 'source', parentId: '$parent', title: 'Подготовка', done: true, important: true,
      addTags: ['План', 'Мастерская'], startDate: '2032-04-20', endDate: '2032-04-22',
    },
    { op: 'create', ref: 'next', parentId: '$parent', title: 'Следующее дело', done: false },
    { op: 'create', ref: 'event', parentId: '$source', title: 'Пробный запуск', startAt: '2032-04-21T11:00Z' },
    { op: 'create', ref: 'leaf', parentId: '$event', body: 'Свериться с [[Подготовка]]' },
    { op: 'create', ref: 'list', parentId: '$source', title: 'Материалы', body: 'Бумага\nКарандаш', checkedLines: [0] },
    { op: 'create', ref: 'deleted', parentId: '$source', title: 'Старый вариант' },
    { op: 'create', parentId: '$deleted', title: 'Удалённая подзапись' },
    { op: 'create', ref: 'note', area: 'notes', title: 'Описание эскиза' },
  ], context(pool))
  const body = 'Порядок работ\r\n[[Пробный запуск]] ![[Эскиз.png]] [[Описание эскиза]] [[Старый вариант]] [[Ещё нет]]'
  await changeEntries([
    { op: 'move', id: refs.list, parentId: refs.source, beforeId: refs.event },
    { op: 'update', id: refs.source, body },
    { op: 'update', id: refs.note, title: 'Эскиз обновлён' },
    { op: 'delete', id: refs.deleted },
  ], context(pool))
  const original = await readEntry(refs.source!, context(pool))
  const ctx = { ...context(pool), onCommit: vi.fn() }
  const command = [{ op: 'copy', id: refs.source, expectedVersion: original.entry.version, ref: 'copy' }]
  const result = await changeEntries(command, ctx)
  const id = result.refs.copy!
  expect(result.entries).toEqual([{ id, version: 1 }])
  expect(await changeEntries(command, ctx)).toEqual(result)
  expect(ctx.onCommit).toHaveBeenCalledTimes(1)

  const copy = await readEntry(id, ctx)
  expect(copy.entry).toMatchObject({
    title: 'Подготовка, копия', body, parentId: refs.parent, labelSectionId: workspace,
    done: false, doneAt: null, startDate: '2032-04-20', endDate: '2032-04-22',
  })
  expect(copy.files).toMatchObject([{ id: file.id, name: file.name }])
  expect(copy.children).toMatchObject([
    { title: 'Материалы', checkedLines: [] }, { title: 'Пробный запуск', done: null, startAt: '2032-04-21T11:00:00.000Z' },
  ])
  const [list, event] = copy.children
  const eventDetail = await readEntry(event!.id, ctx)
  expect(eventDetail.children).toHaveLength(1)
  const leaf = await readEntry(eventDetail.children[0]!.id, ctx)
  expect(leaf.entry.body).toBe('Свериться с [[Подготовка]]')
  expect(leaf.links).toMatchObject([{ targetId: id, title: 'Подготовка, копия' }])
  expect(copy.links).toMatchObject([
    { targetId: event!.id, title: 'Пробный запуск' }, { targetId: refs.note, title: 'Эскиз обновлён' },
    { targetId: refs.deleted, title: null }, { targetId: null },
  ])
  const [sourceRow] = await database.select().from(entries).where(eq(entries.id, refs.source!))
  const [copiedRow] = await database.select().from(entries).where(eq(entries.id, id))
  expect(copiedRow).toMatchObject({ important: true, tags: sourceRow!.tags })
  expect(copiedRow!.tags).toHaveLength(2)
  expect((await readEntry(refs.parent!, ctx)).children.map(item => item.id)).toEqual([refs.source, refs.next, id])
  const changes = await database.select().from(journal).where(eq(journal.groupId, result.groupId)).orderBy(journal.position)
  const ids = [id, list!.id, event!.id, leaf.entry.id]
  expect(changes.map(change => change.after.id)).toEqual(ids)
  expect(changes[0]!.after).toMatchObject({ links: copy.links.flatMap(({ at, targetId }) => targetId ? [{ at, targetId }] : []) })

  await undoGroup(result.groupId, context(pool))
  for (const id of ids) await expect(readEntry(id, ctx)).rejects.toMatchObject({ code: 'NOT_FOUND' })
  expect(await readEntry(refs.source!, ctx)).toEqual(original)
  expect((await readEntry(refs.parent!, ctx)).children.map(item => item.id)).toEqual([refs.source, refs.next])
}))

it('сохраняет настройку напоминания без прежней доставки и начинает считать срок от момента копии', () => withTemporaryDatabase(async (pool) => {
  const { refs } = await changeEntries([
    { op: 'create', ref: 'root', title: 'Программа' },
    { op: 'create', ref: 'past', parentId: '$root', title: 'Открытие', startAt: '2032-04-20T08:25Z', reminder: 'start' },
    { op: 'create', ref: 'soon', parentId: '$root', title: 'Продолжение', startAt: '2032-04-20T09:00Z', reminder: '5m' },
  ], context(pool, '2032-04-20T07:00Z'))
  await changeEntries([{ op: 'update', id: refs.soon, reminder: '1h' }], context(pool, '2032-04-20T07:15Z'))
  const old = context(pool, '2032-04-20T08:35Z')
  const { items } = await readReminders(old)
  await respondToReminders({ action: 'dismiss', clientIds: [items.find(item => item.id === refs.past)!.clientId] }, old)
  await respondToReminders({ action: '10m', clientIds: [items.find(item => item.id === refs.soon)!.clientId] }, old)

  const at = context(pool)
  const result = await changeEntries([{ op: 'copy', id: refs.root, ref: 'copy' }], at)
  const [past, soon] = (await readEntry(result.refs.copy!, at)).children
  expect(past).toMatchObject({ startAt: '2032-04-20T08:25:00.000Z', reminder: 'start' })
  expect(soon).toMatchObject({ startAt: '2032-04-20T09:00:00.000Z', reminder: '1h' })
  expect((await db(pool).select().from(entryReminders)).map(row => row.entryId).sort()).toEqual([refs.past, refs.soon].sort())
  expect(await readReminders(at)).toMatchObject({ items: [], nextAt: '2032-04-20T08:45:00.000Z' })
  expect(await readReminders(context(pool, '2032-04-20T08:45Z'))).toMatchObject({
    items: [{ id: refs.soon, reminderVersion: 2 }], nextAt: '2032-04-20T09:00:00.000Z',
  })

  const moved = await changeEntries([
    { op: 'update', id: soon!.id, startAt: '2032-04-20T11:00Z' },
  ], context(pool, '2032-04-20T08:46Z'))
  expect((await readReminders(context(pool, '2032-04-20T09:00Z'))).nextAt).toBe('2032-04-20T10:00:00.000Z')
  await undoGroup(moved.groupId, context(pool, '2032-04-20T08:47Z'))
  const due = await readReminders(context(pool, '2032-04-20T09:00Z'))
  expect(due.items).toMatchObject([
    { id: refs.soon, reminderVersion: 2, dueAt: '2032-04-20T08:45:00.000Z' },
    { id: soon!.id, reminderVersion: 1, dueAt: '2032-04-20T09:00:00.000Z' },
  ])
  expect(due.nextAt).toBeNull()
}))

it('проверяет метки при копировании записей и запрещает копировать быстрые заметки', () => withTemporaryDatabase(async (pool) => {
  const database = db(pool)
  const { refs: { own, other } } = await applyPlan([
    { op: 'createSection', name: 'Подготовка', ref: 'own' },
    { op: 'createSection', name: 'Черновики', ref: 'other' },
  ], context(pool))
  const [chat] = await database.insert(chats).values({ sectionId: own, title: 'Чат подготовки' }).returning()
  const ctx = context(pool, undefined, { chatId: chat!.id, sectionId: own! })
  const { refs } = await changeEntries([
    { op: 'create', ref: 'source', title: 'Эскизы', labelSectionId: own },
    { op: 'create', ref: 'part', parentId: '$source', title: 'Поля и линии' },
    { op: 'create', ref: 'foreign', title: 'Чужой черновик', labelSectionId: other },
    { op: 'create', ref: 'note', title: 'Описание', area: 'notes', labelSectionId: own },
    { op: 'create', ref: 'quick', title: 'Временная заметка', quick: true, labelSectionId: own },
  ], context(pool))
  const copy = (id: string) => changeEntries([{ op: 'copy', id, ref: 'copy' }], { ...ctx, clientId: randomUUID() })
  await expect(copy(refs.foreign!)).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
  const note = await copy(refs.note!)
  expect((await readEntry(note.refs.copy!, ctx)).entry).toMatchObject({ area: 'notes', title: 'Описание, копия', labelSectionId: own })
  await expect(copy(refs.quick!)).rejects.toMatchObject({ code: 'VALIDATION' })

  // Повреждённая метка подзаписи не должна позволить скопировать её через доступного родителя.
  await database.update(entries).set({ labelSectionId: other }).where(eq(entries.id, refs.part!))
  await expect(copy(refs.source!)).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
  expect(await database.select({ id: entries.id }).from(entries).where(eq(entries.title, 'Эскизы, копия'))).toEqual([])

  await database.update(entries).set({ labelSectionId: own }).where(eq(entries.id, refs.part!))
  const saved = await copy(refs.source!)
  expect(await readEntry(saved.refs.copy!, ctx)).toMatchObject({
    entry: { labelSectionId: own, createdBy: 'ai' }, children: [{ title: 'Поля и линии', labelSectionId: own }],
  })
}))
