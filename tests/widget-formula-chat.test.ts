import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import type { ChatScope } from '../shared/chat'
import { widgetCell } from '../shared/widgets'
import { db } from '../server/db'
import { chats } from '../server/db/schema'
import { instructions } from '../server/assistant/prompt'
import { callTool } from '../server/assistant/tools'
import { widgetGuide } from '../server/assistant/widget-guide'
import { applyPlan, listWidgets, readOverview, saveChart } from '../server/engine'
import { useTestChat, useTestDatabase } from './database'

const pool = useTestDatabase()
const home: ChatScope = { chatId: useTestChat(pool), sectionId: null }
const beforeMidnight = new Date('2031-06-05T20:50:00Z')
const afterMidnight = new Date('2031-06-05T21:10:00Z')
const context = (now = beforeMidnight) => ({
  pool, timeZone: 'Europe/Moscow', now, clientId: randomUUID(), source: 'Проверка чтения карточек',
})

async function sectionChat(sectionId: string): Promise<ChatScope> {
  const chatId = randomUUID()
  await db(pool).insert(chats).values({ id: chatId, sectionId, title: 'Проверка чтения' })
  return { chatId, sectionId }
}

function describe(scope: ChatScope, args: { sectionId?: string, values?: boolean }, now = beforeMidnight) {
  return callTool({ name: 'describeWidgets', id: 'read', arguments: JSON.stringify(args) }, { ...context(now), scope })
}

it('читает число карточки на момент хода и повторно считает после записи', async () => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Замеры', ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Измерения длины', ref: 'table' },
    { op: 'addField', collectionId: '$table', name: 'Длина', type: 'decimal', unit: 'м', ref: 'length' },
    { op: 'addField', collectionId: '$table', name: 'Дата', type: 'date', ref: 'day' },
    { op: 'createRecord', collectionId: '$table', values: { $length: '20' }, ref: 'base' },
    { op: 'createRecord', collectionId: '$table', values: { $length: '3', $day: '2031-06-05' } },
    { op: 'createRecord', collectionId: '$table', values: { $length: '5', $day: '2031-06-06' } },
  ], context())
  const sectionId = refs.s!
  const scope = await sectionChat(sectionId)
  const commands = [{
    op: 'create', sectionId, title: 'Остаток длины', template: 'number', bindings: {
      value: {
        kind: 'formula',
        inputs: {
          'Доступная длина': { kind: 'record', collectionId: refs.table, recordId: refs.base, fieldId: refs.length },
          'За день': { kind: 'query', key: 'total', query: {
            collectionId: refs.table,
            filters: [{ field: { fieldId: refs.day }, op: 'inDateRange', value: { kind: 'today' } }],
            aggregates: [{ op: 'sum', key: 'total', field: { fieldId: refs.length } }],
          } },
        },
        formula: { op: 'subtract', left: { op: 'input', name: 'Доступная длина' }, right: { op: 'input', name: 'За день' } },
      },
    },
  }]
  await callTool({ name: 'changeWidgets', id: 'create', arguments: JSON.stringify({ commands }) }, { ...context(), scope })
  const widgets = await listWidgets({ ...context(), sectionId })
  const [widget] = widgets
  expect(await describe(scope, {})).toEqual({ changed: false, result: { widgets, templates: [], guide: widgetGuide } })

  const [item] = (await readOverview({ ...context(), sectionId, scope })).items
  const cell = widgetCell(item!, 'value')!
  expect(cell.value).toBe('17')
  const first = await describe(scope, { values: true })
  expect(first).toEqual({ changed: false, result: { widgets: [{
    id: widget!.id, sectionId, title: widget!.title, version: widget!.version,
    values: { value: { value: cell.value, type: cell.column.type, unit: 'м' } }, errors: {},
  }] } })
  expect(await describe(home, { sectionId, values: true })).toEqual(first)
  expect(await describe(scope, { values: true }, afterMidnight)).toMatchObject({
    result: { widgets: [{ values: { value: { value: '15' } } }] },
  })

  await applyPlan([{ op: 'updateRecord', collectionId: refs.table, recordId: refs.base, expectedVersion: 1,
    values: { [refs.length!]: '25' } }], context(afterMidnight))
  expect(await describe(scope, { values: true }, afterMidnight)).toMatchObject({
    result: { widgets: [{ values: { value: { value: '20' } } }] },
  })
})

it('сохраняет область доступа при чтении значений', async () => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Киноархив', ref: 'local' },
    { op: 'createSection', name: 'Репертуар', ref: 'foreign' },
    { op: 'createCollection', sectionId: '$foreign', name: 'Фильмы', ref: 'table' },
    { op: 'createRecord', collectionId: '$table', values: {} },
  ], context())
  const sectionId = refs.local!
  const scope = await sectionChat(sectionId)
  const { refs: { chart } } = await saveChart({ sectionId, title: 'Свод', type: 'number',
    query: { collectionId: refs.table, aggregates: [{ op: 'count', key: 'total' }] } }, context())
  expect((await readOverview({ ...context(), sectionId })).items).toMatchObject([
    { id: chart, data: { data: { rows: [{ total: expect.anything() }] } } },
  ])
  expect(await describe(scope, { values: true })).toEqual({ changed: false, result: { widgets: [] } })
  await expect(describe(scope, { sectionId: refs.foreign!, values: true })).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
  await expect(describe(home, { values: true })).rejects.toMatchObject({ code: 'VALIDATION' })
  expect(await describe(home, { sectionId, values: true })).toEqual({
    changed: false,
    result: { widgets: [{ id: chart, sectionId, title: 'Свод', version: 1, values: {}, errors: { data: expect.any(String) } }] },
  })
})

it('направляет расчёт для одной карточки в её привязку', () => {
  for (const area of ['home', 'section'] as const) {
    expect(instructions[area]).toContain('bindings с kind:formula без новых столбцов и ссылок')
  }
  expect(widgetGuide.slots.join('\n')).toMatch(/Столбец нужен для результата по каждой строке, отбора, сортировки или другого расчёта/)
  expect(widgetGuide.commands.join('\n')).toMatch(/edit только bindings.*текущую версию/)
  expect(widgetGuide.patches.join('\n')).toMatch(/Для подписи из данных используй slot/)
})
