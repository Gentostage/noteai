import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { db } from '../server/db'
import { messages } from '../server/db/schema'
import { applyPlan, listCharts, removeChart, runQuery, saveChart, undoGroup, undoMessage } from '../server/engine'
import { useTestChat, useTestDatabase } from './database'

const pool = useTestDatabase()
const chatId = useTestChat(pool)
const context = (messageId?: string) => ({ pool, clientId: randomUUID(), source: 'Тест истории', messageId })
async function fixture(name: string) {
  const { refs } = await applyPlan([
    { op: 'createSection', name, ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Этапы', ref: 'c' },
    { op: 'addField', collectionId: '$c', type: 'integer', name: 'Время', ref: 'f' },
    { op: 'createRecord', collectionId: '$c', ref: 'r', values: { $f: 10 } },
  ], context())
  const [message] = await db(pool).insert(messages).values({
    chatId,
    clientId: randomUUID(), role: 'user', text: 'Тест истории', status: 'done',
  }).returning()
  const query = { collectionId: refs.c, aggregates: [{ key: 'time', op: 'sum', field: { fieldId: refs.f } }] }
  const chart = { sectionId: refs.s, type: 'number', title: name, query }
  const edit = (value: number, messageId?: string) => applyPlan([
    { op: 'updateRecord', collectionId: refs.c, recordId: refs.r, values: { [refs.f!]: value } },
  ], context(messageId))
  return { refs, chart, edit, messageId: message!.id }
}

it('хранит и проверяет спецификацию, защищает поля фильтра и агрегата и отменяет изменения графика', async () => {
  const { refs, chart } = await fixture('Используемый график')
  const created = await saveChart(chart, context())
  const chartId = created.refs.chart
  const get = async () => (await listCharts({ pool })).find(c => c.id === chartId)
  expect(await get()).toMatchObject({ title: chart.title, type: chart.type, query: chart.query, version: 1 })
  const archive = () => applyPlan([{ op: 'archiveField', fieldId: refs.f }], context())
  await expect(archive()).rejects.toMatchObject({ code: 'DEPENDENCY', details: { chartId } })
  const query = {
    collectionId: refs.c, filters: [{ field: { fieldId: refs.f }, op: 'gt', value: 0 }],
    aggregates: [{ key: 'n', op: 'count' }],
  }
  const update = await saveChart({ ...chart, chartId, query, type: 'bar', title: 'Другое', expectedVersion: 1 }, context())
  await expect(archive()).rejects.toMatchObject({ code: 'DEPENDENCY' })
  await expect(saveChart({ ...chart, chartId, expectedVersion: 1 }, context())).rejects.toMatchObject({ code: 'CONFLICT' })
  await undoGroup(update.groupId, context())
  expect(await get()).toMatchObject({ title: chart.title, version: 3 })
  const deletion = await removeChart({ chartId }, context())
  expect(await get()).toBeUndefined()
  await undoGroup(deletion.groupId, context())
  expect(await get()).toMatchObject({ title: chart.title, version: 5 })
  await expect(saveChart({ ...chart, query: { ...query, collectionId: randomUUID() } }, context()))
    .rejects.toMatchObject({ code: 'NOT_FOUND' })
})

it('отменяет в обратном порядке связанные группы одной записи и график в одном сообщении', async () => {
  const { chart, edit, messageId } = await fixture('Группы')
  await edit(20, messageId)
  await edit(30, messageId)
  const { refs } = await saveChart(chart, context(messageId))
  const undo = context()
  const result = await undoMessage(messageId, undo)
  expect(await undoMessage(messageId, undo)).toEqual(result)
  expect((await runQuery(chart.query, { pool })).rows).toEqual([{ time: '10' }])
  expect((await listCharts({ pool })).some(c => c.id === refs.chart)).toBe(false)
  const { rows } = await pool.query(`
    select count(*)::int as n from app.change_groups g join app.change_groups u on u.undo_of = g.id
    where g.message_id = $1`, [messageId])
  expect(rows).toEqual([{ n: 3 }])
})

it.each(['между', 'после'])('при правке %s шагов сообщения не отменяет даже независимый график', async (when) => {
  const { chart, edit, messageId } = await fixture('Конфликт ' + when)
  const first = await edit(11, messageId)
  if (when === 'между') await edit(12)
  await edit(13, messageId)
  const { refs } = await saveChart(chart, context(messageId))
  if (when === 'после') await edit(14)
  await expect(undoGroup(first.groupId, context())).rejects.toMatchObject({ code: 'CONFLICT' })
  await expect(undoMessage(messageId, context())).rejects.toMatchObject({ code: 'CONFLICT' })
  expect((await runQuery(chart.query, { pool })).rows).toEqual([{ time: when === 'между' ? '13' : '14' }])
  expect((await listCharts({ pool })).some(c => c.id === refs.chart)).toBe(true)
})

it('не делает частичную отмену, если сообщение содержит и обычную правку, и отмену другого сообщения', async () => {
  const { edit, chart, messageId } = await fixture('Смешанный ход')
  await edit(20, messageId)
  const [mixed] = await db(pool).insert(messages).values({
    chatId,
    clientId: randomUUID(), role: 'user', text: 'Отмени и запиши заново', status: 'done',
  }).returning()
  await undoMessage(messageId, context(mixed!.id))
  await edit(30, mixed!.id)
  await expect(undoMessage(mixed!.id, context())).rejects.toMatchObject({ code: 'CONFLICT' })
  expect((await runQuery(chart.query, { pool })).rows).toEqual([{ time: '30' }])
})
