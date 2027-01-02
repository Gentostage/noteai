import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { expect, it, onTestFinished } from 'vitest'
import { db } from '../server/db'
import { applyPlan, changeWidgets, readOverview, runQuery, undoGroup } from '../server/engine'
import { column, table } from '../server/engine/names'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const timeZone = 'UTC'
const request = (now: Date) => ({ pool, timeZone, now, clientId: randomUUID(), source: 'Сверка показания' })

async function fixture(name: string, type: 'date' | 'datetime', now: Date) {
  const { refs: r } = await applyPlan([
    { op: 'createSection', name, ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Устройства', ref: 'devices' },
    { op: 'createCollection', sectionId: '$section', name: 'Сеансы', ref: 'sessions' },
    { op: 'addField', collectionId: '$devices', name: 'Ресурс', type: 'integer', unit: 'ч', ref: 'left' },
    { op: 'addField', collectionId: '$sessions', name: 'Время', type, ref: 'time' },
    { op: 'addField', collectionId: '$sessions', name: 'Наработка', type: 'integer', unit: 'ч', ref: 'used' },
    { op: 'addField', collectionId: '$sessions', name: 'Устройство', type: 'link', targetCollectionId: '$devices', ref: 'device' },
    { op: 'createRecord', collectionId: '$devices', ref: 'machine', values: { $left: 100 } },
    { op: 'trackValue', fieldId: '$left', sourceCollectionId: '$sessions', linkFieldId: '$device',
      dateFieldId: '$time', valueFieldId: '$used', operation: 'subtract', ref: 'tracked' },
    { op: 'markValue', fieldId: '$left', recordId: '$machine', value: 100, at: '2021-11-02T08:00:00Z' },
  ], request(now))
  const mark = { op: 'markValue', fieldId: r.left, recordId: r.machine, value: 65 }
  const action = (when = now.toISOString(), hours = 30) => ({
    op: 'createRecord', collectionId: r.sessions,
    values: { [r.device!]: r.machine, [r.time!]: type === 'date' ? when.slice(0, 10) : when, [r.used!]: hours },
  })
  const read = async (at = now) => (await runQuery({ collectionId: r.devices, select: [
    { key: 'left', field: { fieldId: r.left } }, { key: 'at', field: { fieldId: r.trackedAt } },
  ] }, request(at))).rows[0]!
  const actions = async () => (await runQuery({ collectionId: r.sessions }, request(now))).rows
  return { r, mark, action, read, actions }
}

const doubleCount = { code: 'VALIDATION', message: expect.stringMatching(/сначала действие.*потом отметк.*без at/i) }

it('в одном плане действие перед отметкой без at сохраняется, повтор и отмена охватывают оба факта', async () => {
  const now = new Date()
  const { r, mark, action, read, actions } = await fixture('Сверка в конце', 'date', now)
  const input = request(now)
  const commands = [action(), mark]
  const { rows: [start] } = await pool.query('select to_json(clock_timestamp()) as instant')
  const result = await applyPlan(commands, input)
  const { rows } = await db(pool).execute<{ latest: boolean }>(sql`
    select ${column(r.trackedAt!)} >= greatest(${start.instant}::timestamptz, ${now.toISOString()}::timestamptz) as latest
    from ${table(r.devices!)} where id = ${r.machine}`)
  expect(rows).toEqual([{ latest: true }])
  const saved = await read()
  expect(saved.left).toBe(65)
  expect((await applyPlan(commands, input)).groupId).toBe(result.groupId)
  expect(await read()).toEqual(saved)
  expect(await actions()).toHaveLength(1)
  await undoGroup(result.groupId, request(now))
  expect((await read()).left).toBe(100)
  expect(await actions()).toHaveLength(0)
})

it('учитывает только действия после отметки в следующих планах того же хода', async () => {
  const now = new Date()
  const { mark, action, read, actions } = await fixture('Два сеанса', 'date', now)
  await applyPlan([action()], request(now))
  expect((await read()).left).toBe(70)
  const marked = await applyPlan([mark], request(now))
  expect((await read()).left).toBe(65)
  const later = await applyPlan([action()], request(now))
  expect((await read()).left).toBe(35)
  expect(await actions()).toHaveLength(2)
  await undoGroup(later.groupId, request(now))
  expect((await read()).left).toBe(65)
  await undoGroup(marked.groupId, request(now))
  expect((await read()).left).toBe(70)
})

it('при запоздалом ходе не пропускает действие за текущий день после отметки', async () => {
  const original = new Date('2023-08-03T08:30:00Z')
  const { mark, action, read, actions } = await fixture('Запоздалый ход', 'date', original)
  await expect(applyPlan([mark, action(new Date().toISOString())], request(original)))
    .rejects.toMatchObject(doubleCount)
  expect((await read()).left).toBe(100)
  expect(await actions()).toHaveLength(0)
})

it.each(['date', 'datetime'] as const)('при совпадении времени до микросекунды сохраняет порядок команд, %s', async (type) => {
  const now = new Date('2042-06-08T10:00:00.123Z')
  // В изолированной базе останавливаем часы и для DEFAULT таблицы, и для команд.
  await pool.query(`
    CREATE OR REPLACE FUNCTION data.clock_timestamp() RETURNS timestamptz LANGUAGE sql
      AS $$ SELECT '2042-06-08T10:00:00.123Z'::timestamptz $$;
    SET search_path TO data, pg_catalog`)
  onTestFinished(async () => { await pool.query('RESET search_path') })
  const { r, mark, action, read, actions } = await fixture('Точное время ' + type, type, now)
  await expect(applyPlan([action(), mark, action(undefined, 4)], request(now))).rejects.toMatchObject(doubleCount)
  expect(await actions()).toHaveLength(0)
  await expect(applyPlan([mark, action()], request(now))).rejects.toMatchObject(doubleCount)
  expect((await read()).left).toBe(100)
  await applyPlan([action(), mark], request(now))
  expect((await read()).left).toBe(65)
  await applyPlan([action()], request(now))
  expect((await read()).left).toBe(35)
  const { rows } = await db(pool).execute<{ offset_us: number }>(sql`
    select (extract(epoch from (created_at - ${now.toISOString()}::timestamptz)) * 1000000)::int as offset_us
    from ${table(r.sessions!)} order by created_at`)
  expect(rows).toEqual([{ offset_us: 0 }, { offset_us: 1 }])
})

it('для datetime берёт время команды, сохраняет будущую строку и соблюдает явный at', async () => {
  const now = new Date('2023-06-16T08:30:00Z')
  const { mark, action, read } = await fixture('Время сеанса', 'datetime', now)
  const next = new Date('2042-07-07T10:30:00Z')
  const original = action('2023-06-16T08:29:59.999999Z')
  await expect(applyPlan([original, { ...mark, at: '2023-06-16T08:29:59.999998Z' }], request(now)))
    .rejects.toMatchObject({ code: 'VALIDATION', message: expect.stringMatching(/после отметки/) })
  await applyPlan([original, action('2023-06-16T08:31:00Z'), mark, action(next.toISOString(), 8)], request(now))
  expect((await read()).left).toBe(65)
  expect((await read(new Date())).left).toBe(65)
  expect((await read(next)).left).toBe(57)
})

it('карточка после сверки показывает отметку и не продолжает её линию в прошлое', async () => {
  const now = new Date('2023-06-16T08:30:00Z')
  const { r, mark, action } = await fixture('История сверки', 'date', now)
  await changeWidgets([{
    op: 'create', sectionId: r.section, title: 'Ресурс', template: 'card',
    bindings: { value: { kind: 'record', collectionId: r.devices, recordId: r.machine, fieldId: r.left } },
  }], request(now))
  await applyPlan([action('2023-06-15'), action('2023-06-18', 3), action('2023-06-29', 5)], request(now))
  const card = async (time: Date) => (await readOverview({ ...request(time), sectionId: r.section! })).items[0]!
  const before = new Date('2023-07-04T08:30:00Z')
  expect((await card(before)).sparkline?.at(-1)?.value).toBe('62')
  await applyPlan([mark], request(now))
  for (const time of [now, before, new Date()]) {
    const view = await card(time)
    expect(view.data.value!.rows[0]!.value).toBe(65)
    expect(view.sparkline).toBeUndefined()
  }
})

it('возвращает изменение цели и при одной отметке без других записей в плане', async () => {
  const now = new Date()
  const { r, mark } = await fixture('Сверка с ориентиром', 'date', now)
  const input = { kind: 'record', collectionId: r.devices, recordId: r.machine, fieldId: r.left }
  const { refs } = await applyPlan([{
    op: 'createGoal', name: 'Порог', sectionId: r.section, ref: 'goal', direction: 'atLeast', period: 'all', target: '120',
    query: { kind: 'current', binding: { kind: 'formula', inputs: { input }, formula: { op: 'input', name: 'input' } } },
  }], request(now))
  const ctx = request(now)
  const result = await applyPlan([mark], ctx)
  expect(result.goals).toMatchObject([{ id: refs.goal, current: '65', remaining: '55' }])
  expect(await applyPlan([mark], ctx)).toEqual(result)
})
