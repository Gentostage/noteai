import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { applyPlan, describeCatalog, runQuery, undoGroup, upcoming } from '../server/engine'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const today = '2033-06-05'
const next = '2033-06-06'
const read = { pool, now: new Date('2033-06-04T22:00:00Z'), timeZone: 'Europe/Moscow' }
const context = () => ({ ...read, source: 'Испытание направлений', clientId: randomUUID() })
const eur = (amount: string) => ({ amount, currency: 'EUR' })

async function setup(reverse = false) {
  const { refs } = await applyPlan([
    { op: 'createSection', name: randomUUID(), ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Проекты', ref: 'objects' },
    { op: 'addField', collectionId: '$objects', name: 'Название', type: 'text', ref: 'name' },
    { op: 'setTitleField', collectionId: '$objects', fieldId: '$name' },
    { op: 'createRecord', collectionId: '$objects', ref: 'project', values: { $name: 'Открытый стенд' } },
    { op: 'createCollection', sectionId: '$section', name: 'Счета', ref: 'points' },
    { op: 'createRecord', collectionId: '$points', values: {}, ref: 'source' },
    { op: 'createRecord', collectionId: '$points', values: {}, ref: 'target' },
    { op: 'createRecord', collectionId: '$points', values: {}, ref: 'other' },
    ...(reverse ? [
      { op: 'addField', collectionId: '$objects', name: 'Для сбора', type: 'link', targetCollectionId: '$points', ref: 'via' },
      { op: 'updateRecord', collectionId: '$objects', recordId: '$project', values: { $via: '$target' } },
    ] : [
      { op: 'addField', collectionId: '$points', name: 'Проект', type: 'link', targetCollectionId: '$objects', ref: 'via' },
      { op: 'updateRecord', collectionId: '$points', recordId: '$target', values: { $via: '$project' } },
    ]),
    { op: 'createCollection', sectionId: '$section', name: 'Действия', ref: 'actions' },
    { op: 'addField', collectionId: '$actions', name: 'День', type: 'date', ref: 'day' },
    { op: 'addField', collectionId: '$actions', name: 'Величина', type: 'money', ref: 'quantity' },
    { op: 'addField', collectionId: '$actions', name: 'Счёт', type: 'link', targetCollectionId: '$points', ref: 'from' },
    { op: 'addField', collectionId: '$actions', name: 'Проект', type: 'link', targetCollectionId: '$objects', ref: 'link' },
    { op: 'setEvent', collectionId: '$actions', event: { dateFieldId: '$day', valueFieldId: '$quantity' } },
    { op: 'createCollection', sectionId: '$section', name: 'Сроки', ref: 'deadlines' },
    { op: 'addField', collectionId: '$deadlines', name: 'Объект', type: 'link', targetCollectionId: '$objects', ref: 'object' },
    { op: 'addField', collectionId: '$deadlines', name: 'День', type: 'date', ref: 'due' },
    { op: 'addField', collectionId: '$deadlines', name: 'Величина', type: 'money', ref: 'norm' },
    { op: 'createRecord', collectionId: '$deadlines', ref: 'first', values: {
      $object: '$project', $norm: eur('18.40'), $due: '2033-06-10',
    } },
    { op: 'createRecord', collectionId: '$deadlines', ref: 'second', values: {
      $object: '$project', $norm: eur('25.90'), $due: '2033-06-19',
    } },
    { op: 'setEvent', collectionId: '$deadlines', event: {
      dateFieldId: '$due', valueFieldId: '$norm', labelFieldId: '$object',
      obligation: { linkFieldId: '$link', objectFieldId: '$object', direction: 'positive' },
    } },
  ], context())
  const id = refs as Record<'section' | 'objects' | 'project' | 'points' | 'source' | 'target' | 'other' | 'via'
    | 'actions' | 'day' | 'quantity' | 'from' | 'link' | 'deadlines' | 'object' | 'first' | 'second', string>
  const binding = async () => (await describeCatalog({ pool })).collections.find(c => c.id === id.deadlines)!.event!.obligation!
  const before = await binding()
  const setupTransfer = await applyPlan([
    { op: 'addField', collectionId: id.actions, name: 'Куда', type: 'link', targetCollectionId: id.points, ref: 'to' },
    { op: 'addField', collectionId: id.actions, name: 'Получено', type: 'money', ref: 'received' },
    { op: 'addField', collectionId: id.actions, name: 'Потери', type: 'money', ref: 'loss' },
    { op: 'setEvent', collectionId: id.actions, event: {
      dateFieldId: id.day, valueFieldId: id.quantity,
      transfer: { fromFieldId: id.from, toFieldId: '$to', receivedFieldId: '$received', lossFieldId: '$loss' },
    } },
    { op: 'addComputedField', collectionId: id.points, name: 'Итого', ref: 'balance', computed: {
      sourceCollectionId: id.actions, linkFieldId: id.from, aggregate: 'sum', fieldId: id.quantity, movements: true, timeline: 'current',
    } },
  ], context())
  const r = { ...id, ...setupTransfer.refs as Record<'to' | 'received' | 'loss' | 'balance', string> }
  const transfer = (value: string, extra: Record<string, unknown> = {}) => ({
    op: 'createRecord', collectionId: r.actions, values: {
      [r.from]: r.source, [r.to]: r.target, [r.link]: r.project, [r.day]: today, [r.quantity]: eur(value), ...extra,
    },
  })
  const visible = async (now = read.now) => (await upcoming({ sectionId: id.section }, { ...read, now })).items
  const balances = async () => {
    const { rows } = await runQuery({ collectionId: id.points, select: [{ key: 'value', field: { fieldId: r.balance } }] }, read)
    return [id.source, id.target, id.other].map(id => rows.find(row => row.id === id)?.value)
  }
  return { r, visible, transfer, balances, binding, before, setupTransfer }
}

it('после подключения перемещений одна строка закрывает первый срок и часть второго, знак и граница сохраняются', async () => {
  const { r, transfer, visible, balances, before, binding, setupTransfer } = await setup()
  expect(before).toMatchObject({ direction: 'positive', start: { at: read.now.toISOString() } })
  expect(await binding()).toEqual(before)
  const moved = await applyPlan([{ ...transfer('-24.65'), ref: 'moved' }], context())
  expect(await visible()).toMatchObject([{ id: r.second, done: eur('6.25'), remaining: eur('19.65') }])
  expect(await balances()).toEqual([eur('-24.65'), eur('24.65'), null])
  expect((await runQuery({ collectionId: r.actions }, read)).rows).toHaveLength(1)
  await undoGroup(moved.groupId, context())
  expect(await visible()).toMatchObject([{ id: r.first, remaining: eur('18.40') }, { id: r.second, remaining: eur('25.90') }])
  expect(await balances()).toEqual([null, null, null])
  await undoGroup(setupTransfer.groupId, context())
  expect(await binding()).toEqual(before)
})

it('берёт знак со стороны объекта, сохраняет обычные действия и не включает постороннее перемещение', async () => {
  const { r, visible, transfer, balances } = await setup()
  await applyPlan([
    transfer('-4.22', { [r.from]: r.target, [r.to]: null }),
    transfer('-2.50', { [r.from]: r.target, [r.to]: r.source }),
    transfer('-9.10', { [r.to]: r.other, [r.link]: null }),
  ], context())
  expect((await visible())[0]).toMatchObject({ done: eur('0'), remaining: eur('18.40') })
  expect(await balances()).toEqual([eur('-6.60'), eur('-6.72'), eur('9.10')])
  await applyPlan([
    transfer('7.70', { [r.from]: r.target, [r.to]: null }),
    transfer('-3.20'),
  ], context())
  expect((await visible())[0]).toMatchObject({ done: eur('10.90'), remaining: eur('7.50') })
  expect(await balances()).toEqual([eur('-9.80'), eur('4.18'), eur('9.10')])
})

it('пересчитывает сроки и движения после правки, удаления и отмены, в том числе при обратной связи', async () => {
  const { r, transfer, visible, balances } = await setup(true)
  const { refs } = await applyPlan([{ ...transfer('-8.51'), ref: 'move' }], context())
  expect((await visible())[0]).toMatchObject({ remaining: eur('9.89') })
  await applyPlan([{ op: 'updateRecord', collectionId: r.actions, recordId: refs.move, expectedVersion: 1,
    values: { [r.quantity]: eur('-22.19') } }], context())
  expect(await visible()).toMatchObject([{ id: r.second, remaining: eur('22.11') }])
  expect(await balances()).toEqual([eur('-22.19'), eur('22.19'), null])
  const deletion = await applyPlan([{ op: 'deleteRecord', collectionId: r.actions, recordId: refs.move, expectedVersion: 2 }], context())
  expect(await visible()).toMatchObject([{ remaining: eur('18.40') }, { remaining: eur('25.90') }])
  expect(await balances()).toEqual([null, null, null])
  await undoGroup(deletion.groupId, context())
  expect(await visible()).toMatchObject([{ id: r.second, remaining: eur('22.11') }])
  expect(await balances()).toEqual([eur('-22.19'), eur('22.19'), null])
})

it('резерв скрывает только занятое перемещение, подтверждение и местная полночь дают одинаковый результат', async () => {
  const { r, visible, transfer, balances } = await setup()
  const { refs } = await applyPlan([
    { ...transfer('-21.03', { [r.day]: next }), ref: 'future' },
    { ...transfer('-6.05', { [r.day]: next, [r.from]: r.target, [r.to]: r.source }), ref: 'outgoing' },
    { ...transfer('-1.52', { [r.day]: next, [r.to]: r.other, [r.link]: null }), ref: 'unrelated' },
  ], context())
  const reserved = await visible()
  expect(reserved.filter(row => row.status === 'upcoming').map(row => row.id).sort()).toEqual([refs.outgoing, refs.unrelated].sort())
  expect(reserved.slice(2)).toMatchObject([
    { id: r.first, done: eur('0'), reserved: eur('18.40'), remaining: eur('18.40') },
    { id: r.second, done: eur('0'), reserved: eur('2.63'), remaining: eur('25.90') },
  ])
  expect(await balances()).toEqual([null, null, null])
  const midnight = new Date('2033-06-05T21:00:00Z')
  expect(await visible(midnight)).toMatchObject([{ id: r.second, done: eur('2.63'), remaining: eur('23.27') }])
  const fulfill = { op: 'fulfill', collectionId: r.actions, recordId: refs.future }
  await expect(applyPlan([{ ...fulfill, recordId: refs.outgoing }], context())).rejects.toMatchObject({ code: 'VALIDATION' })
  const early = await applyPlan([fulfill], context())
  expect((await visible()).filter(row => row.status === 'open')).toEqual(await visible(midnight))
  expect(await balances()).toEqual([eur('-21.03'), eur('21.03'), null])
  expect((await runQuery({ collectionId: r.actions }, read)).rows).toHaveLength(3)
  await undoGroup(early.groupId, context())
  expect(await visible()).toEqual(reserved)
  const partial = await applyPlan([{ ...fulfill, amount: eur('7.15') }], context())
  expect((await visible()).slice(2)).toMatchObject([
    { id: r.first, done: eur('7.15'), reserved: eur('11.25') },
    { id: r.second, reserved: eur('2.63') },
  ])
  expect(await balances()).toEqual([eur('-7.15'), eur('7.15'), null])
  await undoGroup(partial.groupId, context())
  expect(await visible()).toEqual(reserved)
})

it('принимает полученную величину в нужной валюте и не засчитывает потерю или старые перемещения', async () => {
  const { r, visible, transfer, before } = await setup()
  await applyPlan([
    transfer('-3.17', { [r.day]: '2033-06-04' }),
    transfer('-5.50', { [r.loss]: eur('0.14') }),
    transfer('-9.55', { [r.quantity]: { amount: '-9.55', currency: 'USD' }, [r.received]: eur('8.25') }),
    transfer('-1.16', { [r.received]: { amount: '2.34', currency: 'USD' } }),
  ], context())
  expect((await visible())[0]).toMatchObject({ done: eur('13.61'), remaining: eur('4.79') })
  const all = await applyPlan([{ op: 'setEvent', collectionId: r.deadlines, event: {
    obligation: { ...before, includePast: true },
  } }], context())
  expect((await visible())[0]).toMatchObject({ done: eur('16.78'), remaining: eur('1.62') })
  await undoGroup(all.groupId, context())
  expect((await visible())[0]).toMatchObject({ done: eur('13.61'), remaining: eur('4.79') })
})

it('при частичном подтверждении не копирует всю явно полученную величину в обе части перемещения', async () => {
  const { r, visible, transfer } = await setup()
  const usd = (amount: string) => ({ amount, currency: 'USD' })
  const { refs } = await applyPlan([{ ...transfer('-10', {
    [r.day]: next, [r.quantity]: usd('-10'), [r.received]: eur('8.40'),
  }), ref: 'move' }], context())
  const partial = { op: 'fulfill', collectionId: r.actions, recordId: refs.move, amount: usd('4') }
  await expect(applyPlan([partial], context())).rejects.toMatchObject({
    code: 'VALIDATION', message: expect.stringContaining('полученную величину'),
  })
  expect((await visible())[0]).toMatchObject({ done: eur('0'), reserved: eur('8.40') })
  await applyPlan([{ ...partial, values: { [r.received]: eur('3.36') }, remainderValues: { [r.received]: eur('5.04') } }], context())
  expect((await visible())[0]).toMatchObject({ done: eur('3.36'), reserved: eur('5.04'), remaining: eur('15.04') })
})

it('не определяет сторону по знаку при двух или нуле совпадений, две связи на одного участника не удваивают исполнение', async () => {
  const { r, visible, transfer } = await setup()
  const another = { op: 'updateRecord', collectionId: r.points, recordId: r.source, values: { [r.via]: r.project } }
  for (const commands of [[transfer('-3.50', { [r.to]: r.other })], [another, transfer('-3.50')]]) {
    await expect(applyPlan(commands, context())).rejects.toMatchObject({
      code: 'VALIDATION', message: expect.stringContaining('сторона перемещения'),
    })
  }
  expect((await runQuery({ collectionId: r.actions }, read)).rows).toEqual([])
  await applyPlan([
    { op: 'addField', collectionId: r.objects, name: 'Назначение', type: 'link', targetCollectionId: r.points, ref: 'reverse' },
    { op: 'updateRecord', collectionId: r.objects, recordId: r.project, values: { $reverse: r.target } },
    transfer('-3.50'),
  ], context())
  expect((await visible())[0]).toMatchObject({ done: eur('3.50'), remaining: eur('14.90') })
  await expect(applyPlan([another], context())).rejects.toMatchObject({ code: 'VALIDATION' })
  expect((await visible())[0]).toMatchObject({ done: eur('3.50') })
})

it('при выдаче материалов между участками учитывает длину у получателя, когда участники сами являются объектами', async () => {
  const { refs: r } = await applyPlan([
    { op: 'createSection', name: 'Подготовка выставки', ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Участки', ref: 'areas' },
    { op: 'createRecord', collectionId: '$areas', ref: 'storage', values: {} },
    { op: 'createRecord', collectionId: '$areas', ref: 'stage', values: {} },
    { op: 'createCollection', sectionId: '$section', name: 'Выдачи', ref: 'actions' },
    { op: 'addField', collectionId: '$actions', name: 'Дата', type: 'date', ref: 'day' },
    { op: 'addField', collectionId: '$actions', name: 'Откуда', type: 'link', targetCollectionId: '$areas', ref: 'from' },
    { op: 'addField', collectionId: '$actions', name: 'Куда', type: 'link', targetCollectionId: '$areas', ref: 'to' },
    { op: 'addField', collectionId: '$actions', name: 'Длина', type: 'decimal', unit: 'м', ref: 'length' },
    { op: 'setEvent', collectionId: '$actions', event: { dateFieldId: '$day', valueFieldId: '$length',
      transfer: { fromFieldId: '$from', toFieldId: '$to' } } },
    { op: 'createCollection', sectionId: '$section', name: 'Заявки', ref: 'plan' },
    { op: 'addField', collectionId: '$plan', name: 'Срок', type: 'date', ref: 'due' },
    { op: 'addField', collectionId: '$plan', name: 'Участок', type: 'link', targetCollectionId: '$areas', ref: 'area' },
    { op: 'addField', collectionId: '$plan', name: 'Требуется', type: 'integer', unit: 'м', ref: 'count' },
    { op: 'setEvent', collectionId: '$plan', event: { dateFieldId: '$due', valueFieldId: '$count',
      obligation: { linkFieldId: '$from', objectFieldId: '$area', direction: 'positive' } } },
    { op: 'createRecord', collectionId: '$plan', ref: 'first', values: { $due: '2033-06-10', $area: '$stage', $count: 10 } },
    { op: 'createRecord', collectionId: '$plan', ref: 'second', values: { $due: '2033-06-11', $area: '$storage', $count: 5 } },
    { op: 'createRecord', collectionId: '$actions', ref: 'issued', values: {
      $day: next, $from: '$storage', $to: '$stage', $length: '-3.85',
    } },
  ], context())
  const list = async () => (await upcoming({ sectionId: r.section }, read)).items
  expect(await list()).toMatchObject([{ id: r.first, reserved: '3.85' }, { id: r.second, reserved: '0' }])
  await applyPlan([{ op: 'fulfill', collectionId: r.actions, recordId: r.issued }], context())
  expect(await list()).toMatchObject([
    { id: r.first, done: '3.85', remaining: '6.15', unit: 'м' },
    { id: r.second, done: '0', remaining: '5' },
  ])
})
