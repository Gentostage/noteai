import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { db } from '../server/db'
import { chats } from '../server/db/schema'
import { applyPlan, describeCatalog, readHome, runQuery, undoGroup, upcoming } from '../server/engine'
import type { Command } from '../shared/commands'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const now = new Date('2031-02-08T22:35:00Z')
const timeZone = 'Europe/Moscow'
const read = { pool, timeZone, now }
const context = () => ({ ...read, source: 'Испытание сроков', clientId: randomUUID() })
const amount = (amount: string, currency = 'EUR') => ({ amount, currency })
type Ids = Record<string, string>

async function base(withRoles = true) {
  const { refs: r } = await applyPlan([
    { op: 'createSection', name: randomUUID(), ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Площадки', ref: 'places' },
    { op: 'addField', collectionId: '$places', name: 'Название', type: 'text', ref: 'name' },
    { op: 'setTitleField', collectionId: '$places', fieldId: '$name' },
    { op: 'createRecord', collectionId: '$places', values: { $name: 'Сцена' }, ref: 'stage' },
    { op: 'createRecord', collectionId: '$places', values: { $name: 'Фойе' }, ref: 'hall' },
    { op: 'createCollection', sectionId: '$section', name: 'Работы', ref: 'actions' },
    { op: 'addField', collectionId: '$actions', name: 'Когда', type: 'date', ref: 'day' },
    { op: 'addField', collectionId: '$actions', name: 'Объект', type: 'link', targetCollectionId: '$places', ref: 'where' },
    { op: 'addField', collectionId: '$actions', name: 'Объём', type: 'money', ref: 'value' },
    ...(withRoles ? [{ op: 'setEvent', collectionId: '$actions', event: { dateFieldId: '$day', valueFieldId: '$value' } }] : []),
  ], context())
  const [chat] = await db(pool).insert(chats).values({ sectionId: r.section, title: 'Проверка' }).returning()
  const scope = { chatId: chat!.id, sectionId: r.section! }
  const visible = async (instant = now, includeCompleted = false) =>
    (await upcoming({ includeCompleted }, { ...read, now: instant, scope })).items
  return { r, scope, visible, ctx: () => ({ ...context(), scope }) }
}

function schedule(r: Ids) {
  return [
    { op: 'createCollection', sectionId: r.section!, name: 'Показатели', ref: 'plan' },
    { op: 'addField', collectionId: '$plan', name: 'К дате', type: 'date', ref: 'due' },
    { op: 'addField', collectionId: '$plan', name: 'Норма', type: 'money', ref: 'norm' },
    { op: 'addField', collectionId: '$plan', name: 'Где', type: 'link', targetCollectionId: r.places!, ref: 'place' },
    ...[['first', '2031-02-08', '37.80'], ['second', '2031-02-12', '28.60'], ['third', '2031-02-15', '52.75']]
      .map(([ref, day, value]) => ({ op: 'createRecord' as const, ref, collectionId: '$plan',
        values: { $due: day!, $norm: amount(value!), $place: r.stage! } })),
  ] satisfies Command[]
}

function action(r: Ids, value: string, day = '2031-02-09', owner = r.stage!, currency = 'EUR'): Command {
  return { op: 'createRecord', collectionId: r.actions!, ref: 'action',
    values: { [r.day!]: day, [r.where!]: owner, [r.value!]: amount(value, currency) } }
}

function connect(r: Ids, s: Ids, extra: object = {}) {
  return { op: 'setEvent', collectionId: s.plan, event: {
    obligation: { linkFieldId: r.where, objectFieldId: s.place, ...extra },
  } }
}

it('чат сам назначает роли. Одна строка покрывает произвольное число сроков, обновление и отмена пересчитывают очередь', async () => {
  const { r, scope, visible, ctx } = await base()
  const request = ctx()
  const created = await applyPlan(schedule(r), request)
  const s = created.refs
  expect(created.inferredRoles).toEqual([{ collectionId: s.plan, dateFieldId: s.due, valueFieldId: s.norm, labelFieldId: s.place }])
  expect(created.deadlines).toMatchObject([{ collectionId: s.plan, objectFieldId: s.place, linkFieldId: r.where }])
  expect(await applyPlan(schedule(r), request)).toEqual(created)
  expect(await visible()).toMatchObject([
    { id: s.first, status: 'overdue', label: 'Сцена', remaining: amount('37.80') },
    { id: s.second, status: 'open' }, { id: s.third, status: 'open' },
  ])
  await applyPlan([action(r, '-9.05')], ctx())
  expect((await visible())[0]).toMatchObject({ remaining: amount('28.75'), done: amount('9.05') })
  const over = await applyPlan([action(r, '-64.24')], ctx())
  expect(await visible()).toMatchObject([{ id: s.third, remaining: amount('45.86'), done: amount('6.89') }])
  expect((await readHome(read)).upcoming.filter(item => item.sectionId === r.section))
    .toMatchObject([{ id: s.third, remaining: amount('45.86') }])
  const entries = () => runQuery({ collectionId: r.actions, select: [{ key: 'n', field: { fieldId: r.value } }] }, { ...read, scope })
  expect((await entries()).rows).toMatchObject([{ id: over.refs.action, n: amount('-64.24') }, { n: amount('-9.05') }])
  const changed = await applyPlan([{ op: 'updateRecord', collectionId: r.actions, recordId: over.refs.action,
    expectedVersion: 1, values: { [r.value!]: amount('-196.40') } }], ctx())
  expect(await visible()).toEqual([])
  expect((await visible(now, true)).map(item => item.status)).toEqual(['completed', 'completed', 'completed'])
  await undoGroup(changed.groupId, context())
  expect(await visible()).toMatchObject([{ id: s.third, remaining: amount('45.86') }])
  const deleted = await applyPlan([{ op: 'deleteRecord', collectionId: r.actions, recordId: over.refs.action, expectedVersion: 3 }], ctx())
  expect((await visible())[0]).toMatchObject({ id: s.first, remaining: amount('28.75') })
  await undoGroup(deleted.groupId, context())
  expect(await visible()).toMatchObject([{ id: s.third, remaining: amount('45.86') }])
})

it('подключает старую таблицу без правок чисел. Учитывает новое действие того же дня, прежние только явно', async () => {
  const { r, visible, ctx } = await base()
  const { refs: s } = await applyPlan(schedule(r), context())
  await applyPlan([action(r, '12.30', '2031-02-08')], context())
  await applyPlan([action(r, '5.10')], context())
  const original = () => runQuery({ collectionId: s.plan, select: [{ key: 'norm', field: { fieldId: s.norm } }] }, read)
  const before = await original()
  const binding = await applyPlan([connect(r, s)], ctx())
  expect((await original()).rows).toEqual(before.rows)
  expect((await visible())[0]).toMatchObject({ remaining: amount('37.80') })
  await applyPlan([action(r, '1.17', '2031-02-08')], ctx())
  await applyPlan([action(r, '18.02')], ctx())
  expect((await visible())[0]).toMatchObject({ remaining: amount('19.78') })
  const reconfigured = await applyPlan([connect(r, s)], ctx())
  expect(reconfigured.deadlines).toEqual(binding.deadlines)
  expect((await visible())[0]).toMatchObject({ remaining: amount('19.78') })
  const historical = await applyPlan([connect(r, s, { includePast: true })], ctx())
  expect((await visible())[0]).toMatchObject({ remaining: amount('1.21') })
  await undoGroup(historical.groupId, context())
  expect((await visible())[0]).toMatchObject({ remaining: amount('19.78') })
  expect((await original()).rows).toEqual(before.rows)
})

it('разделяет валюты и объекты, не прячет чужие будущие действия, превращает резерв в факт местной ночью', async () => {
  const { r, ctx, visible } = await base()
  const { refs: s } = await applyPlan([
    ...schedule(r), { op: 'createRecord', ref: 'other', collectionId: '$plan', values: {
      $due: '2031-02-09', $place: r.stage, $norm: amount('85.30', 'USD'),
    } },
    action(r, '39.10'),
  ], ctx())
  await applyPlan([action(r, '-2.20', '2031-02-09', r.stage, 'USD')], ctx())
  const { refs: held } = await applyPlan([action(r, '30.40', '2031-02-10')], ctx())
  const { refs: spare } = await applyPlan([action(r, '12.35', '2031-02-10', r.hall)], ctx())
  const { refs: different } = await applyPlan([action(r, '3.50', '2031-02-10', r.stage, 'CAD')], ctx())
  const rows = new Map((await visible()).map(row => [row.id, row]))
  expect(rows.size).toBe(5)
  expect(rows.has(held.action!)).toBe(false)
  expect(rows.get(spare.action!)).toMatchObject({ status: 'upcoming', label: 'Фойе' })
  expect(rows.get(different.action!)).toMatchObject({ status: 'upcoming', value: amount('3.50', 'CAD') })
  expect(rows.get(s.other!)).toMatchObject({ remaining: amount('83.10', 'USD') })
  expect(rows.get(s.second!)).toMatchObject({ remaining: amount('27.30'), reserved: amount('27.30') })
  expect(rows.get(s.third!)).toMatchObject({ remaining: amount('52.75'), reserved: amount('3.10') })
  expect(await visible(new Date('2031-02-09T21:00:00Z'))).toMatchObject([
    { id: s.other }, { id: s.third, remaining: amount('49.65') },
  ])
  const confirmed = await applyPlan([{ op: 'fulfill', collectionId: r.actions, recordId: held.action }], ctx())
  expect((await visible()).find(item => item.id === s.third)).toMatchObject({ remaining: amount('49.65') })
  await undoGroup(confirmed.groupId, context())
  expect((await visible()).find(item => item.id === s.third)).toMatchObject({ remaining: amount('52.75') })
  const excess = await applyPlan([{ op: 'fulfill', collectionId: r.actions, recordId: held.action, amount: amount('59.50') }], ctx())
  expect((await visible()).find(item => item.id === s.third)).toMatchObject({ remaining: amount('20.55') })
  const { rows: revised } = await runQuery({ collectionId: r.actions, select: [{ key: 'n', field: { fieldId: r.value } }] }, read)
  expect(revised).toHaveLength(5)
  expect(revised.find(item => item.id === held.action)).toMatchObject({ n: amount('59.5') })
  await undoGroup(excess.groupId, context())
  expect((await visible()).find(item => item.id === s.second)).toMatchObject({ reserved: amount('27.30') })
})

it('сравнивает момент подключения с точностью времени, складывает целые нормы с дробными действиями одной единицы', async () => {
  const { r, visible, ctx } = await base()
  const { refs: f } = await applyPlan([
    { op: 'addField', collectionId: r.actions, name: 'Момент', type: 'datetime', ref: 'at' },
    { op: 'addField', collectionId: r.actions, name: 'Объём работ', type: 'decimal', unit: 'м', ref: 'length' },
    { op: 'setEvent', collectionId: r.actions, event: { dateFieldId: '$at', valueFieldId: '$length' } },
    { op: 'createRecord', collectionId: r.actions, values: { $at: now.toISOString(), $length: '11.2', [r.where!]: r.stage } },
    { op: 'createCollection', sectionId: r.section, name: 'Рубежи', ref: 'plan' },
    { op: 'addField', collectionId: '$plan', name: 'Срок', type: 'date', ref: 'due' },
    { op: 'addField', collectionId: '$plan', name: 'Высота', type: 'integer', unit: 'м', ref: 'goal' },
    { op: 'addField', collectionId: '$plan', name: 'Где', type: 'link', targetCollectionId: r.places, ref: 'place' },
    { op: 'createRecord', collectionId: '$plan', values: { $due: '2031-02-13', $place: r.stage, $goal: 14 } },
  ], context())
  const older = new Date(now.getTime() - 1).toISOString()
  const next = new Date(now.getTime() + 1)
  const binding = await applyPlan([
    connect(r, f, { start: { at: older, recordedAt: older } }),
    ...[older, now.toISOString(), next.toISOString()].map((at, i) => ({
      op: 'createRecord', collectionId: r.actions, values: { [f.at!]: at, [f.length!]: ['6.5', '3.2', '1.4'][i], [r.where!]: r.stage },
    })),
  ], ctx())
  expect(await visible()).toMatchObject([{ remaining: '10.8', done: '3.2', reserved: '1.4' }])
  expect(await visible(next)).toMatchObject([{ remaining: '9.4', reserved: expect.stringMatching(/^0(?:\.0+)?$/) }])
  await undoGroup(binding.groupId, context())
  expect(await visible(next)).toEqual([])
})

it('не выбирает первый попавшийся срок при двух одинаковых новых таблицах и уважает явное отключение ролей', async () => {
  const { r, visible, ctx } = await base()
  const tables = ['a', 'b', 'c'].flatMap(ref => [
    { op: 'createCollection', sectionId: r.section, name: ref, ref },
    { op: 'addField', collectionId: '$' + ref, name: 'Дата', type: 'date' },
    { op: 'addField', collectionId: '$' + ref, name: 'Норма', type: 'money' },
    { op: 'addField', collectionId: '$' + ref, name: 'Где', type: 'link', targetCollectionId: r.places },
  ])
  const first = await applyPlan([...tables, { op: 'setEvent', collectionId: '$c', event: null }], ctx())
  expect(first.deadlines).toBeUndefined()
  expect(first.inferredRoles?.map(row => row.collectionId).sort()).toEqual([first.refs.a, first.refs.b].sort())
  expect(await visible()).toEqual([])
})

it('находит однозначную пару без настроенных дат, отменяет создание со всеми ролями и не угадывает между двумя источниками', async () => {
  const { r, visible, ctx } = await base(false)
  const fresh = await applyPlan(schedule(r), ctx())
  expect(fresh.inferredRoles).toHaveLength(2)
  expect((await visible())[0]).toMatchObject({ status: 'overdue' })
  await undoGroup(fresh.groupId, context())
  const catalog = await describeCatalog({ pool })
  expect(catalog.collections.find(item => item.id === r.actions)?.event).toBeNull()
  expect(catalog.collections.some(item => item.id === fresh.refs.plan)).toBe(false)
  expect(await visible()).toEqual([])

  await applyPlan([
    { op: 'createCollection', sectionId: r.section, name: 'Этапы', ref: 'alt' },
    { op: 'addField', collectionId: '$alt', name: 'Дата', type: 'date', ref: 'alternativeDay' },
    { op: 'addField', collectionId: '$alt', name: 'Величина', type: 'money', ref: 'alternativeValue' },
    { op: 'addField', collectionId: '$alt', name: 'Место', type: 'link', targetCollectionId: r.places },
  ], context())
  const standalone = await applyPlan(schedule(r), ctx())
  expect(standalone.deadlines).toBeUndefined()
  expect(standalone.inferredRoles).toHaveLength(1)
  expect(await visible()).toMatchObject([{ id: standalone.refs.second, status: 'upcoming' }, { id: standalone.refs.third }])
  await applyPlan([connect(r, standalone.refs), action(r, '4.03')], ctx())
  expect((await visible())[0]).toMatchObject({ remaining: amount('33.77') })
})

it('при отрицательном направлении берёт только отправителя, пропускает отметки и прямые назначения', async () => {
  const { r, ctx, visible } = await base()
  const { refs: s } = await applyPlan(schedule(r), context())
  const { refs: extra } = await applyPlan([
    { op: 'addField', collectionId: r.actions, name: 'Куда', type: 'link', targetCollectionId: r.places, ref: 'to' },
    { op: 'addField', collectionId: r.actions, name: 'Отметка', type: 'boolean', ref: 'marker' },
    { op: 'createCollection', sectionId: r.section, name: 'Назначения', ref: 'fixed' },
    { op: 'addField', collectionId: '$fixed', name: 'Срок', type: 'date', ref: 'fixedDue' },
    { op: 'addField', collectionId: '$fixed', name: 'Порог', type: 'money', ref: 'fixedNorm' },
    { op: 'addField', collectionId: r.actions, name: 'Этап', type: 'link', targetCollectionId: '$fixed', ref: 'direct' },
    { op: 'setEvent', collectionId: r.actions, event: {
      dateFieldId: r.day, valueFieldId: r.value, transfer: { fromFieldId: r.where, toFieldId: '$to' },
    } },
    { op: 'setEvent', collectionId: '$fixed', event: { dateFieldId: '$fixedDue', valueFieldId: '$fixedNorm',
      obligation: { linkFieldId: '$direct', direction: 'negative' } } },
    { op: 'createRecord', collectionId: '$fixed', values: { $fixedDue: '2031-02-11', $fixedNorm: amount('30.44') }, ref: 'task' },
    { op: 'addComputedField', collectionId: r.places, name: 'Итог', computed: {
      sourceCollectionId: r.actions, linkFieldId: r.where, aggregate: 'sum', fieldId: r.value,
      sinceLast: { dateFieldId: r.day, partitionFieldId: r.where, markerFieldId: '$marker', markerValue: true },
    } },
    connect(r, s, { direction: 'negative' }),
  ], ctx())
  const values = { [r.day!]: '2031-02-09', [r.where!]: r.stage, [r.value!]: amount('-13.12') }
  await applyPlan([
    { op: 'createRecord', collectionId: r.actions, values: { ...values, [extra.marker!]: true } },
    { op: 'createRecord', collectionId: r.actions, values: { ...values, [r.where!]: r.hall, [extra.to!]: r.stage } },
    { op: 'createRecord', collectionId: r.actions, values: { ...values, [extra.direct!]: extra.task } },
    action(r, '8.77'),
  ], ctx())
  await applyPlan([action(r, '-5.13')], ctx())
  const rows = await visible()
  expect(rows.find(row => row.id === s.first)).toMatchObject({ remaining: amount('32.67') })
  expect(rows.find(row => row.id === extra.task)).toMatchObject({ remaining: amount('17.32') })
  await applyPlan([{ op: 'createRecord', collectionId: r.actions, values: { ...values, [extra.to!]: r.hall } }], ctx())
  expect((await visible()).find(row => row.id === s.first)).toMatchObject({ done: amount('18.25'), remaining: amount('19.55') })
})

it('проверяет обе ссылки и изоляцию на Главной и в разделе. Не даёт зачесть действие дважды или стереть настройку архивом', async () => {
  const { r, visible, ctx } = await base()
  const { refs: s } = await applyPlan(schedule(r), context())
  const { r: other } = await base()
  const [chat] = await db(pool).insert(chats).values({ title: 'Главная' }).returning()
  const home = () => ({ ...context(), scope: { chatId: chat!.id, sectionId: null } })
  for (const id of ['linkFieldId', 'objectFieldId']) {
    for (const request of [ctx(), home()]) {
      await expect(applyPlan([connect(r, s, { [id]: other.where })], request)).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
    }
  }
  await expect(applyPlan([connect(r, s, { objectFieldId: r.where })], ctx())).rejects.toMatchObject({ code: 'VALIDATION' })
  await expect(applyPlan([connect(r, s, { linkFieldId: r.day })], ctx())).rejects.toMatchObject({ code: 'VALIDATION' })
  await applyPlan([connect(r, s)], home())
  for (const fieldId of [r.where, s.place, s.due, r.value]) {
    await expect(applyPlan([{ op: 'archiveField', fieldId }], ctx())).rejects.toMatchObject({ code: 'DEPENDENCY' })
  }
  await expect(applyPlan([
    { op: 'createCollection', sectionId: r.section, name: 'Вторые сроки', ref: 'second' },
    { op: 'addField', collectionId: '$second', name: 'Срок', type: 'date', ref: 'otherDue' },
    { op: 'addField', collectionId: '$second', name: 'Норма', type: 'money', ref: 'otherNorm' },
    { op: 'addField', collectionId: '$second', name: 'Где', type: 'link', targetCollectionId: r.places, ref: 'otherObject' },
    connect(r, { plan: '$second', place: '$otherObject' }),
  ], ctx())).rejects.toMatchObject({ code: 'VALIDATION' })
  await expect(applyPlan([action(r, '-11.40')], home())).rejects.toMatchObject({ code: 'SECTION_REQUIRED' })
  expect((await visible())[0]).toMatchObject({ remaining: amount('37.80') })
})
