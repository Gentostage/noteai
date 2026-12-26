import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { expect, it } from 'vitest'
import { describeEntry } from '../server/assistant/change-details'
import type { History } from '../server/assistant/change-history'
import { summarizeStep } from '../server/assistant/feed'
import { callTool, specs } from '../server/assistant/tools'

const collectionId = randomUUID()
const sectionId = randomUUID()
const context = {
  pool: {} as Pool, clientId: 'recipe', source: 'Прочитай механику', now: new Date(),
  scope: { chatId: randomUUID(), sectionId },
}

it('показывает только техническую механику и отклоняет старый аргумент topic', async () => {
  const alone = await callTool({ id: 'guide', name: 'readRecipe', arguments: '{"mechanics":"obligations"}' }, context)
  await expect(callTool({ id: 'debt', name: 'readRecipe', arguments: '{"topic":"debt","mechanics":"obligations"}' }, context))
    .rejects.toMatchObject({ code: 'VALIDATION' })
  expect(alone).toEqual({ changed: false, result: { mechanics: 'obligations', guide: expect.stringContaining("op:'allocate'") } })
  expect(alone.result).toMatchObject({ guide: expect.stringContaining("op:'fulfill'") })
  const tracking = await callTool({ id: 'tracking', name: 'readRecipe', arguments: '{"mechanics":"tracking"}' }, context)
  expect(tracking).toMatchObject({ changed: false, result: { mechanics: 'tracking', guide: expect.stringContaining("op:'markValue'") } })
  await expect(callTool({ id: 'empty', name: 'readRecipe', arguments: '{}' }, context))
    .rejects.toMatchObject({ code: 'VALIDATION' })
})

it('показывает allocate и fulfill модели, проверяя полную серверную схему', async () => {
  const plan = JSON.stringify(specs.find(({ name }) => name === 'applyPlan')?.parameters)
  expect(plan).toContain('"allocate"')
  expect(plan).toContain('"fulfill"')
  expect(plan).toContain('"sourceId"')
  expect(plan).toContain('"remainderValues"')
  const commands = [{ op: 'fulfill', collectionId, recordId: randomUUID(), date: 'вчера' }]
  await expect(callTool({ id: 'fulfill', name: 'applyPlan', arguments: JSON.stringify({ commands }) }, context))
    .rejects.toMatchObject({ code: 'VALIDATION' })
  const allocation = [{ op: 'allocate', collectionId, sourceId: randomUUID(), targets: [{ recordId: 'название записи' }] }]
  await expect(callTool({ id: 'allocate', name: 'applyPlan', arguments: JSON.stringify({ commands: allocation }) }, context))
    .rejects.toMatchObject({ code: 'VALIDATION' })
})

it('называет изменённые настройки обязательства понятными подписями', () => {
  const before = {
    id: collectionId, sectionId, name: 'Будущие занятия', position: 1, archived: false,
    version: 1, titleFieldId: null, excludeFromTotalsFieldId: null, event: null,
  }
  const ids = {
    dateFieldId: randomUUID(), valueFieldId: randomUUID(), labelFieldId: randomUUID(),
    linkFieldId: randomUUID(), priorityFieldId: randomUUID(), sourceFieldId: randomUUID(),
  }
  const names = new Map<string, string>([
    [ids.dateFieldId, 'День'], [ids.valueFieldId, 'Минуты'], [ids.labelFieldId, 'Тема'],
    [ids.linkFieldId, 'Запланированное занятие'], [ids.priorityFieldId, 'Очередь'], [ids.sourceFieldId, 'Откуда выделено'],
  ])
  const history: History = {
    field: () => undefined, lookup: () => undefined, name: id => id ? names.get(id) : undefined,
  }
  const { dateFieldId, valueFieldId, labelFieldId, ...obligation } = ids
  const after = { ...before, version: 2, event: { dateFieldId, valueFieldId, labelFieldId, obligation } }
  expect(describeEntry({
    kind: 'collection', before, after, parentId: null, groupPosition: 1, position: 1, undoOf: null, undone: false,
  }, history, 'UTC')).toEqual([{
    label: 'Настроил обязательства в «Будущие занятия»',
    value: 'Срок «День» · Норма «Минуты» · Подпись «Тема» · Связь с исполнением «Запланированное занятие» · Приоритет «Очередь» · Источник выделения «Откуда выделено»',
  }])
})

it.each([
  ['allocate', 'Не удалось распределить величину'],
  ['fulfill', 'Не удалось подтвердить исполнение'],
])('подписывает отказ %s в ходе чата', async (op, label) => {
  const result = await summarizeStep(context.pool, randomUUID(), {
    name: 'applyPlan', ok: false, result: { error: { code: 'VALIDATION', details: { op } } },
  }, 'UTC')
  expect(result).toEqual({ ok: false, label })
})
