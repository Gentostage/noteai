import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { expect, it } from 'vitest'
import { formulaNow, formulaRows, formulaScenarios, setupFormulas } from '../scripts/eval/formulas'
import { createChat } from '../server/assistant/chat'
import { changesByMessage } from '../server/assistant/feed'
import { db } from '../server/db'
import { changeGroups, messages } from '../server/db/schema'
import { applyPlan, changeWidgets, describeCatalog, readOverview, runQuery, undoGroup, undoMessage } from '../server/engine'
import { calculationFields } from '../shared/record-labels'
import { withTemporaryDatabase } from './temp-db'

const eur = (amount: string) => ({ amount, currency: 'EUR' })
const timeZone = 'Europe/Moscow'

function replacements(ids: Record<string, string>) {
  return [
    { op: 'setFormula', fieldId: ids.used, formula: { op: 'field', via: ids.owner, fieldId: ids.sum } },
    { op: 'setFormula', fieldId: ids.free, formula: { op: 'firstOf', items: [
      { op: 'subtract', left: { op: 'field', fieldId: ids.cap }, right: { op: 'field', fieldId: ids.used } },
      { op: 'previous' },
    ] } },
  ]
}

it.each([false, true])('меняет две базы одним планом чата, сверяет строки, сохраняет оценку и отменяет весь ход (совпадение %s)', async (same) => {
  await withTemporaryDatabase(async pool => {
    const ids = await setupFormulas(pool, same)
    const context = () => ({ pool, now: formulaNow, timeZone, source: 'Тест замены', clientId: randomUUID() })
    const before = await formulaRows(pool, ids)
    const initial = await describeCatalog({ pool })
    const { refs } = await changeWidgets([{
      op: 'create', sectionId: ids.section, title: 'Доступно',
      bindings: { value: { kind: 'record', collectionId: ids.a, recordId: ids.north, fieldId: ids.free } },
      root: { id: 'value', kind: 'value', slot: 'value' },
    }], context())
    const widget = async () => (await readOverview({ ...context(), sectionId: ids.section }))
      .items.find(item => item.id === refs.widget)?.data.value?.rows[0]?.value
    expect(await widget()).toEqual(before.north.free)
    let step = 0
    const chat = createChat({ pool, timeZone, now: formulaNow, provider: { start: () => ({
      async step() {
        step++
        if (step === 1) return { calls: [{ id: randomUUID(), name: 'applyPlan', arguments: JSON.stringify({ commands: replacements(ids) }) }] }
        return { calls: [], reply: { kind: 'saved', text: 'Настроил расчёты.' } }
      },
    }) } })
    try {
      const { id } = await chat.send({ clientId: randomUUID(), text: formulaScenarios[0]!.phrases[0]!, sectionId: ids.section! })
      await chat.idle()
      const [reply] = await db(pool).select().from(messages).where(eq(messages.replyTo, id))
      expect(reply, JSON.stringify(reply?.steps)).toMatchObject({ status: 'done', resultKind: 'saved' })
      expect(step).toBe(2)
      const changes = (await changesByMessage(pool, [id], timeZone)).get(id)!
      expect(changes.entries.filter(e => e.kind === 'field')).toHaveLength(2)
      const groups = await db(pool).select().from(changeGroups).where(eq(changeGroups.messageId, id))
      expect(groups).toHaveLength(1)
      if (same) expect(reply!.text).toContain('числа прежние')
      else {
        expect(reply!.text).toMatch(/Север 316\s€ → 318,25\s€/u)
        expect(reply!.text).toMatch(/884\s€ → 881,75\s€/u)
      }
      const updated = await describeCatalog({ pool })
      const hidden = calculationFields(updated)
      const stored = updated.fields.filter(f => f.computed && 'technicalFor' in f.computed)
      expect(stored).toHaveLength(2)
      for (const id of [ids.startValue, ids.startAt, ids.baseValue, ids.baseAt, ...stored.map(f => f.id)]) {
        expect(hidden.has(id!)).toBe(true)
      }
      const state = await formulaRows(pool, ids)
      expect(state.north).toMatchObject({ used: eur('318.25'), free: eur('881.75') })
      expect(state.south).toMatchObject({ used: null, free: eur('600.43') })
      expect(state.later).toMatchObject({ baseFirst: eur('17.64'), baseSecond: eur('122.36') })
      expect(state.last).toMatchObject({ baseFirst: eur('14.84'), baseSecond: eur('85.16') })
      expect(await widget()).toEqual(eur('881.75'))
      expect((await runQuery({ collectionId: ids.events, aggregates: [{ key: 'n', op: 'count' }] }, context())).rows).toEqual([{ n: '3' }])

      const action = await applyPlan([{
        op: 'createRecord', collectionId: ids.events,
        values: { [ids.date!]: '2032-04-10', [ids.aLink!]: ids.north, [ids.bLink!]: ids.project, [ids.amount!]: eur('25.10') },
      }], context())
      const next = await formulaRows(pool, ids)
      expect(next.project.sum).toEqual(eur('343.35'))
      expect(next.north).toMatchObject({ used: eur('343.35'), free: eur('856.65') })
      expect(next.south).toEqual(state.south)
      expect(next.later).toMatchObject({ baseFirst: eur('17.13'), baseSecond: eur('122.87') })
      expect(next.last).toMatchObject({ baseFirst: eur('14.33'), baseSecond: eur('85.67') })
      expect(await widget()).toEqual(eur('856.65'))
      expect((await formulaRows(pool, ids, new Date('2032-04-19T10:00:00Z'))).north)
        .toMatchObject({ used: eur('483.35'), free: eur('716.65') })
      await undoGroup(action.groupId, context())
      expect(await widget()).toEqual(eur('881.75'))

      const correction = await applyPlan([{
        op: 'markValue', fieldId: ids.free, recordId: ids.south, value: eur('430.01'),
      }], context())
      expect((await formulaRows(pool, ids)).south.free).toEqual(eur('430.01'))
      await undoGroup(correction.groupId, context())
      expect((await formulaRows(pool, ids)).south.free).toEqual(eur('600.43'))

      await undoMessage(id, context())
      const restored = await describeCatalog({ pool })
      expect(restored.fields.map(f => [f.id, f.computed])).toEqual(initial.fields.map(f => [f.id, f.computed]))
      const final = await formulaRows(pool, ids)
      for (const key of ['north', 'south', 'later', 'last', 'project'] as const) {
        expect(final[key]).toMatchObject({ ...before[key], version: expect.any(Number) })
      }
      expect(await widget()).toEqual(before.north.free)
    }
    finally { await chat.close() }
  })
})

it('не отменяет формулу поверх подтверждённых вручную частей будущего события', async () => {
  await withTemporaryDatabase(async pool => {
    const ids = await setupFormulas(pool)
    const ctx = () => ({ pool, now: formulaNow, timeZone, source: 'Проверка конфликта', clientId: randomUUID() })
    const changed = await applyPlan(replacements(ids), ctx())
    await applyPlan([{
      op: 'updateRecord', collectionId: ids.events, recordId: ids.later,
      values: { [ids.baseEstimate!]: false, [ids.baseFirst!]: eur('8.21'), [ids.baseSecond!]: eur('131.79') },
    }], ctx())
    await expect(undoGroup(changed.groupId, ctx())).rejects.toMatchObject({ code: 'CONFLICT' })
    const rows = await formulaRows(pool, ids)
    expect(rows.later).toMatchObject({ baseFirst: eur('8.21'), baseSecond: eur('131.79') })
    expect(rows.north.free).toEqual(eur('881.75'))
  })
})

it('показывает сравнение и при уточнении, а в подробностях доступны все изменившиеся строки', async () => {
  await withTemporaryDatabase(async pool => {
    const { refs } = await applyPlan([
      { op: 'createSection', name: 'Каталог', ref: 'section' },
      { op: 'createCollection', sectionId: '$section', name: 'Образцы', ref: 'items' },
      { op: 'addField', collectionId: '$items', name: 'Вид', type: 'text', ref: 'name' },
      { op: 'addField', collectionId: '$items', name: 'Размер', type: 'decimal', ref: 'size' },
      ...Array.from({ length: 21 }, (_, i) => ({
        op: 'createRecord', collectionId: '$items', values: { $name: 'Образец ' + (i + 1), $size: String(i + 1) },
      })),
    ], { pool, clientId: randomUUID(), source: 'Тест большого изменения' })
    const commands = [{ op: 'setFormula', fieldId: refs.size, formula: { op: 'value', value: '100' } }]
    const chat = createChat({ pool, timeZone, now: formulaNow, provider: { start: () => ({
      async step({ results }) {
        return results.length ? { calls: [], reply: { kind: 'clarification', text: 'Как назвать новый вид?' } }
          : { calls: [{ id: randomUUID(), name: 'applyPlan', arguments: JSON.stringify({ commands }) }] }
      },
    }) } })
    try {
      const { id } = await chat.send({ clientId: randomUUID(), text: 'Прими размер за 100 и добавь вид.', sectionId: refs.section! })
      await chat.idle()
      const [reply] = await db(pool).select().from(messages).where(eq(messages.replyTo, id))
      expect(reply?.text).toContain('и ещё 1 в подробностях')
      expect(reply?.text).toMatch(/Как назвать новый вид\?$/)
      const log = (await changesByMessage(pool, [id], timeZone)).get(id)!
      expect(log.entries).toHaveLength(1)
      expect(log.details).toHaveLength(21)
      for (let n = 1; n <= 21; n++) expect(log.details).toContainEqual({
        label: 'Изменил расчёт «Размер» · Образец ' + n, value: n + ' → 100',
      })
    }
    finally { await chat.close() }
  })
})

it('для оценки текущей строки видит значение формулы до её собственной величины', async () => {
  await withTemporaryDatabase(async pool => {
    const ids = await setupFormulas(pool)
    const ctx = () => ({ pool, now: formulaNow, timeZone, source: 'Текущая оценка', clientId: randomUUID() })
    await applyPlan(replacements(ids), ctx())
    const { refs } = await applyPlan([{
      op: 'createRecord', collectionId: ids.events, ref: 'newEvent',
      values: { [ids.date!]: '2032-04-10', [ids.aLink!]: ids.north, [ids.bLink!]: ids.project,
        [ids.amount!]: eur('25.10'), [ids.baseEstimate!]: true },
    }], ctx())
    const result = await runQuery({
      collectionId: ids.events, recordIds: [refs.newEvent], select: [
        { key: 'first', field: { fieldId: ids.baseFirst } }, { key: 'second', field: { fieldId: ids.baseSecond } },
      ],
    }, ctx())
    expect(result.rows).toMatchObject([{ first: eur('17.64'), second: eur('7.46') }])
    const state = await formulaRows(pool, ids)
    expect(state.north.free).toEqual(eur('856.65'))
    expect(state.later.baseFirst).toEqual(eur('17.13'))
  })
})

it('различает вычитание суммы из отметки и вычитание готового итога из той же отметки', async () => {
  await withTemporaryDatabase(async pool => {
    const ids = await setupFormulas(pool)
    const ctx = { pool, now: formulaNow, timeZone, source: 'Сверка с отметкой', clientId: randomUUID() }
    const { refs } = await applyPlan([{
      op: 'setFormula', collectionId: ids.a, name: 'Разница', ref: 'difference',
      formula: { op: 'subtract', left: { op: 'field', fieldId: ids.baseValue }, right: { op: 'field', fieldId: ids.free } },
    }], ctx)
    const report = await runQuery({
      collectionId: ids.a, recordIds: [ids.south],
      select: [{ key: 'difference', field: { fieldId: refs.difference } }],
    }, ctx)
    expect(report.rows).toMatchObject([{ difference: eur('11.07') }])
  })
})
