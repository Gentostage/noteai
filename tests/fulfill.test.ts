import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { db } from '../server/db'
import { chats } from '../server/db/schema'
import { applyPlan, runQuery, undoGroup } from '../server/engine'
import type { Command } from '../shared/commands'
import type { EventSpec } from '../shared/events'
import type { FieldValue } from '../shared/fields'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const now = new Date('2030-07-04T22:30:00.123Z')
const clock = { pool, timeZone: 'Europe/Moscow', now }
const context = () => ({ ...clock, clientId: randomUUID(), source: 'Тест исполнения' })
const rub = (amount: string) => ({ amount, currency: 'RUB' })

async function fixture(name: string, type: 'money' | 'integer', dateType: 'date' | 'datetime', parts?: 'confirmed' | 'estimate') {
  const amount = (quantity: string): FieldValue => type === 'integer' ? Number(quantity) : rub(quantity)
  const planDay = dateType === 'date' ? '2030-07-08' : '2030-07-08T11:00:00Z'
  const originDay = dateType === 'date' ? '2030-07-02' : '2030-07-02T11:00:00Z'
  const planned = type === 'money' && !parts ? '30.000000000000000003' : '30'
  const event: EventSpec = { dateFieldId: '$date', valueFieldId: '$amount', labelFieldId: '$subject' }
  const fields: Command[] = []
  const pieces: Record<string, FieldValue> = {}
  if (parts) {
    fields.push(
      { op: 'addField', collectionId: '$actions', type, name: 'Первая часть', ref: 'a' },
      { op: 'addField', collectionId: '$actions', type, name: 'Вторая часть', ref: 'b' },
    )
    event.parts = { fieldIds: ['$a', '$b'] }
    if (parts === 'confirmed') Object.assign(pieces, { $a: amount('8'), $b: amount('22') })
  }
  if (parts === 'estimate') {
    fields.push(
      { op: 'addField', collectionId: '$objects', type, name: 'База', ref: 'base' },
      { op: 'addField', collectionId: '$objects', type: 'integer', name: 'Коэффициент', ref: 'rate' },
      { op: 'addField', collectionId: '$actions', type: 'boolean', name: 'Оценка', ref: 'estimate' },
    )
    event.parts!.estimate = { flagFieldId: '$estimate', linkFieldId: '$subject', baseFieldId: '$base', rateFieldId: '$rate', divisor: '100', scale: 2 }
    pieces.$estimate = true
  }
  const rollup = (ref: string, timeline: 'current' | 'future') => ({
    op: 'addComputedField', collectionId: '$targets', ref, name: ref,
    computed: { sourceCollectionId: '$actions', linkFieldId: '$target', fieldId: '$amount', aggregate: 'sum', timeline, magnitude: true, zeroFieldId: '$norm' },
  })
  const { refs } = await applyPlan([
    { op: 'createSection', name, ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Объекты', ref: 'objects' },
    { op: 'createCollection', sectionId: '$section', name: 'Обязательства', ref: 'targets' },
    { op: 'createCollection', sectionId: '$section', name: 'Исполнения', ref: 'actions' },
    { op: 'addField', collectionId: '$targets', type: 'date', name: 'Срок', ref: 'deadline' },
    { op: 'addField', collectionId: '$targets', type, name: 'Норма', ref: 'norm' },
    { op: 'addField', collectionId: '$targets', type: 'link', targetCollectionId: '$objects', name: 'На объект', ref: 'label' },
    { op: 'addField', collectionId: '$actions', type: dateType, name: 'Дата действия', ref: 'date' },
    { op: 'addField', collectionId: '$actions', type, name: 'Величина', ref: 'amount' },
    { op: 'addField', collectionId: '$actions', type: 'text', name: 'Комментарий', ref: 'note' },
    { op: 'addField', collectionId: '$actions', type: 'link', targetCollectionId: '$objects', name: 'Объект', ref: 'subject' },
    { op: 'addField', collectionId: '$actions', type: 'link', targetCollectionId: '$targets', name: 'Обязательство', ref: 'target' },
    { op: 'addField', collectionId: '$actions', type: 'link', targetCollectionId: '$actions', name: 'Источник', ref: 'source' },
    ...fields,
    { op: 'setEvent', collectionId: '$actions', event },
    {
      op: 'setEvent', collectionId: '$targets', event: {
        dateFieldId: '$deadline', valueFieldId: '$norm', labelFieldId: '$label',
        obligation: { linkFieldId: '$target', sourceFieldId: '$source', direction: 'negative' },
      },
    },
    { op: 'createRecord', collectionId: '$objects', ref: 'object', values: parts === 'estimate' ? { $base: amount('70'), $rate: 10 } : {} },
    { op: 'createRecord', collectionId: '$targets', ref: 'obligation', values: { $deadline: '2030-07-08', $norm: amount(planned), $label: '$object' } },
    { op: 'createRecord', collectionId: '$actions', ref: 'origin', values: { $date: originDay, $amount: amount('100'), $subject: '$object' } },
    {
      op: 'createRecord', collectionId: '$actions', ref: 'planned', values: {
        $date: planDay, $amount: amount(`-${planned}`), $target: '$obligation', $source: '$origin', $subject: '$object', $note: 'Первоначальный план', ...pieces,
      },
    },
    rollup('done', 'current'), rollup('reserved', 'future'),
  ], context())
  const command = { op: 'fulfill', collectionId: refs.actions!, recordId: refs.planned! } as const
  const read = async () => (await runQuery({
    collectionId: refs.actions, timeline: 'all',
    filters: [{ field: { fieldId: refs.target }, op: 'eq', value: refs.obligation }],
    select: ['date', 'amount', 'note', 'subject', 'target', 'source', 'a', 'b', 'estimate']
      .filter(field => refs[field]).map(key => ({ key, field: { fieldId: refs[key] } })),
  }, clock)).rows
  const progress = async () => (await runQuery({
    collectionId: refs.targets, select: ['done', 'reserved'].map(key => ({ key, field: { fieldId: refs[key] } })),
  }, clock)).rows[0]
  return { refs, command, read, progress, amount, planned }
}

it('проверяет обязательный текст в исполнении и в автоматически созданном остатке', async () => {
  const { refs, command, read } = await fixture('Текст исполнения', 'integer', 'date')
  await applyPlan([
    { op: 'updateRecord', collectionId: refs.actions, recordId: refs.origin, values: { [refs.note!]: 'Источник' } },
    { op: 'setFieldRequired', fieldId: refs.note, required: true },
  ], context())
  const before = await read()
  for (const key of ['values', 'remainderValues']) {
    await expect(applyPlan([{ ...command, amount: 8, [key]: { [refs.note!]: null } }], context()))
      .rejects.toMatchObject({ code: 'VALIDATION', details: { fieldId: refs.note } })
    expect(await read()).toEqual(before)
  }
})

it('отвергает обязательность для флага оценки и свода', async () => {
  const { refs } = await fixture('Технический признак', 'money', 'date', 'estimate')
  for (const fieldId of [refs.estimate, refs.done]) {
    await expect(applyPlan([{ op: 'setFieldRequired', fieldId, required: true }], context()))
      .rejects.toMatchObject({ code: 'VALIDATION', message: expect.stringMatching(/вводим/), details: { fieldId } })
  }
})

it('подтверждает план на том же ID в местный день, поддерживает повтор и отмену', async () => {
  const { refs, command, read, progress, planned } = await fixture('Полное исполнение', 'money', 'date')
  const request = context()
  const before = (await read())[0]!
  const plan = [{ ...command, expectedVersion: 1, values: { [refs.note!]: 'Подтверждено' } }]
  const group = await applyPlan(plan, request)
  expect(await applyPlan(plan, request)).toEqual(group)
  expect(await read()).toMatchObject([{ ...before, version: 2, date: '2030-07-05', note: 'Подтверждено' }])
  expect(await progress()).toMatchObject({ done: rub(planned), reserved: rub('0') })

  await expect(applyPlan([command], context())).rejects.toMatchObject({ code: 'CONFLICT' })
  expect(await read()).toHaveLength(1)
  await undoGroup(group.groupId, context())
  expect(await read()).toMatchObject([{ ...before, version: 3 }])
  expect(await progress()).toMatchObject({ done: rub('0'), reserved: rub(planned) })
})

it('частично подтверждает точную денежную величину, оставляя один связанный плановый остаток', async () => {
  const { refs, command, read, progress, planned } = await fixture('Частичное исполнение', 'money', 'date')
  const before = (await read())[0]!
  const group = await applyPlan([{
    ...command, amount: rub('12.000000000000000001'), date: '2030-07-04',
    values: { [refs.note!]: 'Факт' }, remainderValues: { [refs.note!]: 'Остаток' },
  }], context())
  const rows = await read()
  expect(rows).toHaveLength(2)
  const { subject, target, source } = before
  expect(rows.find(row => row.id === refs.planned)).toMatchObject({
    id: refs.planned, version: 2, subject, target, source, date: '2030-07-04', amount: rub('-12.000000000000000001'), note: 'Факт',
  })
  expect(rows.find(row => row.id !== refs.planned)).toMatchObject({
    version: 1, subject, target, source, date: before.date, amount: rub('-18.000000000000000002'), note: 'Остаток',
  })
  expect(await progress()).toMatchObject({ done: rub('12.000000000000000001'), reserved: rub('18.000000000000000002') })
  await undoGroup(group.groupId, context())
  expect(await read()).toMatchObject([{ ...before, version: 3 }])
  expect(await progress()).toMatchObject({ done: rub('0'), reserved: rub(planned) })
})

it('проверяет тип даты, текущий момент с микросекундами, величину, версии и защиту связей', async () => {
  const { refs, command, read } = await fixture('Момент исполнения', 'integer', 'datetime')
  const before = await read()
  for (const patch of [
    { date: '2030-07-04' }, { date: '2030-07-04T22:30:00.123001Z' }, { amount: 0 }, { amount: -1 }, { amount: 31 },
    { remainderValues: { [refs.note!]: 'Лишняя правка' } },
    ...[refs.date!, refs.amount!, refs.target!, refs.source!, refs.subject!].map(id => ({ values: { [id]: null } })),
  ]) {
    await expect(applyPlan([{ ...command, ...patch }], context())).rejects.toMatchObject({ code: 'VALIDATION' })
  }
  await expect(applyPlan([{ ...command, expectedVersion: 2 }], context())).rejects.toMatchObject({ code: 'CONFLICT' })
  expect(await read()).toEqual(before)
  const group = await applyPlan([{ ...command, amount: 12, date: '2030-07-04T22:30:00.122999Z' }], context())
  expect(await read()).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: refs.planned, date: '2030-07-04T22:30:00.122999Z', amount: -12 }),
    expect.objectContaining({ date: before[0]?.date, amount: -18 }),
  ]))
  await undoGroup(group.groupId, context())
  await applyPlan([command], context())
  expect(await read()).toMatchObject([{ id: refs.planned, amount: -30, date: '2030-07-04T22:30:00.123000Z' }])
})

it('требует явного разбиения подтверждённых частей и откатывает несогласованную разбивку', async () => {
  const { refs, command, read } = await fixture('Подтверждённые части', 'money', 'date', 'confirmed')
  const before = await read()
  const split = { ...command, amount: rub('12') }
  const values = { [refs.a!]: rub('3'), [refs.b!]: rub('9') }
  await expect(applyPlan([split], context())).rejects.toMatchObject({ code: 'VALIDATION' })
  await expect(applyPlan([{ ...split, values, remainderValues: values }], context())).rejects.toMatchObject({ code: 'VALIDATION' })
  await expect(applyPlan([{ ...split, amount: { amount: '12', currency: 'USD' } }], context())).rejects.toMatchObject({ code: 'VALIDATION' })
  expect(await read()).toEqual(before)
  await applyPlan([{ ...split, values, remainderValues: { [refs.a!]: rub('5'), [refs.b!]: rub('13') } }], context())
  expect(await read()).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: refs.planned, amount: rub('-12'), a: rub('3'), b: rub('9') }),
    expect.objectContaining({ amount: rub('-18'), a: rub('5'), b: rub('13') }),
  ]))
})

it('пересчитывает оценочные части факта и будущего остатка', async () => {
  const { refs, command, read } = await fixture('Оценочные части', 'money', 'date', 'estimate')
  const original = (await read())[0]!
  const group = await applyPlan([{ ...command, amount: rub('12') }], context())
  expect(await read()).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: refs.planned, amount: rub('-12'), a: rub('7.00'), b: rub('5.00'), estimate: true }),
    expect.objectContaining({ amount: rub('-18'), a: rub('7.00'), b: rub('11.00'), estimate: true }),
  ]))
  await undoGroup(group.groupId, context())
  expect((await read()).map(({ version: _version, ...row }) => row)).toEqual([
    Object.fromEntries(Object.entries(original).filter(([key]) => key !== 'version')),
  ])
})

it('проверяет раздел чата до чтения чужой строки', async () => {
  const { command, read } = await fixture('Закрытый раздел', 'integer', 'date')
  const { refs } = await applyPlan([{ op: 'createSection', name: 'Другой раздел', ref: 'section' }], context())
  const [chat] = await db(pool).insert(chats).values({ sectionId: refs.section, title: 'В другом разделе' }).returning()
  const before = await read()
  await expect(applyPlan([command], { ...context(), scope: { chatId: chat!.id, sectionId: refs.section! } }))
    .rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
  expect(await read()).toEqual(before)
})

it('откатывает отметку и косвенно созданные действия после распределения и частичного исполнения', async () => {
  const { refs, read } = await fixture('Выдача наборов', 'integer', 'date')
  const { refs: fields } = await applyPlan([
    { op: 'deleteRecord', collectionId: refs.actions, recordId: refs.planned },
    { op: 'addField', collectionId: refs.objects, name: 'В наличии', type: 'integer', ref: 'remaining' },
    { op: 'trackValue', fieldId: '$remaining', sourceCollectionId: refs.actions, linkFieldId: refs.subject, operation: 'add' },
  ], context())
  const allocate = {
    op: 'allocate', collectionId: refs.targets, sourceId: refs.origin,
    targets: [{ recordId: refs.obligation, ref: 'reserved' }],
  }
  const confirm = { op: 'fulfill', collectionId: refs.actions, recordId: '$reserved', amount: 12 }
  const mark = { op: 'markValue', fieldId: fields.remaining, recordId: refs.object, value: 88, at: '2030-07-04T18:00:00Z' }
  await expect(applyPlan([allocate, confirm, mark], context()))
    .rejects.toMatchObject({ code: 'VALIDATION', message: expect.stringMatching(/после отметки/) })
  expect(await read()).toEqual([])
  await applyPlan([allocate, confirm], context())
  expect((await read()).map(row => Number(row.amount)).sort((a, b) => a - b)).toEqual([-18, -12])
})
