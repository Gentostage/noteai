import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { expect, it } from 'vitest'
import { db } from '../server/db'
import { chats } from '../server/db/schema'
import { applyPlan, changeWidgets, describeCatalog, readOverview, runQuery, saveChart, undoGroup } from '../server/engine'
import { table } from '../server/engine/names'
import type { ChatScope } from '../shared/chat'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const context = (scope?: ChatScope) => ({
  pool, clientId: randomUUID(), source: 'Тест замены вводимого столбца', timeZone: 'America/New_York', scope,
})

async function newChat(sectionId: string | null): Promise<ChatScope> {
  const [chat] = await db(pool).insert(chats).values({ sectionId, title: 'Тестовый чат' }).returning()
  return { chatId: chat!.id, sectionId }
}

async function fixture(suffix: string) {
  const { groupId, refs } = await applyPlan([
    { op: 'createSection', name: `Полив ${suffix}`, ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Резервуары', ref: 'tanks' },
    { op: 'createCollection', sectionId: '$section', name: 'Замеры и расход', ref: 'events' },
    { op: 'addField', collectionId: '$tanks', name: 'Название', type: 'text', ref: 'name' },
    { op: 'addField', collectionId: '$tanks', name: 'Объём', type: 'decimal', ref: 'volume' },
    { op: 'addField', collectionId: '$events', name: 'Дата', type: 'date', ref: 'day' },
    { op: 'addField', collectionId: '$events', name: 'Контрольный замер', type: 'boolean', ref: 'marker' },
    { op: 'addField', collectionId: '$events', name: 'Измерено', type: 'decimal', ref: 'reading' },
    { op: 'addField', collectionId: '$events', name: 'Израсходовано', type: 'decimal', ref: 'change' },
    { op: 'addField', collectionId: '$events', name: 'Резервуар', type: 'link', targetCollectionId: '$tanks', ref: 'tank' },
    { op: 'createRecord', collectionId: '$tanks', ref: 'first', values: { $name: 'Северный', $volume: '3.25' } },
    { op: 'createRecord', collectionId: '$tanks', ref: 'second', values: { $name: 'Южный', $volume: '0' } },
    { op: 'createRecord', collectionId: '$tanks', ref: 'empty', values: { $name: 'Запасной' } },
  ], context())
  const updateTank = (values: Record<string, string>) => ({
    op: 'updateRecord', collectionId: refs.tanks, recordId: refs.first, values,
  })
  const updateVolume = (volume: string) => updateTank({ [refs.volume!]: volume })
  const measurement = await applyPlan([updateVolume('12.75')], context())
  const rename = await applyPlan([updateTank({ [refs.name!]: 'Восточный' })], context())
  const setTime = (id: string, time: string) => pool.query('update app.change_groups set created_at = $2 where id = $1', [id, time])
  await setTime(groupId, '2026-03-20T12:00:00Z')
  await setTime(measurement.groupId, '2026-04-01T01:30:00Z')
  await setTime(rename.groupId, '2026-04-02T12:00:00Z')

  const rollup = (ref: string, name: string, fieldId: string) => ({
    op: 'addComputedField', collectionId: refs.tanks, ref, name,
    computed: {
      sourceCollectionId: refs.events, linkFieldId: refs.tank, aggregate: 'sum', fieldId,
      sinceLast: {
        dateFieldId: refs.day, partitionFieldId: refs.tank, markerFieldId: refs.marker,
        markerValue: true, orderWithinDate: true,
      },
    },
  })
  const rollups = [rollup('measured', 'Последний замер', refs.reading!), rollup('used', 'Расход с замера', refs.change!)] as const
  const convert = (leftId = '$measured', rightId = '$used', op = 'subtract') => ({
    op: 'setFormula', fieldId: refs.volume, seedMarkers: true,
    formula: { op, left: { op: 'field', fieldId: leftId }, right: { op: 'field', fieldId: rightId } },
  })
  const movement = (day: string) => ({
    op: 'createRecord', collectionId: refs.events,
    values: { [refs.day!]: day, [refs.tank!]: refs.first, [refs.change!]: '2.25', [refs.marker!]: false },
  })
  const readField = async () => (await describeCatalog({ pool })).fields.find(field => field.id === refs.volume)!
  const readVolumes = async () => (await runQuery({
    collectionId: refs.tanks, select: [{ key: 'volume', field: { fieldId: refs.volume } }],
  }, { pool })).rows.map(({ id, volume }) => ({ id, volume }))
  const readEvents = async () => (await runQuery({
    collectionId: refs.events,
    select: ['day', 'tank', 'marker', 'reading', 'change'].map(key => ({ key, field: { fieldId: refs[key] } })),
  }, { pool })).rows
  const journalMarks = (groupId: string) => pool.query<{ id: string, before: unknown }>(`
    select after->>'id' as id, before from app.journal
    where group_id = $1 and kind = 'record' and parent_id = $2 order by position
  `, [groupId, refs.events])
  return { refs, rollups, convert, movement, updateVolume, readField, readVolumes, readEvents, journalMarks }
}

it('заменяет объём на расчёт, сохраняет историю замеров и привязку виджета, возвращает ручной ввод при отмене', async () => {
  const { refs, rollups, convert, movement, updateVolume, readField, readVolumes, readEvents, journalMarks } = await fixture('замена')
  const previous = await readField()
  const volumes = await readVolumes()
  expect(volumes).toEqual(expect.arrayContaining([
    { id: refs.first, volume: '12.75' }, { id: refs.second, volume: '0' }, { id: refs.empty, volume: null },
  ]))
  const bindings = { value: { kind: 'record', collectionId: refs.tanks, recordId: refs.first, fieldId: refs.volume } }
  const { refs: widgets } = await changeWidgets([{
    op: 'create', sectionId: refs.section, title: 'Объём воды', bindings, root: { id: 'value', kind: 'value', slot: 'value' },
  }], context())
  const readWidget = async () => (await readOverview({ pool, sectionId: refs.section })).items.find(item => item.id === widgets.widget)

  const conversion = await applyPlan([...rollups, { ...convert(), ref: 'converted' }], context())
  expect(conversion.refs.converted).toBe(refs.volume)
  expect(conversion.formulaChanges?.[0]?.rows.map(row => row.changed)).toEqual([false, false, false])
  expect(await readField()).toMatchObject({
    id: previous.id, name: previous.name, position: previous.position, type: 'decimal', version: previous.version + 1,
    computed: {
      op: 'subtract',
      left: { op: 'field', fieldId: conversion.refs.measured },
      right: { op: 'field', fieldId: conversion.refs.used },
    },
  })
  expect(await readVolumes()).toEqual(volumes)
  const marks = await readEvents()
  expect(marks).toHaveLength(2)
  expect(marks.find(row => row.day === '2026-03-31')).toMatchObject({
    tank: { id: refs.first }, marker: true, reading: '12.75', change: '0',
  })
  expect(marks.find(row => row.day === '2026-03-20')).toMatchObject({
    tank: { id: refs.second }, marker: true, reading: '0', change: '0',
  })
  expect((await journalMarks(conversion.groupId)).rows).toEqual(expect.arrayContaining(marks.map(({ id }) => ({ id, before: null }))))
  await expect(applyPlan([updateVolume('99')], context())).rejects.toMatchObject({
    code: 'VALIDATION', details: { fieldId: refs.volume },
  })

  const expense = await applyPlan([movement('2026-04-01')], context())
  expect((await readVolumes()).find(row => row.id === refs.first)?.volume).toBe('10.5')
  expect(await readWidget()).toMatchObject({ bindings, data: { value: { rows: [{ value: '10.5' }] } }, errors: {} })
  const eventsAfterExpense = await readEvents()
  expect(eventsAfterExpense).toHaveLength(3)

  await expect(undoGroup(conversion.groupId, context())).rejects.toMatchObject({ code: 'CONFLICT' })
  expect(await readEvents()).toEqual(eventsAfterExpense)
  expect((await readVolumes()).find(row => row.id === refs.first)?.volume).toBe('10.5')

  await undoGroup(expense.groupId, context())
  await undoGroup(conversion.groupId, context())
  expect(await readField()).toMatchObject({ ...previous, version: previous.version + 2, computed: null })
  expect(await readVolumes()).toEqual(volumes)
  expect(await readEvents()).toEqual([])
  await applyPlan([updateVolume('15.5')], context())
  expect(await readWidget()).toMatchObject({ bindings, data: { value: { rows: [{ value: '15.5' }] } }, errors: {} })
})

it('после отмены ручной правки использует дату возвращённого значения, а не день отмены', async () => {
  const { refs, rollups, convert, readEvents, updateVolume } = await fixture('возврат')
  const correction = await applyPlan([updateVolume('777')], context())
  await undoGroup(correction.groupId, context())
  await applyPlan([...rollups, convert()], context())
  expect(await readEvents()).toContainEqual(expect.objectContaining({
    tank: expect.objectContaining({ id: refs.first }), reading: '12.75', day: '2026-03-31',
  }))
})

it('при переносе сохраняет порядок событий в день ввода исходного значения', async () => {
  const { refs, rollups, movement, convert, readEvents } = await fixture('тот же день')
  const { refs: event } = await applyPlan([{ ...movement('2026-03-31'), ref: 'outflow' }], context())
  // Введено в 01:30 UTC, то есть 31 марта по местному времени. Событие в 01:31
  // должно остаться после замера, хотя перенос выполняется гораздо позже.
  const recordedAt = (time: string) => db(pool).execute(sql`
    update ${table(refs.events!)} set created_at = ${time} where id = ${event.outflow}
  `)
  await recordedAt('2026-04-01T01:31:00Z')
  await expect(applyPlan([...rollups, convert()], context())).rejects.toMatchObject({ code: 'CONFLICT' })
  expect(await readEvents()).toHaveLength(1)
  await recordedAt('2026-04-01T01:29:00Z')
  await applyPlan([...rollups, convert()], context())
  expect(await readEvents()).toHaveLength(3)
})

it('не ломает сохранённые запросы с агрегацией и сортировкой по вводимому значению', async () => {
  const { refs, rollups, convert, readField, readEvents } = await fixture('зависимости')
  const key = 'result'
  const field = { fieldId: refs.volume }
  for (const [type, spec] of [
    ['number', { aggregates: [{ op: 'sum', key, field }] }],
    ['table', { select: [{ key, field }], orderBy: [{ key, direction: 'desc' }] }],
  ] as const) {
    const saved = await saveChart({
      sectionId: refs.section, type, title: 'Вода в резервуарах', query: { collectionId: refs.tanks, ...spec },
    }, context())
    await expect(applyPlan([...rollups, convert()], context())).rejects.toMatchObject({
      code: 'DEPENDENCY', details: { widgetId: saved.refs.chart },
    })
    expect((await readField()).computed).toBeNull()
    expect(await readEvents()).toHaveLength(0)
    await undoGroup(saved.groupId, context())
  }
})

it('откатывает весь план, если существующий расход меняет хотя бы одно исходное число', async () => {
  const { rollups, convert, movement, readVolumes, readEvents } = await fixture('поздний расход')
  const catalog = await describeCatalog({ pool })
  const volumes = await readVolumes()
  const [measured, used] = rollups
  const { orderWithinDate: _orderWithinDate, ...sinceLast } = used.computed.sinceLast
  const legacyRollup = { ...used, computed: { ...used.computed, sinceLast } }
  await expect(applyPlan([measured, legacyRollup, convert()], context())).rejects.toMatchObject({
    code: 'VALIDATION', details: { op: 'setFormula' },
  })
  expect(await describeCatalog({ pool })).toEqual(catalog)
  expect(await readEvents()).toEqual([])

  await applyPlan([movement('2026-04-01')], context())
  const events = await readEvents()
  const request = context()
  await expect(applyPlan([...rollups, convert()], request)).rejects.toMatchObject({ code: 'CONFLICT' })
  expect(await describeCatalog({ pool })).toEqual(catalog)
  expect(await readVolumes()).toEqual(volumes)
  expect(await readEvents()).toEqual(events)
  expect((await pool.query('select id from app.change_groups where client_id = $1', [request.clientId])).rows).toEqual([])
})

it('сохраняет расчёт и обе отметки, если отмена конфликтует с более поздней правкой отметки', async () => {
  const { refs, rollups, convert, readField, readEvents, journalMarks } = await fixture('конфликт отмены')
  const converted = await applyPlan([...rollups, convert('$measured', '$used', 'add')], context())
  const [firstMark] = (await journalMarks(converted.groupId)).rows
  await applyPlan([{
    op: 'updateRecord', collectionId: refs.events, recordId: firstMark!.id, values: { [refs.reading!]: '14' },
  }], context())
  const field = await readField()
  const events = await readEvents()
  expect(events).toHaveLength(2)
  await expect(undoGroup(converted.groupId, context())).rejects.toMatchObject({ code: 'CONFLICT' })
  expect(await readField()).toEqual(field)
  expect(await readEvents()).toEqual(events)
  expect((await pool.query('select id from app.change_groups where undo_of = $1', [converted.groupId])).rows).toEqual([])
})

it('требует чат своего раздела для замены вводимого столбца', async () => {
  const { refs, rollups, convert, readField, readEvents } = await fixture('чаты')
  const { refs: operands } = await applyPlan(rollups, context())
  const { refs: sections } = await applyPlan([{ op: 'createSection', name: 'Другой раздел', ref: 'other' }], context())
  const main = await newChat(null)
  const foreign = await newChat(sections.other!)
  const local = await newChat(refs.section!)
  const commands = [convert(operands.measured, operands.used)]
  const previous = await readField()
  await expect(applyPlan(commands, context(main))).rejects.toMatchObject({
    code: 'SECTION_REQUIRED', details: { sectionId: refs.section },
  })
  await expect(applyPlan(commands, context(foreign))).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
  expect(await readField()).toEqual(previous)
  expect(await readEvents()).toEqual([])

  await applyPlan(commands, context(local))
  expect((await readField()).computed).toMatchObject({
    left: { op: 'field', fieldId: operands.measured }, right: { op: 'field', fieldId: operands.used },
  })
  expect(await readEvents()).toHaveLength(2)
})
