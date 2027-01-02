import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { Client, type Pool } from 'pg'
import { expect, it, vi } from 'vitest'
import type { EntryBatch } from '../shared/planner-tasks'
import { db } from '../server/db'
import { changeGroups, entries, journal } from '../server/db/schema'
import { changeEntries, plannerTasks, undoGroup } from '../server/engine'
import { withTemporaryDatabase } from './temp-db'

const today = '2032-05-05'
const yesterday = '2032-05-04'
const now = new Date('2032-05-04T22:00:00Z')
const context = (pool: Pool) => ({ pool, now, timeZone: 'Europe/Moscow', source: 'Тест переноса дел', clientId: randomUUID() })
const rows = (pool: Pool) => db(pool).select().from(entries).orderBy(entries.position)
const groups = (pool: Pool) => db(pool).select().from(changeGroups).orderBy(changeGroups.position)
const byId = async (pool: Pool) => new Map((await rows(pool)).map(row => [row.id, row]))
const groupRows = (pool: Pool, groupId: string) => db(pool).select().from(journal).where(eq(journal.groupId, groupId))

it('переносит все страницы просроченного, сохраняет период ветки и возвращает напоминания одной отменой', () =>
  withTemporaryDatabase(async (pool) => {
    const { refs } = await changeEntries([
      { op: 'create', ref: 'branch', title: 'Монтаж выставки', done: false, startDate: '2032-05-02', endDate: '2032-05-03', reminder: 'eve' },
      { op: 'create', ref: 'child', title: 'Проверить крепления', parentId: '$branch', done: false, startDate: '2032-05-03' },
      { op: 'create', ref: 'undated', title: 'Привезти стремянку', parentId: '$branch', done: false },
      { op: 'create', ref: 'early', title: 'Забрать ключи', done: false, startAt: yesterday + 'T00:30', durationMinutes: 45, reminder: 'start' },
      { op: 'create', ref: 'earlyChild', title: 'Выдача ключей', parentId: '$early', startAt: yesterday + 'T00:45' },
      { op: 'create', ref: 'late', title: 'Принять груз', done: false, startAt: yesterday + 'T11:00', durationMinutes: 90, reminder: '30m' },
      { op: 'create', ref: 'current', title: 'Открыть ворота', done: false, startAt: today + 'T00:15' },
      { op: 'create', ref: 'event', title: 'Запись о доставке', startDate: yesterday },
      { op: 'create', ref: 'done', title: 'Подтвердить заявку', done: true, startDate: yesterday },
    ], { ...context(pool), now: new Date('2032-05-01T10:00:00Z') })
    const before = await rows(pool)
    const selected = [refs.branch!, refs.child!, refs.early!, refs.late!].sort()
    const moved = [...selected, refs.earlyChild!].sort()
    const first = await plannerTasks({ groups: { overdue: { limit: 2 } } }, context(pool))
    expect(first).toMatchObject({ today, overdueCount: 4 })
    const firstPage = first.groups.overdue!
    expect(firstPage.items).toHaveLength(2)
    expect(firstPage.next).toBeTypeOf('string')
    const second = await plannerTasks({ groups: { overdue: { limit: 2, after: firstPage.next } } }, context(pool))
    expect(second.overdue).toEqual(first.overdue)
    expect(second.groups.overdue!.next).toBeUndefined()
    expect([...firstPage.items, ...second.groups.overdue!.items].map(row => row.id).sort()).toEqual(selected)

    const cmd = { op: 'batch', action: 'move', overdue: first.overdue } satisfies EntryBatch
    const request = { ...context(pool), onCommit: vi.fn() }
    const saved = await changeEntries([cmd], request)
    expect(await changeEntries([cmd], request)).toEqual(saved)
    expect(request.onCommit).toHaveBeenCalledTimes(1)
    expect((await groupRows(pool, saved.groupId)).map(row => row.after.id).sort()).toEqual(moved)
    expect((await plannerTasks({}, context(pool))).overdueCount).toBe(0)
    const after = await byId(pool)
    const reminder = { reminderVersion: 2, reminderSetAt: expect.any(String), version: 2 }
    expect(after.get(refs.branch!)).toMatchObject({ ...reminder, startDate: today, endDate: '2032-05-06', reminder: 'eve' })
    expect(after.get(refs.child!)).toMatchObject({ startDate: '2032-05-06', endDate: null, version: 2 })
    expect(after.get(refs.early!)).toMatchObject({ ...reminder, startDate: today, endDate: null, startAt: null, endAt: null, reminder: null })
    expect(after.get(refs.earlyChild!)).toMatchObject({ startDate: null, version: 2 })
    expect(new Date(after.get(refs.earlyChild!)!.startAt!).toISOString()).toBe('2032-05-04T21:45:00.000Z')
    expect(after.get(refs.late!)).toMatchObject({ ...reminder, startDate: null, startAt: expect.any(String), endAt: expect.any(String), reminder: '30m' })
    expect(new Date(after.get(refs.late!)!.startAt!).toISOString()).toBe('2032-05-05T08:00:00.000Z')
    expect(new Date(after.get(refs.late!)!.endAt!).toISOString()).toBe('2032-05-05T09:30:00.000Z')
    for (const id of moved) expect(new Date(after.get(id)!.reminderSetAt!).toISOString()).toBe(now.toISOString())
    for (const row of before.filter(row => !moved.includes(row.id))) expect(after.get(row.id)).toEqual(row)

    const undoTime = new Date('2032-05-04T22:01:00Z')
    const undone = await undoGroup(saved.groupId, { ...context(pool), now: undoTime })
    expect((await groupRows(pool, undone.groupId)).map(row => row.after.id).sort()).toEqual(moved)
    const restored = await byId(pool)
    for (const row of before) {
      expect(restored.get(row.id)).toEqual(moved.includes(row.id)
        ? { ...row, version: 3, updatedAt: expect.any(String) }
        : row)
    }
    expect((await plannerTasks({}, context(pool))).overdueCount).toBe(4)
  }))

it('отклоняет старый снимок при изменении записи за пределами страницы и наступлении нового местного дня', () =>
  withTemporaryDatabase(async (pool) => {
    const { refs } = await changeEntries([
      { op: 'create', title: 'Проверить кабель', ref: 'cable', done: false, startDate: yesterday },
      { op: 'create', title: 'Проверить лампы', ref: 'lights', done: false, startDate: yesterday },
    ], context(pool))
    const read = () => plannerTasks({ groups: { overdue: { limit: 1 } } }, context(pool))
    const first = await read()
    const shown = first.groups.overdue!.items[0]!.id
    const offPage = Object.values(refs).find(id => id !== shown)!
    await changeEntries([{ op: 'mark', id: offPage, expectedVersion: 1, done: true }], context(pool))
    const current = await read()
    expect(current.groups.overdue!.items.map(row => row.id)).toEqual([shown])
    expect(current.overdue.revision).not.toBe(first.overdue.revision)
    const before = await rows(pool)
    const beforeGroups = await groups(pool)
    await expect(changeEntries([{ op: 'batch', action: 'move', overdue: first.overdue }], context(pool)))
      .rejects.toMatchObject({ code: 'CONFLICT' })
    const tomorrow = { ...context(pool), now: new Date('2032-05-05T21:00:00Z') }
    expect((await plannerTasks({}, tomorrow)).today).toBe('2032-05-06')
    await expect(changeEntries([{ op: 'batch', action: 'move', overdue: current.overdue }], tomorrow))
      .rejects.toMatchObject({ code: 'CONFLICT' })
    expect(await rows(pool)).toEqual(before)
    expect(await groups(pool)).toEqual(beforeGroups)
  }))

it('обнаруживает датированного предка за родителем без даты и переносит свободные дела отдельным запросом', () =>
  withTemporaryDatabase(async (pool) => {
    const { refs } = await changeEntries([
      { op: 'create', ref: 'ancestor', title: 'Ремонт витрины', startDate: '2032-05-03', endDate: yesterday },
      { op: 'create', ref: 'parent', title: 'Список работ', parentId: '$ancestor' },
      { op: 'create', ref: 'blocked', title: 'Снять стекло', parentId: '$parent', done: false, startDate: yesterday },
      { op: 'create', ref: 'free', title: 'Заказать полки', done: false, startDate: yesterday },
    ], context(pool))
    const before = await rows(pool)
    const beforeGroups = await groups(pool)
    const request = { ...context(pool), onCommit: vi.fn() }
    const blocked = [{ id: refs.blocked, title: 'Снять стекло', reason: expect.stringMatching(/\S/) }]
    const onlyBlocked = await plannerTasks({ query: 'Снять стекло' }, context(pool))
    expect(onlyBlocked.overdueCount).toBe(1)
    await expect(changeEntries([{ op: 'batch', action: 'move', overdue: onlyBlocked.overdue }], request))
      .rejects.toMatchObject({ code: 'VALIDATION', details: { blocked, canMoveOthers: false } })

    const { overdue, overdueCount } = await plannerTasks({}, context(pool))
    expect(overdueCount).toBe(2)
    const cmd = { op: 'batch', action: 'move', overdue } satisfies EntryBatch
    await expect(changeEntries([cmd], request))
      .rejects.toMatchObject({ code: 'VALIDATION', details: { blocked, canMoveOthers: true } })
    await expect(changeEntries([{ ...cmd, except: [refs.free!] }], context(pool)))
      .rejects.toMatchObject({ code: 'CONFLICT' })
    expect(await rows(pool)).toEqual(before)
    expect(await groups(pool)).toEqual(beforeGroups)
    expect(request.onCommit).not.toHaveBeenCalled()

    const saved = await changeEntries([{ ...cmd, except: [refs.blocked!] }], context(pool))
    expect((await groupRows(pool, saved.groupId)).map(row => row.after.id)).toEqual([refs.free])
    const after = await byId(pool)
    expect(after.get(refs.free!)).toMatchObject({ startDate: today, version: 2 })
    for (const row of before.filter(row => row.id !== refs.free)) expect(after.get(row.id)).toEqual(row)
  }))

const moveToToday = (...ids: string[]): EntryBatch => ({
  op: 'batch', action: 'move', date: today, entries: ids.map(id => ({ id, expectedVersion: 1 })),
})

it('назначает день выбранным записям без даты и сдвигает выбранную датированную ветку один раз', () =>
  withTemporaryDatabase(async (pool) => {
    const { refs } = await changeEntries([
      { op: 'create', ref: 'a', title: 'Выставка', done: false },
      { op: 'create', ref: 'b', title: 'Оформление', parentId: '$a', done: false },
      { op: 'create', ref: 'c', title: 'Развесить полотна', parentId: '$b', done: false, startDate: yesterday },
      { op: 'create', ref: 'd', title: 'Осмотреть рамы', parentId: '$c', done: false, startAt: yesterday + 'T09:30' },
    ], context(pool))
    const before = await rows(pool)
    const cmd = moveToToday(refs.d!, refs.c!, refs.b!, refs.a!)
    const request = context(pool)
    const result = await changeEntries([cmd], request)
    expect(await changeEntries([cmd], request)).toEqual(result)
    expect(await groupRows(pool, result.groupId)).toHaveLength(4)
    const moved = await byId(pool)
    for (const id of [refs.a!, refs.b!, refs.c!]) expect(moved.get(id)).toMatchObject({ startDate: today, version: 2 })
    expect(new Date(moved.get(refs.d!)!.startAt!).toISOString()).toBe(today + 'T06:30:00.000Z')
    await undoGroup(result.groupId, context(pool))
    const restored = await byId(pool)
    for (const row of before) expect(restored.get(row.id)).toEqual({ ...row, version: 3, updatedAt: expect.any(String) })
    const removed = await changeEntries([{
      op: 'batch', action: 'delete', entries: [{ id: refs.a!, expectedVersion: 3 }],
    }], context(pool))
    expect(await groupRows(pool, removed.groupId)).toHaveLength(4)
    expect((await rows(pool)).every(row => row.archived)).toBe(true)
  }))

it('называет неподвижную подзапись и оставляет родителя без даты при переносе остальных', () =>
  withTemporaryDatabase(async (pool) => {
    const { refs } = await changeEntries([
      { op: 'create', ref: 'parent', title: 'Ремонт', done: false },
      { op: 'create', ref: 'mid', title: 'Покупки', parentId: '$parent', done: false },
      { op: 'create', ref: 'paint', title: 'Краска', parentId: '$mid', done: false, startDate: yesterday },
      { op: 'create', ref: 'other', title: 'Рамка', parentId: '$parent', done: false, startDate: yesterday },
    ], context(pool))
    const before = await rows(pool)
    const beforeGroups = await groups(pool)
    const blocked = [{ id: refs.parent, title: 'Ремонт', reason: expect.stringContaining('Краска') }]
    await expect(changeEntries([moveToToday(refs.mid!)], context(pool))).rejects.toMatchObject({
      code: 'VALIDATION', details: { blocked: [{ id: refs.mid, reason: expect.stringContaining('Краска') }], canMoveOthers: false },
    })
    const move = moveToToday(refs.parent!, refs.other!)
    await expect(changeEntries([move], context(pool))).rejects.toMatchObject({
      code: 'VALIDATION', details: { blocked, canMoveOthers: true },
    })
    expect(await rows(pool)).toEqual(before)
    expect(await groups(pool)).toEqual(beforeGroups)
    const moved = await changeEntries([{ ...move, except: [refs.parent!] }], context(pool))
    expect((await groupRows(pool, moved.groupId)).map(row => row.after.id)).toEqual([refs.other])
    const after = await byId(pool)
    expect(after.get(refs.other!)).toMatchObject({ startDate: today, version: 2 })
    for (const row of before.filter(row => row.id !== refs.other)) expect(after.get(row.id)).toEqual(row)
  }))

it('сверяет выбранную подзапись с датированным предком, когда родителя без даты перенести нельзя', () =>
  withTemporaryDatabase(async (pool) => {
    const { refs } = await changeEntries([
      { op: 'create', ref: 'bound', title: 'Смена', startDate: yesterday },
      { op: 'create', ref: 'parent', title: 'Доставка', parentId: '$bound', done: false },
      { op: 'create', ref: 'child', title: 'Привезти посылку', parentId: '$parent', done: false, startDate: yesterday },
    ], context(pool))
    const cmd = moveToToday(refs.parent!, refs.child!)
    await expect(changeEntries([cmd], context(pool))).rejects.toMatchObject({
      code: 'VALIDATION',
      details: {
        blocked: expect.arrayContaining([refs.parent, refs.child].map(id => expect.objectContaining({ id, reason: expect.stringContaining('Смена') }))),
        canMoveOthers: false,
      },
    })
    expect((await rows(pool)).every(row => row.version === 1)).toBe(true)
  }))

async function measure<T>(operation: () => Promise<T>) {
  const driver = vi.spyOn(Client.prototype, 'query')
  const start = performance.now()
  try {
    const result = await operation()
    return { result, statements: driver.mock.calls.length, elapsed: performance.now() - start }
  }
  finally { driver.mockRestore() }
}

it('читает и переносит 500 дел пакетными запросами', () => withTemporaryDatabase(async (pool) => {
  await db(pool).insert(entries).values([
    ...Array.from({ length: 2 }, (_, index) => ({ title: `Эскиз ${index}`, startDate: yesterday, done: false })),
    ...Array.from({ length: 500 }, (_, index) => ({ title: `Подрамник ${index}`, startDate: yesterday, done: false })),
  ])
  const sample = async (query: string, count: number) => {
    const page = await measure(() => plannerTasks({ query, groups: { overdue: { limit: 1 } } }, context(pool)))
    expect(page.result.overdueCount).toBe(count)
    expect(page.result.groups.overdue!.items).toHaveLength(1)
    const moved = await measure(() => changeEntries([{ op: 'batch', action: 'move', overdue: page.result.overdue }], context(pool)))
    expect(moved.result.entries).toHaveLength(count)
    expect(await groupRows(pool, moved.result.groupId)).toHaveLength(count)
    const current = await plannerTasks({ query, groups: { today: { limit: count } } }, context(pool))
    expect(current.overdueCount).toBe(0)
    expect(current.groups.today!.items).toHaveLength(count)
    console.info(`${count} дел, чтение ${page.elapsed.toFixed(1)} мс (${page.statements} SQL), перенос ${moved.elapsed.toFixed(1)} мс (${moved.statements} SQL)`)
    return { read: page.statements, move: moved.statements }
  }
  const small = await sample('Эскиз', 2)
  const large = await sample('Подрамник', 500)
  expect(small.read).toBeGreaterThan(0)
  expect(small.move).toBeGreaterThan(0)
  expect(large.read).toBeLessThanOrEqual(small.read + 3)
  expect(large.move).toBeLessThanOrEqual(small.move + 3)
}))
