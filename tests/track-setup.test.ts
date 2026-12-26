import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { expect, it } from 'vitest'
import { db } from '../server/db'
import { changeGroups, chats, messages } from '../server/db/schema'
import { changesByMessage } from '../server/assistant/feed'
import { applyPlan, describeCatalog, runQuery, undoMessage } from '../server/engine'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const timeZone = 'Europe/Moscow'
const now = new Date('2031-02-05T13:00:00Z')
const context = () => ({ pool, now, timeZone, source: 'Настройка показателя', clientId: randomUUID() })
const initial = { amount: '3082.19', currency: 'RUB' }

async function fixture(label: string) {
  const { refs } = await applyPlan([
    { op: 'createSection', name: label, ref: 's' },
    { op: 'createCollection', name: 'Проекты', sectionId: '$s', ref: 'projects' },
    { op: 'addField', collectionId: '$projects', name: 'Резерв', type: 'money', ref: 'left' },
    { op: 'addField', collectionId: '$projects', name: 'Коэффициент', type: 'decimal', ref: 'factor' },
    { op: 'createCollection', name: 'Использование', sectionId: '$s', ref: 'ledger' },
    { op: 'addField', collectionId: '$ledger', name: 'Когда', type: 'date', ref: 'date' },
    { op: 'addField', collectionId: '$ledger', name: 'Величина', type: 'money', ref: 'amount' },
    { op: 'addField', collectionId: '$ledger', name: 'Проект', type: 'link', targetCollectionId: '$projects', ref: 'link' },
    { op: 'createRecord', collectionId: '$projects', ref: 'p', values: { $left: initial, $factor: '1' } },
    { op: 'createRecord', collectionId: '$projects', ref: 'blank', values: {} },
  ], context())
  const track = {
    op: 'trackValue', fieldId: refs.left, sourceCollectionId: refs.ledger, linkFieldId: refs.link,
    dateFieldId: refs.date, valueFieldId: refs.amount, operation: 'subtract', ref: 'point',
    parts: { names: ['Первая часть', 'Вторая часть'], rateFieldId: refs.factor, divisor: '100', scale: 2 },
  }
  const database = db(pool)
  const chatId = randomUUID()
  const scope = { chatId, sectionId: refs.s! }
  await database.insert(chats).values({ id: chatId, title: label, sectionId: refs.s })
  const messageId = randomUUID()
  await database.insert(messages).values({ id: messageId, text: label, role: 'user', clientId: randomUUID(), status: 'done', chatId })
  return { refs, track, scope, messageId }
}

it('настраивает вычисление одной видимой записью, повтор без изменений и отмена целиком', async () => {
  const { refs, track, scope, messageId } = await fixture('Настройка')
  const before = await describeCatalog({ pool })
  const result = await applyPlan([track], { ...context(), scope, messageId })
  const catalog = await describeCatalog({ pool })
  expect(catalog.fields).toHaveLength(before.fields.length + 5)
  const original = catalog.fields.find(field => field.id === refs.left)
  expect(original?.computed).toMatchObject({
    fieldId: result.refs.pointSecond,
    baseline: { valueFieldId: result.refs.pointValue, atFieldId: result.refs.pointAt, operation: 'subtract' },
  })
  expect((await runQuery({ collectionId: refs.ledger }, context())).rows).toHaveLength(0)
  const visible = (await changesByMessage(pool, [messageId], timeZone)).get(messageId)
  expect(visible?.details).toEqual([{ label: 'Сделал столбец «Резерв» вычисляемым' }])
  const replay = await applyPlan([track], { ...context(), scope, messageId })
  expect(replay).toMatchObject({ groupId: '', refs: result.refs, schemaVersion: result.schemaVersion })
  expect(await describeCatalog({ pool })).toEqual(catalog)
  expect(await db(pool).select().from(changeGroups).where(eq(changeGroups.messageId, messageId))).toHaveLength(1)
  await expect(applyPlan([{ ...track, operation: 'add' }], context())).rejects.toMatchObject({ code: 'VALIDATION' })
  for (const id of [result.refs.pointValue, result.refs.pointAt, result.refs.pointFirst, refs.link]) {
    await expect(applyPlan([{ op: 'archiveField', fieldId: id }], context())).rejects.toMatchObject({ code: 'DEPENDENCY' })
  }
  await undoMessage(messageId, context())
  const restored = await describeCatalog({ pool })
  expect(restored.fields).toHaveLength(before.fields.length)
  expect(restored.collections.find(c => c.id === refs.ledger)?.event).toBeNull()
  expect(restored.fields.find(f => f.id === refs.left)?.computed).toBeNull()
  const values = await runQuery({ collectionId: refs.projects, recordIds: [refs.p], select: [{ key: 'v', field: { fieldId: refs.left } }] }, context())
  expect(values.rows[0]?.v).toEqual(initial)
})

it('проверяет все участники до изменения и не оставляет столбцов при отказе', async () => {
  const a = await fixture('Первый отдел')
  const b = await fixture('Второй отдел')
  const before = await describeCatalog({ pool })
  for (const change of [
    { fieldId: b.refs.left }, { sourceCollectionId: b.refs.ledger }, { valueFieldId: b.refs.amount },
    { dateFieldId: b.refs.date }, { linkFieldId: b.refs.link }, { parts: { ...a.track.parts, rateFieldId: b.refs.factor } },
  ]) {
    await expect(applyPlan([{ ...a.track, ...change }], { ...context(), scope: a.scope }))
      .rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
  }
  await expect(applyPlan([{ ...a.track, parts: { ...a.track.parts, divisor: '0' } }], context()))
    .rejects.toMatchObject({ code: 'VALIDATION' })
  const mainId = randomUUID()
  await db(pool).insert(chats).values({ id: mainId, title: 'Главная' })
  for (const cmd of [a.track, { op: 'markValue', recordId: a.refs.p, fieldId: a.refs.left, value: initial }]) {
    await expect(applyPlan([cmd], { ...context(), scope: { sectionId: null, chatId: mainId } }))
      .rejects.toMatchObject({ code: 'SECTION_REQUIRED' })
  }
  expect(await describeCatalog({ pool })).toEqual(before)
})

it('хранит признак строки отдельно от её категории, поддерживает ручную правку и верные общие итоги', async () => {
  const { refs } = await fixture('Выборка строк')
  const entry = {
    op: 'createRecord', collectionId: refs.ledger,
    values: { [refs.link!]: refs.p, [refs.amount!]: initial, [refs.date!]: '2031-02-01' },
  }
  const { refs: rows } = await applyPlan([{ ...entry, ref: 'a', excludeFromTotals: true }, entry], context())
  const total = async (excludeMarked: boolean) => (await runQuery({
    collectionId: refs.ledger, excludeMarked, aggregates: [{ op: 'sum', key: 'v', field: { fieldId: refs.amount } }],
  }, context())).rows[0]?.v
  expect(await total(true)).toEqual(initial)
  expect(await total(false)).toEqual({ ...initial, amount: '6164.38' })
  await applyPlan([{ op: 'updateRecord', recordId: rows.a, collectionId: refs.ledger, values: {}, excludeFromTotals: false }], context())
  expect(await total(true)).toEqual(await total(false))
})
