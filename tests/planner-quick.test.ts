import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { expect, it } from 'vitest'
import { db } from '../server/db'
import { entries, journal, rules } from '../server/db/schema'
import { changeEntries, changeNote, clearExpiredEntries, findEntries, readEntry, undoGroup } from '../server/engine'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const database = db(pool)
const context = (at: string, timeZone = 'Europe/Moscow') => ({
  pool, timeZone, now: new Date(at), clientId: randomUUID(), source: 'Быстрая заметка',
})
const start = '2029-03-01T22:15:00Z'

async function create(body: string, at = start, extra: Record<string, unknown> = {}) {
  const cmd = { op: 'create', quick: true, body, ...extra }
  const created = await changeEntries([cmd], context(at))
  return { ...created, id: created.entries[0]!.id }
}

it('срок семь дней, правка отодвигает границу, архив включается ровно в срок и допускает возврат', async () => {
  const body = 'Вызвать мастера\n\nПроверить окно\r\nПерезвонить'
  const { id } = await create(body)
  const detail = await readEntry(id, context(start))
  expect(detail.entry).toMatchObject({ body, checkedLines: [], lineCount: 3, expiresAt: '2029-03-08T22:15:00.000Z' })
  const updated = context('2029-03-03T14:00:00Z')
  await changeEntries([{ op: 'update', id, checkedLines: [0, 2] }], updated)
  const active = context('2029-03-10T13:59:59.999Z')
  const expired = context('2029-03-10T14:00:00.000Z')
  const quick = (ctx: ReturnType<typeof context>, list = 'quick') => findEntries({ list, query: 'мастер' }, ctx)
  expect((await quick(active)).items).toMatchObject([{ id, checkedLines: [0, 2], lineCount: 3 }])
  expect((await quick(active, 'archive')).items).toEqual([])
  expect((await quick(expired)).items).toEqual([])
  expect((await quick(expired, 'archive')).items).toMatchObject([{ id }])
  await expect(changeEntries([{ op: 'mark', id, done: true }], expired)).rejects.toMatchObject({ code: 'VALIDATION' })
  const back = await changeEntries([{ op: 'restore', id, expectedVersion: 2 }], expired)
  expect((await quick(expired)).items).toMatchObject([{ id, expiresAt: '2029-03-17T14:00:00.000Z' }])
  await undoGroup(back.groupId, context('2029-03-11T09:00:00Z'))
  expect((await quick(expired, 'archive')).items[0]?.id).toBe(id)
})

it('полная отметка убирает список в следующую местную полночь, снятие продлевает срок', async () => {
  const { id } = await create('Полоса\nКонтур')
  const at = context('2029-03-02T20:59:50Z')
  await changeEntries([{ op: 'update', id, checkedLines: [0, 1] }], at)
  expect((await readEntry(id, at)).entry.expiresAt).toBe('2029-03-02T21:00:00.000Z')
  const archived = await findEntries({ list: 'archive', query: 'Полоса' }, context('2029-03-02T21:00:00Z'))
  expect(archived.items.map(e => e.id)).toEqual([id])
  const reopened = context('2029-03-02T20:59:55Z')
  await changeEntries([{ op: 'update', id, checkedLines: [0] }], reopened)
  expect((await readEntry(id, reopened)).entry.expiresAt).toBe('2029-03-09T20:59:55.000Z')
  for (const checkedLines of [[0, 0], [2], [-1]]) {
    await expect(changeEntries([{ op: 'update', id, checkedLines }], context(start))).rejects.toMatchObject({ code: 'VALIDATION' })
  }
})

it('учитывает смену смещения, конец периода и местный день записи с временем', async () => {
  const west = context('2028-03-22T13:00:00Z', 'Europe/Berlin')
  const { entries: [row] } = await changeEntries([{ op: 'create', title: 'Пробный звонок', quick: true }], west)
  expect((await readEntry(row!.id, west)).entry.expiresAt).toBe('2028-03-29T12:00:00.000Z')
  const period = await create('На несколько дней', start, { startDate: '2029-04-04', endDate: '2029-04-08' })
  expect((await readEntry(period.id, context(start))).entry.expiresAt).toBe('2029-04-08T21:00:00.000Z')
  const timed = await create('К началу дня', start, { startAt: '2029-04-08T22:00Z' })
  expect((await readEntry(timed.id, context(start))).entry.expiresAt).toBe('2029-04-09T21:00:00.000Z')
})

it('перенос внутрь и «Оставить» снимают срок, содержимое и отметки сохраняются', async () => {
  const { id } = await create('Первый цвет\nВторой цвет', start, { checkedLines: [1] })
  const keep = await changeEntries([{ op: 'keep', id }], context(start))
  expect((await readEntry(id, context(start))).entry).toMatchObject({ expiresAt: null, checkedLines: [1] })
  await undoGroup(keep.groupId, context(start))
  expect((await readEntry(id, context(start))).entry.expiresAt).toBeTruthy()
  const plan = await changeEntries([
    { op: 'create', ref: 'a', title: 'Палитра' },
    { op: 'move', id, parentId: '$a' },
  ], context(start))
  expect((await readEntry(id, context(start))).entry).toMatchObject({ parentId: plan.refs.a, expiresAt: null, checkedLines: [1] })
})

it('отмена переноса списка и ручного архива возвращает текст, привязку ссылки, галочки и исходный срок', async () => {
  const ctx = () => context(start)
  const body = 'Варианты\r\nСм. [[Черновик]]'
  const target = await changeEntries([{ op: 'create', area: 'notes', title: 'Черновик' }], ctx())
  const { id } = await create(body, start, { checkedLines: [1] })
  const original = (await readEntry(id, ctx())).entry
  for (const command of [{ op: 'keep', area: 'notes' }, { op: 'keep', area: 'planner' }, { op: 'archiveQuick' }]) {
    const { entry } = await readEntry(id, ctx())
    const change = await changeEntries([{ ...command, id, expectedVersion: entry.version }], ctx())
    if (command.area === 'notes') {
      const saved = await readEntry(id, ctx())
      expect(saved.entry).toMatchObject({ area: 'notes', body: '- [ ] Варианты\r\n- [x] См. [[Черновик]]', expiresAt: null })
      expect(saved.links[0]?.targetId).toBe(target.entries[0]!.id)
    }
    else if (command.area) expect((await readEntry(id, ctx())).entry).toMatchObject({ done: false, expiresAt: null })
    else expect((await findEntries({ list: 'archive' }, ctx())).items.map(row => row.id)).toContain(id)
    await undoGroup(change.groupId, ctx())
    const restored = await readEntry(id, ctx())
    expect(restored.entry).toMatchObject({ area: 'planner', body, checkedLines: [1], expiresAt: original.expiresAt, done: null })
    expect(restored.links[0]?.targetId).toBe(target.entries[0]!.id)
  }
})

it('ручное удаление из быстрых начинает срок архива один раз, с защитой постоянных записей', async () => {
  const { id } = await create('Краткая пометка', start, { title: 'Временная' })
  const archived = context('2029-03-02T08:30:00Z')
  const group = await changeEntries([{ op: 'archiveQuick', id, expectedVersion: 1 }], archived)
  expect(await changeEntries([{ op: 'archiveQuick', id, expectedVersion: 1 }], archived)).toEqual(group)
  expect((await findEntries({ list: 'archive' }, archived)).items).toContainEqual(
    expect.objectContaining({ id, version: 2, expiresAt: archived.now.toISOString() }))
  const regular = await changeEntries([{ op: 'create', title: 'Постоянная' }], context(start))
  await expect(changeEntries([{ op: 'archiveQuick', id: regular.entries[0]!.id }], context(start)))
    .rejects.toMatchObject({ code: 'VALIDATION' })
  const prior = context('2029-04-01T08:29:59.999Z')
  expect((await findEntries({ list: 'archive' }, prior)).items.some(row => row.id === id)).toBe(true)
  const expiry = context('2029-04-01T08:30:00Z')
  expect((await findEntries({ list: 'archive' }, expiry)).items.some(row => row.id === id)).toBe(false)
  await expect(changeEntries([{ op: 'restore', id }], expiry)).rejects.toMatchObject({ code: 'CONFLICT' })
})

it('очистка через 30 дней стирает только просроченную быструю запись и все её снимки, повтор ничего не стирает', async () => {
  const at = '2027-01-03T20:10:00Z'
  const { id, groupId } = await create('Изначальный текст', at, { title: 'Особая фраза' })
  const regular = await changeEntries([
    { op: 'update', id, title: 'Вторая фраза', body: 'Вторая версия' },
    { op: 'create', ref: 'regular', body: 'Текст вне срока' },
  ], context(at))
  const sibling = await create('Ещё хранится', '2027-01-03T20:10:01Z')
  const note = await changeNote({ title: 'Стиль', text: 'Только короткие названия', sectionId: null, enabled: true }, context(at))
  const marked = context('2027-02-09T20:10:00Z')
  const prior = context('2027-02-09T20:09:59.999Z')
  const readSnapshots = () => database.select().from(journal).where(sql`${journal.after}->>'id' = ${id}`)
  const preserved = () => database.select().from(journal).where(sql`${journal.after}->>'id' in (${regular.refs.regular},${sibling.id},${note.id})`)
  const others = await preserved()
  expect(others).toHaveLength(3)
  expect(await clearExpiredEntries(prior)).toBe(0)
  expect(JSON.stringify(await readSnapshots())).toContain('Изначальный текст')
  expect((await readEntry(id, prior)).entry.title).toBe('Вторая фраза')
  await expect(changeEntries([{ op: 'restore', id }], marked)).rejects.toMatchObject({ code: 'CONFLICT' })
  expect(await clearExpiredEntries(marked)).toBe(1)
  expect(await clearExpiredEntries(marked)).toBe(0)
  expect(await preserved()).toEqual(others)
  expect(await database.select().from(entries).where(eq(entries.id, id)))
    .toMatchObject([{ title: '', body: '', archived: true, clearedAt: expect.any(String) }])
  const snapshots = await readSnapshots()
  expect(snapshots).toHaveLength(2)
  expect(JSON.stringify(snapshots)).not.toMatch(/Изначальный|фраза|Вторая версия/)
  await expect(undoGroup(groupId, context(at))).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringContaining('Срок хранения') })
  await expect(undoGroup(regular.groupId, context(at))).rejects.toMatchObject({ code: 'CONFLICT' })
  expect((await readEntry(regular.refs.regular!, marked)).entry.body).toBe('Текст вне срока')
  expect(await database.select().from(rules).where(eq(rules.id, note.id))).toMatchObject([{ archived: false }])
})
