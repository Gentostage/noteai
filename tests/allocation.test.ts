import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { db } from '../server/db'
import { chats } from '../server/db/schema'
import { applyPlan, describeCatalog, runQuery, undoGroup, upcoming } from '../server/engine'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const now = new Date('2032-03-17T17:00:00Z')
const context = () => ({ pool, now, timeZone: 'Europe/Moscow', clientId: randomUUID(), source: 'Тест распределения' })
const rub = (amount: string) => ({ amount, currency: 'RUB' })
const usd = (amount: string) => ({ amount, currency: 'USD' })

async function fixture(name: string) {
  const { refs } = await applyPlan([
    { op: 'createSection', name, ref: 'section' },
    { op: 'createCollection', name: 'Проекты', sectionId: '$section', ref: 'objects' },
    { op: 'addField', collectionId: '$objects', type: 'text', name: 'Название', ref: 'title' },
    { op: 'setTitleField', collectionId: '$objects', fieldId: '$title' },
    { op: 'createRecord', collectionId: '$objects', ref: 'a', values: { $title: 'Альбом' } },
    { op: 'createRecord', collectionId: '$objects', ref: 'b', values: { $title: 'Выставка' } },
    { op: 'createCollection', name: 'Сроки', sectionId: '$section', ref: 'goals' },
    { op: 'addField', collectionId: '$goals', type: 'date', name: 'К дате', ref: 'due' },
    { op: 'addField', collectionId: '$goals', type: 'money', name: 'Норма', ref: 'norm' },
    { op: 'createCollection', name: 'История', sectionId: '$section', ref: 'actions' },
    { op: 'addField', collectionId: '$actions', type: 'datetime', name: 'Когда', ref: 'time' },
    ...['from', 'to', 'goal', 'source'].map(ref => ({
      op: 'addField', collectionId: '$actions', type: 'link', name: ref, ref,
      targetCollectionId: ref === 'source' ? '$actions' : ref === 'goal' ? '$goals' : '$objects',
    })),
    ...['amount', 'received', 'loss'].map(ref => ({ op: 'addField', collectionId: '$actions', type: 'money', ref, name: ref })),
    { op: 'setEvent', collectionId: '$goals', event: { dateFieldId: '$due', valueFieldId: '$norm',
      obligation: { linkFieldId: '$goal', sourceFieldId: '$source', direction: 'negative' } } },
    { op: 'setEvent', collectionId: '$actions', event: {
      dateFieldId: '$time', valueFieldId: '$amount',
      transfer: { fromFieldId: '$from', toFieldId: '$to', receivedFieldId: '$received', lossFieldId: '$loss' },
    } },
    { op: 'createRecord', collectionId: '$goals', ref: 'first', values: { $due: '2032-03-18', $norm: rub('82.03') } },
    { op: 'createRecord', collectionId: '$goals', ref: 'second', values: { $due: '2032-03-19', $norm: rub('50') } },
    { op: 'createRecord', collectionId: '$goals', ref: 'other', values: { $due: '2032-03-19', $norm: usd('1') } },
    { op: 'createRecord', collectionId: '$actions', ref: 'transfer', values: {
      $time: now.toISOString(), $from: '$a', $to: '$b', $amount: usd('-1'), $received: rub('100.01'),
    } },
  ], context())
  const id = refs as Record<'section' | 'objects' | 'a' | 'b' | 'goals' | 'due' | 'norm' | 'first' | 'second' | 'other'
    | 'actions' | 'from' | 'to' | 'time' | 'amount' | 'received' | 'loss' | 'goal' | 'source' | 'transfer', string>
  const allocate = (ids: string[], sourceId = id.transfer) => ({
    op: 'allocate', collectionId: id.goals, sourceId, targets: ids.map((recordId, i) => ({ recordId, ref: 'row' + i })),
  })
  const read = () => runQuery({
    collectionId: id.actions, timeline: 'future', orderBy: [{ key: 'time', direction: 'asc' }],
    select: (['time', 'from', 'amount', 'source', 'goal'] as const).map(key => ({ key, field: { fieldId: id[key] } })),
  }, context())
  return { id, allocate, read }
}

it('проверяет обязательные значения всех строк распределения и не сохраняет часть результата', async () => {
  const { id, allocate, read } = await fixture('Метки распределения')
  const { refs } = await applyPlan([
    { op: 'addField', collectionId: id.actions, type: 'text', name: 'Метка', required: true, ref: 'tag' },
    { op: 'updateRecord', collectionId: id.actions, recordId: id.transfer, values: { $tag: 'Вход' } },
  ], context())
  const plan = allocate([id.first, id.second])
  await expect(applyPlan([{ ...plan, targets: [{ ...plan.targets[0], values: { [refs.tag!]: 'А' } }, plan.targets[1]] }], context()))
    .rejects.toMatchObject({ code: 'VALIDATION', details: { fieldId: refs.tag } })
  expect((await read()).rows).toEqual([])
})

it('распределяет полученную сторону в её валюте, возвращает прежний результат по clientId и отменяется целиком', async () => {
  const { id, allocate, read } = await fixture('Точное распределение')
  const ctx = context()
  const plan = [allocate([id.second, id.first])]
  const result = await applyPlan(plan, ctx)
  expect(result.allocations).toEqual([{ sourceId: id.transfer, allocated: rub('100.01'), remaining: rub('0') }])
  expect((await read()).rows).toMatchObject([
    { id: result.refs.row1, from: { id: id.b }, goal: { id: id.first }, amount: rub('-82.03'), source: { id: id.transfer } },
    { id: result.refs.row0, from: { id: id.b }, goal: { id: id.second }, amount: rub('-17.98'), source: { id: id.transfer } },
  ])
  const after = await upcoming({ sectionId: id.section, includeCompleted: true }, { ...context(), now: new Date('2032-03-17T21:00:00Z') })
  expect(after.items.find(row => row.id === id.first)).toMatchObject({ status: 'completed', done: rub('82.03'), remaining: rub('0.00') })
  expect(await applyPlan(plan, ctx)).toEqual(result)
  await expect(applyPlan(plan, context())).rejects.toMatchObject({ code: 'CONFLICT' })
  await undoGroup(result.groupId, context())
  expect((await read()).rows).toEqual([])
})

it('учитывает потерю и сериализует параллельные распределения без выхода за доступный объём', async () => {
  const { id, allocate, read } = await fixture('Один источник')
  await applyPlan([{ op: 'updateRecord', collectionId: id.actions, recordId: id.transfer, values: {
    [id.amount]: rub('-100'), [id.received]: null, [id.loss]: rub('1.01'),
  } }], context())
  const results = await Promise.all([id.first, id.second].map(goal => applyPlan([allocate([goal])], context())))
  expect(results.flatMap(result => result.allocations!).map(a => a.remaining)).toContainEqual(rub('0'))
  const amounts = (await read()).rows.map(row => row.amount)
  expect([[rub('-82.03'), rub('-16.96')], [rub('-48.99'), rub('-50')]]).toContainEqual(amounts)
  await expect(applyPlan([{ op: 'updateRecord', collectionId: id.actions, recordId: id.transfer,
    values: { [id.loss]: rub('1.02') } }], context())).rejects.toMatchObject({ code: 'VALIDATION' })
})

it('проверяет валюту, принадлежность, знак, настройки и ручную правку, откатывает план при ошибке', async () => {
  const { id, allocate, read } = await fixture('Проверки распределения')
  const [chat] = await db(pool).insert(chats).values({ sectionId: id.section, title: 'Проверка' }).returning()
  const scoped = { ...context(), scope: { chatId: chat!.id, sectionId: id.section } }
  for (const command of [allocate([id.a]), allocate([id.first], id.first)]) {
    await expect(applyPlan([command], scoped)).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
  }
  const duplicated = allocate([id.first, id.first])
  const forged = { ...allocate([]), targets: [{ recordId: id.first }, { recordId: id.second, values: { [id.from]: id.a } }] }
  for (const command of [duplicated, forged, allocate([id.first, id.other])]) {
    await expect(applyPlan([command], context())).rejects.toMatchObject({ code: 'VALIDATION' })
    expect((await read()).rows).toHaveLength(0)
  }
  const result = await applyPlan([allocate([id.first])], scoped)
  const recordId = result.refs.row0
  for (const values of [
    { [id.goal]: null }, { [id.amount]: rub('10') }, { [id.amount]: usd('-1') },
    { [id.time]: null }, { [id.source]: recordId }, { [id.from]: id.a },
  ]) {
    await expect(applyPlan([{ op: 'updateRecord', collectionId: id.actions, recordId, values }], context()))
      .rejects.toMatchObject({ code: 'VALIDATION' })
  }
  const event = (await describeCatalog(context())).collections.find(c => c.id === id.goals)!.event!
  for (const command of [
    { op: 'setEvent', collectionId: id.goals, event: { ...event, obligation: { ...event.obligation, linkFieldId: id.source } } },
    { op: 'setEvent', collectionId: id.actions, event: null },
  ]) await expect(applyPlan([command], context())).rejects.toMatchObject({ code: 'VALIDATION' })
  for (const fieldId of [id.goal, id.source]) {
    await expect(applyPlan([{ op: 'archiveField', fieldId }], context())).rejects.toMatchObject({ code: 'DEPENDENCY' })
  }
  expect((await read()).rows).toMatchObject([{ id: recordId, amount: rub('-82.03') }])
})

it('не даёт двум графикам повторно использовать один источник или зачесть одну строку дважды', async () => {
  const { id, allocate, read } = await fixture('Два графика')
  const { refs } = await applyPlan([
    { op: 'createCollection', sectionId: id.section, name: 'Другие сроки', ref: 'additional' },
    { op: 'addField', collectionId: '$additional', name: 'Срок', type: 'date', ref: 'nextDue' },
    { op: 'addField', collectionId: '$additional', name: 'Норма', type: 'money', ref: 'nextNorm' },
    { op: 'addField', collectionId: id.actions, name: 'Другой срок', type: 'link', targetCollectionId: '$additional', ref: 'nextLink' },
    { op: 'setEvent', collectionId: '$additional', event: { dateFieldId: '$nextDue', valueFieldId: '$nextNorm',
      obligation: { linkFieldId: '$nextLink', sourceFieldId: id.source, direction: 'negative' } } },
    { op: 'createRecord', collectionId: '$additional', ref: 'more', values: { $nextDue: '2032-03-19', $nextNorm: rub('30') } },
    allocate([id.first]),
    { op: 'allocate', collectionId: '$additional', sourceId: id.transfer, targets: [{ recordId: '$more', ref: 'last' }] },
  ], context())
  const rows = (await read()).rows
  expect(rows).toMatchObject([{ amount: rub('-82.03') }, { id: refs.last, amount: rub('-17.98') }])
  await expect(applyPlan([{ op: 'updateRecord', collectionId: id.actions, recordId: refs.last, values: { [id.goal]: id.second } }],
    context())).rejects.toMatchObject({ code: 'VALIDATION' })
  expect((await read()).rows).toEqual(rows)
})
