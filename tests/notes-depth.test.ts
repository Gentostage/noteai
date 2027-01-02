import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { expect, it, vi } from 'vitest'
import { db } from '../server/db'
import { chats } from '../server/db/schema'
import { changeEntries, describeCatalog, readEntry, readNotebookPage, undoGroup } from '../server/engine'
import { asAgent, type AgentScope } from '../server/engine/agent-access'
import { entryCommandsSchema } from '../shared/planner'
import { withTemporaryDatabase } from './temp-db'

const context = (pool: Pool, day = 1) => ({
  pool, clientId: randomUUID(), source: 'Тест заметок', now: new Date(Date.UTC(2031, 0, day)),
})

it('признак шаблона доступен только на экране, не сдвигает дату текста и возвращается при отмене', () => withTemporaryDatabase(async (pool) => {
  const { refs } = await changeEntries([
    { op: 'create', area: 'notes', title: 'Лист', ref: 'note' },
    { op: 'create', area: 'notes', folder: true, title: 'Папка', ref: 'folder' },
    { op: 'create', title: 'Проверить лист', ref: 'task' },
  ], context(pool))
  const id = refs.note!
  const command = [{ op: 'setTemplate', id, expectedVersion: 1, template: true }]
  const onCommit = vi.fn()
  const request = { ...context(pool, 2), onCommit }
  const created = await changeEntries(command, request)
  expect(await changeEntries(command, request)).toEqual(created)
  expect(onCommit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ entryIds: [id] }))
  expect((await readEntry(id, { pool })).entry).toMatchObject({ template: true, version: 2 })
  expect((await readNotebookPage(30, { pool })).recent[0]?.editedAt).toMatch(/^2031-01-01/)
  await expect(changeEntries(command, context(pool))).rejects.toMatchObject({ code: 'CONFLICT' })
  for (const other of [refs.folder, refs.task]) {
    await expect(changeEntries([{ ...command[0], id: other }], context(pool))).rejects.toMatchObject({ code: 'NOT_FOUND' })
  }
  expect(entryCommandsSchema.safeParse(command).success).toBe(false)
  const { notes } = await describeCatalog({ pool })
  const [chat] = await db(pool).insert(chats).values({ sectionId: notes!.id, title: 'Заметки' }).returning()
  const agent: AgentScope = { kind: 'agent', key: { id: randomUUID(), name: 'Ключ', access: 'write' }, sectionId: null }
  for (const scope of [agent, { chatId: chat!.id, sectionId: notes!.id }]) {
    await expect(changeEntries(command, { ...request, scope })).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
  }
  await undoGroup(created.groupId, context(pool, 3))
  const template = async () => (await readEntry(id, { pool })).entry.template
  expect(await template()).toBeUndefined()
  await changeEntries([{ ...command[0], expectedVersion: 3 }], context(pool))
  const transfer = await changeEntries([{ op: 'move', id, parentId: null, area: 'planner', expectedVersion: 4 }], context(pool))
  expect(await template()).toBeUndefined()
  await undoGroup(transfer.groupId, context(pool))
  expect(await template()).toBe(true)
  const deleted = await changeEntries([{ op: 'delete', id, expectedVersion: 6 }], context(pool))
  await undoGroup(deleted.groupId, context(pool))
  expect(await template()).toBe(true)
}))

it('одинаковое написание с # и подписью сохраняет разные цели при правке, переименовании и возврате версии', () => withTemporaryDatabase(async (pool) => {
  const body = '[[Лист#Шаг|А]]\r\n[[Лист#Шаг|Б]]'
  const second = body.indexOf('\n')
  const { refs } = await changeEntries([
    { op: 'create', area: 'notes', title: 'Лист#Шаг', ref: 'old' },
    { op: 'create', area: 'notes', title: 'Лист', body: '## Шаг', ref: 'target' },
    { op: 'create', area: 'notes', title: 'Оглавление', body, ref: 'note',
      links: [{ at: 0, targetId: '$old' }, { at: second, targetId: '$target', headingAt: 4 }] },
  ], context(pool))
  const id = refs.note!
  const links = async () => (await readEntry(id, { pool })).links
  const initial = await links()
  expect(initial).toMatchObject([{ at: 0, targetId: refs.old }, { at: second, targetId: refs.target, headingAt: 4 }])
  expect(initial[0]).not.toHaveProperty('headingAt')
  const update = { op: 'update', id, expectedVersion: 1 }
  await expect(changeEntries([{ ...update, links: [{ at: second, targetId: refs.target, headingAt: 2 }] }], context(pool)))
    .rejects.toMatchObject({ code: 'VALIDATION' })
  await changeEntries([
    { op: 'update', id: refs.old, title: 'Целиком' },
    { op: 'update', id: refs.target, title: 'Основа' },
  ], context(pool))
  const named = await links()
  const prefix = '📝\n'
  await changeEntries([{ ...update, body: prefix + body + '\nХвост' }], context(pool))
  expect(await links()).toEqual(named.map(link => ({ ...link, at: link.at + prefix.length })))
  await changeEntries([{ ...update, expectedVersion: 2, restoreVersion: 1 }], context(pool))
  expect(await links()).toEqual(named)

  const scope: AgentScope = { kind: 'agent', key: { id: randomUUID(), name: 'Пробный ключ', access: 'write' }, sectionId: null }
  const patchAsAgent = (version: number, from: string, to: string) => asAgent({
    pool, scope, write: true, signal: new AbortController().signal,
  }, () => changeEntries([{ ...update, expectedVersion: version, replace: { from, to } }], { ...context(pool), scope }))

  await patchAsAgent(3, '[[Лист#Шаг|А]]\r\n', '')
  expect((await readEntry(id, { pool })).entry.body).toBe('[[Лист#Шаг|Б]]')
  expect(await links()).toEqual([{ ...named[1], at: 0 }])
  await patchAsAgent(4, '[[Лист#Шаг|Б]]', '[[Лист#Шаг|Новая подпись]]')
  expect(await links()).toEqual([{ ...named[1], at: 0 }])
}))
