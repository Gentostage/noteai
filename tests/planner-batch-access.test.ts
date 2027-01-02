import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import type { Pool } from 'pg'
import { expect, it, vi } from 'vitest'
import type { EntryBatch } from '../shared/planner-tasks'
import { db } from '../server/db'
import { changeGroups, chats, entries, journal } from '../server/db/schema'
import { applyPlan, changeEntries, EngineError, plannerTasks, undoGroup } from '../server/engine'
import { withTemporaryDatabase } from './temp-db'

const now = new Date('2032-05-04T22:00:00Z')
const yesterday = '2032-05-04'
const today = '2032-05-05'
const tomorrow = '2032-05-06'
const context = (pool: Pool) => ({ pool, now, timeZone: 'Europe/Moscow', source: 'Тест выбора дел', clientId: randomUUID() })
const rows = (pool: Pool) => db(pool).select().from(entries).orderBy(entries.position)
const groups = (pool: Pool) => db(pool).select().from(changeGroups).orderBy(changeGroups.position)
const byId = async (pool: Pool) => new Map((await rows(pool)).map(row => [row.id, row]))
const groupIds = async (pool: Pool, groupId: string) => (await db(pool).select().from(journal).where(eq(journal.groupId, groupId)))
  .map(row => row.after.id).sort()
const target = (row: { id: string, version: number }) => ({ id: row.id, expectedVersion: row.version })

it('проверяет версии выбранных дел и выполняет перенос, отметку и удаление веток отдельными группами', () =>
  withTemporaryDatabase(async (pool) => {
    const { refs } = await changeEntries([
      { op: 'create', ref: 'branch', title: 'Пробный урок', done: false, startDate: '2032-05-03', endDate: yesterday },
      { op: 'create', ref: 'child', title: 'Распечатать задания', parentId: '$branch', done: false, startDate: yesterday },
      { op: 'create', ref: 'leaf', title: 'Сверить поля', parentId: '$child', done: false },
      { op: 'create', ref: 'other', title: 'Проверить проектор', done: false },
      { op: 'create', ref: 'untouched', title: 'Проветрить зал', done: false },
    ], context(pool))
    const [branch, child, leaf, other, untouched] = [refs.branch!, refs.child!, refs.leaf!, refs.other!, refs.untouched!]
    const page = await plannerTasks({}, context(pool))
    const branchRow = page.groups.overdue!.items.find(row => row.id === branch)!
    const otherRow = page.groups.undated!.items.find(row => row.id === other)!
    const move = {
      op: 'batch', action: 'move', date: tomorrow, entries: [target(branchRow), target(otherRow)],
    } satisfies EntryBatch
    await changeEntries([{ op: 'update', id: other, body: 'Проверить яркость', expectedVersion: otherRow.version }], context(pool))
    const before = await rows(pool)
    const beforeGroups = await groups(pool)
    await expect(changeEntries([move], context(pool))).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(await rows(pool)).toEqual(before)
    expect(await groups(pool)).toEqual(beforeGroups)

    const request = { ...context(pool), onCommit: vi.fn() }
    const current = await byId(pool)
    const moveCurrent = { ...move, entries: [target(branchRow), target(current.get(other)!)] }
    const moved = await changeEntries([moveCurrent], request)
    expect(await changeEntries([moveCurrent], request)).toEqual(moved)
    expect(request.onCommit).toHaveBeenCalledTimes(1)
    expect(await groupIds(pool, moved.groupId)).toEqual([branch, child, other].sort())
    const afterMove = await byId(pool)
    expect(afterMove.get(branch)).toMatchObject({ startDate: tomorrow, endDate: '2032-05-07', version: 2 })
    expect(afterMove.get(child)).toMatchObject({ startDate: '2032-05-07', version: 2 })
    expect(afterMove.get(other)).toMatchObject({ startDate: tomorrow, body: 'Проверить яркость', version: 3 })
    expect(afterMove.get(leaf)).toEqual(current.get(leaf))
    expect(afterMove.get(untouched)).toEqual(current.get(untouched))

    const complete = { op: 'batch', action: 'complete', entries: [target(afterMove.get(branch)!), target(afterMove.get(other)!)] } satisfies EntryBatch
    const completed = await changeEntries([complete], context(pool))
    expect(await groupIds(pool, completed.groupId)).toEqual([branch, other].sort())
    const afterComplete = await byId(pool)
    for (const id of [branch, other]) {
      expect(afterComplete.get(id)?.done).toBe(true)
      expect(new Date(afterComplete.get(id)!.doneAt!).toISOString()).toBe(now.toISOString())
    }
    for (const id of [child, leaf, untouched]) expect(afterComplete.get(id)).toEqual(afterMove.get(id))

    const remove = {
      op: 'batch', action: 'delete', entries: [child, other, branch].map(id => target(afterComplete.get(id)!)),
    } satisfies EntryBatch
    const deleted = await changeEntries([remove], context(pool))
    const archived = [branch, child, leaf, other].sort()
    expect(await groupIds(pool, deleted.groupId)).toEqual(archived)
    const afterDelete = await byId(pool)
    for (const id of archived) expect(afterDelete.get(id)).toMatchObject({ archived: true, version: afterComplete.get(id)!.version + 1 })
    expect(afterDelete.get(untouched)).toEqual(afterComplete.get(untouched))
    await undoGroup(deleted.groupId, context(pool))
    const restored = await byId(pool)
    for (const id of archived) {
      const { version, ...beforeDelete } = afterComplete.get(id)!
      expect(restored.get(id)).toEqual({ ...beforeDelete, version: version + 2, updatedAt: expect.any(String) })
    }
  }))

it('изолирует поиск и тег по метке чата и повторно проверяет права при выдаче квитанции', () =>
  withTemporaryDatabase(async (pool) => {
    const { refs: labels } = await applyPlan([
      { op: 'createSection', name: 'Плакаты', ref: 'own' },
      { op: 'createSection', name: 'Буклеты', ref: 'other' },
    ], context(pool))
    const [chat] = await db(pool).insert(chats).values({ sectionId: labels.own, title: 'Подготовка печати' }).returning()
    const scoped = () => ({ ...context(pool), scope: { chatId: chat!.id, sectionId: labels.own! } })
    const { refs } = await changeEntries([
      { op: 'create', ref: 'own', title: 'Афиша для входа', labelSectionId: labels.own, addTags: ['Печать'], done: false, startDate: yesterday },
      { op: 'create', ref: 'other', title: 'Афиша для фойе', labelSectionId: labels.other, addTags: ['Печать'], done: false, startDate: yesterday },
      { op: 'create', ref: 'hidden', title: 'Чужой проект', labelSectionId: labels.other, done: false },
      { op: 'create', ref: 'child', title: 'Чужая задача', parentId: '$hidden', startDate: yesterday, done: false },
      { op: 'create', ref: 'byTag', title: 'Номерки для гардероба', labelSectionId: labels.own, addTags: ['Печать'], done: false, startDate: yesterday },
      { op: 'create', ref: 'byTitle', title: 'Афиша для сайта', labelSectionId: labels.own, done: false, startDate: yesterday },
    ], context(pool))

    const filter = { query: 'Афиша', tag: 'Печать' }
    const all = await plannerTasks(filter, context(pool))
    expect(all.overdueCount).toBe(2)
    const page = await plannerTasks(filter, scoped())
    expect(page.overdueCount).toBe(1)
    expect(page.groups.overdue!.items.map(row => row.id)).toEqual([refs.own])
    const before = await rows(pool)
    const beforeGroups = await groups(pool)
    await expect(changeEntries([{ op: 'batch', action: 'move', overdue: all.overdue }], scoped()))
      .rejects.toMatchObject({ code: 'CONFLICT' })
    for (const action of ['move', 'complete', 'delete'] as const) {
      await expect(changeEntries([{
        op: 'batch', action, entries: [refs.own!, refs.other!].map(id => ({ id, expectedVersion: 1 })),
        ...(action === 'move' && { date: today }),
      }], scoped())).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
    }
    const attempt = (id: string) => changeEntries([{
      op: 'batch', action: 'move', date: today, entries: [{ id, expectedVersion: 1 }],
    }], scoped()).catch((error: EngineError) => ({ code: error.code, details: error.details, message: error.message }))
    const missing = await attempt(randomUUID())
    expect(missing).toMatchObject({ code: 'SCOPE_VIOLATION' })
    expect(await attempt(refs.hidden!)).toEqual(missing)
    expect(await attempt(refs.child!)).toEqual(missing)
    const cmd = { op: 'batch', action: 'move', overdue: page.overdue } satisfies EntryBatch
    const omitted = async (id: string) => {
      try { await changeEntries([{ ...cmd, except: [id] }], scoped()) }
      catch (error) {
        if (!(error instanceof EngineError)) throw error
        return { code: error.code, message: error.message, details: error.details }
      }
      throw new Error('Перенос принял исключение вне выбранного набора')
    }
    const unknown = await omitted(randomUUID())
    expect(unknown.code).toBe('VALIDATION')
    expect(await omitted(refs.other!)).toEqual(unknown)
    expect(JSON.stringify(unknown)).not.toContain('Афиша для фойе')
    expect(JSON.stringify(unknown)).not.toContain(refs.other!)
    expect(await rows(pool)).toEqual(before)
    expect(await groups(pool)).toEqual(beforeGroups)

    const request = { ...scoped(), onCommit: vi.fn() }
    const saved = await changeEntries([cmd], request)
    expect(await changeEntries([cmd], request)).toEqual(saved)
    expect(request.onCommit).toHaveBeenCalledTimes(1)
    expect(await groupIds(pool, saved.groupId)).toEqual([refs.own])
    const after = await byId(pool)
    expect(after.get(refs.own!)).toMatchObject({ startDate: today, version: 2 })
    for (const row of before.filter(row => row.id !== refs.own)) expect(after.get(row.id)).toEqual(row)

    await changeEntries([{ op: 'update', id: refs.own, expectedVersion: 2, labelSectionId: labels.other }], context(pool))
    await expect(changeEntries([cmd], request)).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
    await expect(undoGroup(saved.groupId, scoped())).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
    expect(request.onCommit).toHaveBeenCalledTimes(1)
  }))

it('отклоняет некорректный выбор и пакет в составе другого плана', () => withTemporaryDatabase(async (pool) => {
  const { entries: [entry] } = await changeEntries([{ op: 'create', title: 'Нарисовать рамку', done: false }], context(pool))
  const before = await rows(pool)
  const beforeGroups = await groups(pool)
  const valid = { op: 'batch', action: 'complete', entries: [target(entry!)] } satisfies EntryBatch
  for (const commands of [
    [{ ...valid, entries: [] }],
    [{ ...valid, entries: [{ id: entry!.id }] }],
    [{ ...valid, entries: [target(entry!), target(entry!)] }],
    [{ ...valid, date: tomorrow }],
    [{ ...valid, action: 'move' }],
    [valid, { op: 'create', title: 'Вторая команда' }],
  ]) await expect(changeEntries(commands, context(pool))).rejects.toMatchObject({ code: 'VALIDATION' })
  expect(await rows(pool)).toEqual(before)
  expect(await groups(pool)).toEqual(beforeGroups)
}))
