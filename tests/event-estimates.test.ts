import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { Client, type Pool } from 'pg'
import { expect, it, vi } from 'vitest'
import { dayAt, decimal, evalTimeZone } from '../scripts/eval/dialogues'
import { eventEvalNow, eventFixtureRefs, eventScenarios } from '../scripts/eval/events'
import { db } from '../server/db'
import { changeGroups } from '../server/db/schema'
import { applyPlan, changeRecords, readRecordSelection, runQuery, undoGroup } from '../server/engine'
import { column, table } from '../server/engine/names'
import type { Command } from '../shared/commands'
import type { FieldValue } from '../shared/fields'
import { withTemporaryDatabase } from './temp-db'

const today = dayAt(eventEvalNow)
const plannedDay = dayAt(eventEvalNow, 9)
const rub = (amount: string) => ({ amount, currency: 'RUB' })
const moneyScenario = eventScenarios.find(scenario => scenario.dialogue === 'events-money')!

async function debtFixture(pool: Pool) {
  await moneyScenario.setup!(pool)
  const refs = await eventFixtureRefs(pool, 'events-money')
  const clock = { pool, timeZone: evalTimeZone, now: eventEvalNow }
  const context = (clientId: string) => ({ ...clock, clientId, source: clientId })

  function operation(ref: string, values: Record<string, FieldValue>): Command {
    return {
      op: 'createRecord', collectionId: refs.ledger!, ref,
      values: Object.fromEntries(Object.entries(values).map(([field, value]) => [refs[field]!, value])),
    }
  }

  async function read(collection: string, fields: string[]) {
    const result = await runQuery({
      collectionId: refs[collection], timeline: 'all',
      select: fields.map(key => ({ key, field: { fieldId: refs[key] } })),
    }, clock)
    return result.rows
  }

  function payEarly() {
    return operation('early', {
      day: today, from: refs.main!, loan: refs.mortgage!, value: rub('-100000'), split: true,
      estimated: false, interest: rub('0'), principal: rub('100000'),
    })
  }

  return { refs, context, operation, read, payEarly }
}

it('пересчитывает оценку при изменении остатка и отмене, сохраняя банковскую разбивку', async () => {
  await withTemporaryDatabase(async (pool) => {
    const { refs, context, operation, read, payEarly } = await debtFixture(pool)
    const payment = { from: refs.reserve!, loan: refs.mortgage!, value: rub('-38729'), split: true }
    const { refs: payments } = await applyPlan([
      operation('calculated', { ...payment, day: plannedDay, estimated: true }),
      operation('prefilled', {
        ...payment, day: dayAt(eventEvalNow, 11), estimated: true, interest: rub('21600'), principal: rub('17129'),
      }),
      operation('confirmed', {
        ...payment, day: dayAt(eventEvalNow, 12), estimated: false, interest: rub('20000'), principal: rub('18729'),
      }),
    ], context('Три плановых платежа с оценкой и данными банка'))
    const expectAmounts = async (debt: string, first: [string, string], second: [string, string]) => {
      const [operations, loans] = await Promise.all([
        read('ledger', ['value', 'estimated', 'interest', 'principal']), read('loans', ['debt']),
      ])
      const amounts = (id: string | undefined) => {
        const row = operations.find(row => row.id === id)
        return [decimal(row?.value), row?.estimated, decimal(row?.interest), decimal(row?.principal)]
      }
      expect(decimal(loans.find(row => row.id === refs.mortgage)?.debt)).toBe(debt)
      expect(amounts(payments.calculated)).toEqual(['-38729', true, ...first])
      expect(amounts(payments.prefilled)).toEqual(['-38729', true, ...second])
      expect(amounts(payments.confirmed)).toEqual(['-38729', false, '20000', '18729'])
    }

    await expectAmounts('2400000', ['21600', '17129'], ['21445.84', '17283.16'])
    const early = await applyPlan([payEarly()], context('Досрочное погашение основного долга'))
    await expectAmounts('2300000', ['20700', '18029'], ['20537.74', '18191.26'])
    await undoGroup(early.groupId, context('Отмена досрочного погашения'))
    await expectAmounts('2400000', ['21600', '17129'], ['21445.84', '17283.16'])

    const mark = await applyPlan([
      operation('bankMark', {
        day: today, loan: refs.mortgage!, loanMark: true, bankDebt: rub('2270000'), value: rub('0'),
        interest: rub('0'), principal: rub('0'),
      }),
    ], context('Банк сообщил новый остаток'))
    await expectAmounts('2270000', ['20430', '18299'], ['20265.31', '18463.69'])
    await undoGroup(mark.groupId, context('Отмена новой отметки банка'))
    await expectAmounts('2400000', ['21600', '17129'], ['21445.84', '17283.16'])

    const actual = await applyPlan([
      operation('actual', { ...payment, day: today, from: refs.main!, estimated: true }),
    ], context('Регулярный платёж сегодня без разбивки банка'))
    const actualPayment = (await read('ledger', ['interest', 'principal'])).find(row => row.id === actual.refs.actual)
    expect([decimal(actualPayment?.interest), decimal(actualPayment?.principal)]).toEqual(['21600', '17129'])
    await expectAmounts('2382871', ['21445.84', '17283.16'], ['21290.29', '17438.71'])
  })
})

it.each(['date', 'datetime'] as const)('учитывает порядок строк с общей датой действия (%s)', async (type) => {
  await withTemporaryDatabase(async (pool) => {
    const now = new Date('2030-05-04T18:00:00Z')
    const clock = { pool, timeZone: 'Europe/Moscow', now }
    const context = (clientId: string) => ({ ...clock, clientId, source: clientId })
    const past = type === 'date' ? '2030-05-04' : '2030-05-04T12:00:00Z'
    const effectiveDate = type === 'date' ? '2030-05-05' : '2030-05-05T05:30:00.654321Z'
    const nextEffectiveDate = type === 'date' ? effectiveDate : '2030-05-05T05:30:00.654322Z'
    const period = { dateFieldId: '$date', partitionFieldId: '$link', markerFieldId: '$marker', markerValue: true, orderWithinDate: true }
    const rollup = (ref: string, fieldId: string) => ({
      op: 'addComputedField', collectionId: '$owners', ref, name: ref,
      computed: { sourceCollectionId: '$events', linkFieldId: '$link', aggregate: 'sum', fieldId, sinceLast: period, timeline: 'current' },
    })
    const record = (ref: string, values: Record<string, FieldValue>) => ({
      op: 'createRecord', collectionId: '$events', ref,
      values: { $link: '$owner', $total: '100', $part: '0', $rest: '100', $date: effectiveDate, $estimated: false, ...values },
    })
    const { refs } = await applyPlan([
      { op: 'createSection', name: 'Порядок событий', ref: 'section' },
      { op: 'createCollection', sectionId: '$section', name: 'Объекты', ref: 'owners' },
      { op: 'createCollection', sectionId: '$section', name: 'События', ref: 'events' },
      { op: 'addField', collectionId: '$owners', type: 'integer', name: 'Коэффициент', ref: 'rate' },
      { op: 'addField', collectionId: '$events', type, name: 'Дата события', ref: 'date' },
      { op: 'addField', collectionId: '$events', type: 'link', targetCollectionId: '$owners', name: 'Объект', ref: 'link' },
      { op: 'addField', collectionId: '$events', type: 'decimal', name: 'Величина', ref: 'total' },
      { op: 'addField', collectionId: '$events', type: 'decimal', name: 'Часть', ref: 'part' },
      { op: 'addField', collectionId: '$events', type: 'decimal', name: 'Остаток', ref: 'rest' },
      { op: 'addField', collectionId: '$events', type: 'decimal', name: 'База отметки', ref: 'opening' },
      { op: 'addField', collectionId: '$events', type: 'boolean', name: 'Отметка', ref: 'marker' },
      { op: 'addField', collectionId: '$events', type: 'boolean', name: 'Оценка', ref: 'estimated' },
      rollup('latest', '$opening'), rollup('changes', '$rest'),
      {
        op: 'setFormula', collectionId: '$owners', name: 'Текущая база', ref: 'base',
        formula: { op: 'subtract', left: { op: 'field', fieldId: '$latest' }, right: { op: 'field', fieldId: '$changes' } },
      },
      {
        op: 'setEvent', collectionId: '$events', event: {
          dateFieldId: '$date', valueFieldId: '$total',
          parts: { fieldIds: ['$part', '$rest'], estimate: {
            flagFieldId: '$estimated', linkFieldId: '$link', baseFieldId: '$base', rateFieldId: '$rate', divisor: '100', scale: 2,
          } },
        },
      },
      { op: 'createRecord', collectionId: '$owners', ref: 'owner', values: { $rate: 10 } },
      record('initial', { $date: past, $marker: true, $opening: '1000', $total: '0', $rest: '0' }),
      record('confirmed', {}), record('alpha', {}), record('beta', {}),
      record('mark', { $date: nextEffectiveDate, $marker: true, $opening: '800', $total: '0', $rest: '0' }),
      record('last', { $date: nextEffectiveDate }),
    ], context('Подготовка будущих событий'))

    const times = { confirmed: '001', alpha: '002', beta: '002', mark: '003', last: '004' }
    for (const [ref, microseconds] of Object.entries(times)) {
      await db(pool).execute(sql`update ${table(refs.events!)} set created_at = ${`2030-05-04T18:00:00.123${microseconds}Z`} where id = ${refs[ref]}`)
    }
    await applyPlan(['alpha', 'beta', 'last'].map(ref => ({
      op: 'updateRecord', collectionId: refs.events, recordId: refs[ref], expectedVersion: 1,
      values: { [refs.estimated!]: true },
    })), context('Пересчёт в порядке дат, времени ввода и ID'))

    const { rows } = await runQuery({
      collectionId: refs.events, select: ['part', 'rest'].map(key => ({ key, field: { fieldId: refs[key] } })),
    }, clock)
    const [first, second] = [refs.alpha!, refs.beta!].sort()
    const parts = (id: string | undefined) => {
      const row = rows.find(row => row.id === id)
      return [decimal(row?.part), decimal(row?.rest)]
    }
    expect(parts(first)).toEqual(['90', '10'])
    expect(parts(second)).toEqual(['89', '11'])
    expect(parts(refs.last)).toEqual(['80', '20'])
    expect(parts(refs.confirmed)).toEqual(['0', '100'])
    expect(rows.find(row => row.id === refs.confirmed)?.version).toBe(1)
  })
})

it('откатывает весь план, если для оценки отсутствует ставка', async () => {
  await withTemporaryDatabase(async (pool) => {
    const { refs, context, operation, read, payEarly } = await debtFixture(pool)
    await applyPlan([
      { op: 'updateRecord', collectionId: refs.loans!, recordId: refs.parking!, values: { [refs.rate!]: null } },
      operation('baseline', {
        day: plannedDay, from: refs.reserve!, loan: refs.mortgage!, value: rub('-38729'), split: true, estimated: true,
      }),
    ], context('У «Парковки» не указана ставка'))
    const parameters = ['day', 'value', 'interest', 'principal', 'estimated']
    const before = await read('ledger', parameters)
    const loanFields = ['rate', 'debt']
    const loansBefore = await read('loans', loanFields)
    const clientId = 'План с корректным погашением и оценкой без ставки'
    await expect(applyPlan([
      payEarly(),
      operation('unavailableEstimate', {
        day: plannedDay, from: refs.reserve!, loan: refs.parking!, value: rub('-8365.42'), split: true, estimated: true,
      }),
    ], context(clientId))).rejects.toMatchObject({ code: 'VALIDATION' })

    expect(await read('ledger', parameters)).toEqual(before)
    expect(await read('loans', loanFields)).toEqual(loansBefore)
    const groups = await db(pool).select({ id: changeGroups.id }).from(changeGroups).where(eq(changeGroups.clientId, clientId))
    expect(groups).toEqual([])
  })
})

it('пакетно сохраняет и отменяет независимые оценки для 500 объектов', async () => {
  await withTemporaryDatabase(async (pool) => {
    const now = new Date('2031-02-13T10:00:00Z')
    const context = () => ({ pool, now, timeZone: 'UTC', clientId: randomUUID(), source: 'Независимые оценки' })
    const { refs } = await applyPlan([
      { op: 'createSection', name: 'Пробный раздел оценки', ref: 'section' },
      { op: 'createCollection', sectionId: '$section', name: 'Объекты', ref: 'owners' },
      { op: 'createCollection', sectionId: '$section', name: 'События', ref: 'events' },
      { op: 'addField', collectionId: '$owners', type: 'decimal', name: 'База', ref: 'base' },
      { op: 'addField', collectionId: '$owners', type: 'integer', name: 'Коэффициент', ref: 'rate' },
      { op: 'addField', collectionId: '$events', type: 'date', name: 'Дата события', ref: 'date' },
      { op: 'addField', collectionId: '$events', type: 'link', targetCollectionId: '$owners', name: 'Объект', ref: 'link' },
      { op: 'addField', collectionId: '$events', type: 'decimal', name: 'Величина', ref: 'total' },
      { op: 'addField', collectionId: '$events', type: 'decimal', name: 'Часть', ref: 'part' },
      { op: 'addField', collectionId: '$events', type: 'decimal', name: 'Остаток', ref: 'rest' },
      { op: 'addField', collectionId: '$events', type: 'boolean', name: 'Оценка', ref: 'estimated' },
      { op: 'setEvent', collectionId: '$events', event: { dateFieldId: '$date', valueFieldId: '$total', parts: {
        fieldIds: ['$part', '$rest'], estimate: {
          flagFieldId: '$estimated', linkFieldId: '$link', baseFieldId: '$base', rateFieldId: '$rate', divisor: '100', scale: 2,
        },
      } } },
    ], context())
    const owners = table(refs.owners!)
    const events = table(refs.events!)
    const { rows } = await db(pool).execute<{ id: string, owner: string }>(sql`
      WITH owners AS (
        INSERT INTO ${owners} (${column(refs.base!)}, ${column(refs.rate!)})
        SELECT 100, 10 FROM generate_series(1, 502) RETURNING id
      ) INSERT INTO ${events} (${column(refs.link!)}, ${column(refs.date!)}, ${column(refs.total!)},
        ${column(refs.part!)}, ${column(refs.rest!)}, ${column(refs.estimated!)})
        SELECT id, DATE '2031-02-22', 100, 10, 90, TRUE FROM owners RETURNING id, ${column(refs.link!)} AS owner
    `)

    async function applyAndUndo(selected: typeof rows) {
      const { records } = await readRecordSelection({ collectionId: refs.owners, recordIds: selected.map(item => item.owner) }, { pool })
      const check = async (part: number) => {
        const { rows } = await runQuery({ collectionId: refs.events, recordIds: selected.map(item => item.id),
          timeline: 'all', limit: selected.length, select: [{ key: 'part', field: { fieldId: refs.part } }, { key: 'rest', field: { fieldId: refs.rest } }],
        }, context())
        expect(rows).toHaveLength(selected.length)
        expect(new Set(rows.map(row => `${Number(row.part)}/${Number(row.rest)}`))).toEqual(new Set([`${part}/${100 - part}`]))
      }
      const driver = vi.spyOn(Client.prototype, 'query')
      try {
        const change = await changeRecords({ op: 'update', collectionId: refs.owners, fieldId: refs.rate, value: 20,
          records: records.map(({ id, version }) => ({ id, expectedVersion: version })),
        }, context())
        const forward = driver.mock.calls.length
        await check(20)
        driver.mockClear()
        await undoGroup(change.groupId, context())
        const undo = driver.mock.calls.length
        await check(10)
        return { forward, undo }
      }
      finally { driver.mockRestore() }
    }

    const small = await applyAndUndo(rows.slice(0, 2))
    const large = await applyAndUndo(rows.slice(2))
    expect(large.forward).toBeLessThanOrEqual(small.forward + 2)
    expect(large.undo).toBeLessThanOrEqual(small.undo + 2)
  })
})
