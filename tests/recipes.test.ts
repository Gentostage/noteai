import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { expect, it } from 'vitest'
import { describeEntry } from '../server/assistant/change-details'
import type { History } from '../server/assistant/change-history'
import { summarizeStep } from '../server/assistant/feed'
import { instructions } from '../server/assistant/prompt'
import { areaSpecs, callTool, compactCatalog, specs } from '../server/assistant/tools'

const pool = {} as Pool
const chatId = randomUUID()
const sectionId = randomUUID()
const collectionId = randomUUID()
const dateFieldId = randomUUID()
const table = {
  id: collectionId, sectionId, name: 'Занятия', position: 1, archived: false,
  version: 1, titleFieldId: null, excludeFromTotalsFieldId: null, event: null, columns: null,
}

it('показывает новые механики модели и держит постоянную часть меньше прежней', () => {
  const schemas = JSON.stringify(specs)
  for (const [area, limit] of [['home', 35_148], ['section', 35_148], ['planner', 8000], ['notes', 8000], ['boards', 8000]] as const) {
    const ordinary = areaSpecs[area].filter(({ name }) => name !== 'readHelp')
    expect(Buffer.byteLength(instructions[area]) + Buffer.byteLength(JSON.stringify(ordinary))).toBeLessThan(limit)
  }
  expect(schemas).not.toContain('"topic"')
  for (const { parameters } of specs) {
    const refs = [...JSON.stringify(parameters).matchAll(/"\$ref":"#\/definitions\/([^"]+)"/g)]
    for (const [, ref] of refs) expect(Object.hasOwn(parameters.definitions ?? {}, ref!)).toBe(true)
  }
  expect(specs.map(({ name }) => name)).toContain('readRecipe')
  expect(schemas).toContain('"setEvent"')
  expect(schemas).toContain('"setRollupScope"')
  const query = specs.find(({ name }) => name === 'runQuery')
  expect(query?.parameters).toMatchObject({ properties: { timeline: expect.any(Object), movements: expect.any(Object) } })
})

it('даёт чату раздела управление столбцами и цветом в пределах 600 байт, отборы остаются на экране', () => {
  const before = { home: 34_865, section: 34_136 }
  for (const area of ['home', 'section'] as const) {
    const tools = JSON.stringify(areaSpecs[area])
    expect(tools.includes('"setColumns"')).toBe(area === 'section')
    expect(tools.includes('"setOptionColor"')).toBe(area === 'section')
    expect(tools).not.toContain('"saveTableFilter"')
    expect(tools).not.toContain('"archiveTableFilter"')
    expect(Buffer.byteLength(instructions[area]) + Buffer.byteLength(tools)).toBeLessThanOrEqual(before[area] + 600)
  }
})

it('добавляет справку во все области с приростом постоянной части до 350 байт', () => {
  for (const tools of Object.values(areaSpecs)) {
    const ordinary = tools.filter(({ name }) => name !== 'readHelp')
    expect(tools.length - ordinary.length).toBe(1)
    expect(Buffer.byteLength(JSON.stringify(tools)) - Buffer.byteLength(JSON.stringify(ordinary))).toBeLessThanOrEqual(350)
  }
})

it('добавляет теги, срок и архив только Главной и доскам, не более 600 байт', () => {
  const before = { home: 34_860, section: 34_482, planner: 8203, notes: 7593, boards: 7648 }
  for (const key of Object.keys(before) as (keyof typeof before)[]) {
    const boards = key === 'home' || key === 'boards'
    const tools = JSON.stringify(areaSpecs[key])
    expect(tools.includes('"shelve"')).toBe(boards)
    expect(Buffer.byteLength(instructions[key]) + Buffer.byteLength(tools)).toBeLessThanOrEqual(before[key] + (boards ? 600 : 0))
  }
})

it.each(['money', 'debt', 'stock', 'subscription', 'goal', 'routine'])('рецепт %s недоступен на Главной и в разделе', async (topic) => {
  const call = { id: 'recipe', name: 'readRecipe', arguments: JSON.stringify({ topic }) }
  const context = { pool, clientId: 'recipe', source: 'Прочитай рецепт', now: new Date() }
  for (const id of [null, sectionId]) {
    await expect(callTool(call, { ...context, scope: { chatId, sectionId: id } })).rejects.toMatchObject({ code: 'VALIDATION' })
  }
})

it('не ослабляет проверку события при краткой схеме для модели', async () => {
  const commands = [{ op: 'setEvent', collectionId, event: { parts: { fieldIds: ['не ID'] } } }]
  await expect(callTool({ id: 'event', name: 'applyPlan', arguments: JSON.stringify({ commands }) }, {
    pool, clientId: 'event', source: 'Настрой событие', now: new Date(), scope: { chatId, sectionId },
  })).rejects.toMatchObject({ code: 'VALIDATION' })
})

it('сохраняет настройку события в кратком каталоге и называет дату в журнале', () => {
  const after = { ...table, event: { dateFieldId } }
  expect(compactCatalog({
    schemaVersion: 1, sections: [], collections: [after], fields: [], options: [], relations: [],
  }).collections[0]?.event).toEqual({ dateFieldId })
  const history: History = {
    field: () => undefined, lookup: () => undefined, name: id => id === dateFieldId ? 'Дата занятия' : undefined,
  }
  expect(describeEntry({
    kind: 'collection', before: table, after, parentId: null, groupPosition: 1, position: 1, undoOf: null, undone: false,
  }, history, 'UTC')).toEqual([{ label: 'Настроил события в «Занятия»', value: 'Дата «Дата занятия»' }])
})

it('показывает понятную подпись для ошибки настройки свода', async () => {
  const result = await summarizeStep(pool, chatId, {
    name: 'applyPlan', ok: false, result: { error: { code: 'VALIDATION', details: { op: 'setRollupScope' } } },
  }, 'UTC')
  expect(result).toEqual({ ok: false, label: 'Не удалось изменить условия свода' })
})
