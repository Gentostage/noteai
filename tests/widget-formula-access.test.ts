import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { expect, it, vi } from 'vitest'
import { querySchema, type Query } from '../shared/query'
import type { WidgetFormulaBinding, WidgetInput } from '../shared/widgets'
import { db } from '../server/db'
import { chats, widgets } from '../server/db/schema'
import { applyPlan, changeWidgets, listWidgets, undoGroup } from '../server/engine'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const context = () => ({ pool, source: 'Проверка виджета', clientId: randomUUID() })

async function setup(name: string) {
  const { refs } = await applyPlan([
    { op: 'createSection', name, ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Шаблоны', ref: 'table' },
    { op: 'addField', collectionId: '$table', name: 'Размер', type: 'integer', ref: 'amount' },
    { op: 'createCollection', sectionId: '$section', name: 'Замеры', ref: 'details' },
    { op: 'addField', collectionId: '$details', name: 'Дата', type: 'date', ref: 'date' },
    { op: 'addField', collectionId: '$details', name: 'Шаблон', type: 'link', targetCollectionId: '$table', ref: 'link' },
    { op: 'setEvent', collectionId: '$details', event: { dateFieldId: '$date' } },
    { op: 'createRecord', collectionId: '$table', values: { $amount: 3 }, ref: 'first' },
    { op: 'createRecord', collectionId: '$table', values: { $amount: 7 }, ref: 'second' },
    { op: 'createRecord', collectionId: '$table', values: { $amount: 11 }, ref: 'third' },
  ], context())
  return refs as Record<'section' | 'table' | 'details' | 'amount' | 'date' | 'link' | 'first' | 'second' | 'third', string>
}

function record(collectionId: string, recordId: string, fieldId: string): WidgetInput {
  return { kind: 'record', collectionId, recordId, fieldId }
}

function count(collectionId: string, options: Partial<Query> = {}): WidgetInput {
  return { kind: 'query', query: querySchema.parse({ collectionId, aggregates: [{ op: 'count', key: 'total' }], ...options }) }
}

function calculate(input: WidgetInput): WidgetFormulaBinding {
  return { kind: 'formula', inputs: { input }, formula: { op: 'input', name: 'input' } }
}

function create(sectionId: string, value: WidgetFormulaBinding) {
  return { op: 'create', sectionId, title: 'Показатель', template: 'number', bindings: { value } }
}

it('проверяет раздел у каждого входа и скрывает недоступный виджет из списка чата', async () => {
  const local = await setup('Сборка')
  const foreign = await setup('Проекции')
  const chatId = randomUUID()
  await db(pool).insert(chats).values({ id: chatId, title: 'Настройка', sectionId: local.section })
  const scope = { chatId, sectionId: local.section }
  const denied = [
    record(foreign.table, foreign.first, foreign.amount),
    record(local.table, foreign.first, local.amount),
    record(local.table, local.first, foreign.amount),
    count(foreign.details),
    count(local.table, { recordIds: [foreign.first] }),
    count(local.details, { filters: [{ field: { fieldId: local.link }, op: 'eq', value: foreign.first }] }),
  ]
  for (const input of denied) {
    await expect(changeWidgets([create(local.section, calculate(input))], { ...context(), scope }))
      .rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
  }
  const command = create(local.section, calculate(record(local.table, local.first, local.amount)))
  const receipt = await changeWidgets([command], { ...context(), scope })
  await db(pool).update(widgets).set({ bindings: { value: calculate(count(foreign.table)) } }).where(eq(widgets.id, receipt.refs.widget!))
  expect(await listWidgets({ pool, sectionId: local.section, scope })).toEqual([])
})

it('повторяет квитанцию, проверяет версию, отменяет правку и копирует вложенные записи и фильтры', async () => {
  const { section, table, details, amount, date, link, first, second } = await setup('Калибровка')
  const chatId = randomUUID()
  await db(pool).insert(chats).values({ id: chatId, title: 'Настройка', sectionId: section })
  const ctx = { ...context(), scope: { chatId, sectionId: section }, onCommit: vi.fn() }
  function definition(id: string): WidgetFormulaBinding {
    return {
      kind: 'formula',
      inputs: {
        direct: record(table, id, amount),
        selected: count(table, { recordIds: [id] }),
        filtered: count(details, {
          filters: [{ field: { fieldId: link }, op: 'in', value: [id === first ? id.toUpperCase() : id] }],
          sinceLast: { dateFieldId: date, partitionFieldId: link, markerFieldId: link, markerValue: id },
        }),
      },
      formula: {
        op: 'add', left: { op: 'input', name: 'direct' },
        right: { op: 'add', left: { op: 'input', name: 'selected' }, right: { op: 'input', name: 'filtered' } },
      },
    }
  }
  const command = create(section, definition(first))
  const receipt = await changeWidgets([command], ctx)
  expect(await changeWidgets([command], ctx)).toEqual(receipt)
  expect(ctx.onCommit).toHaveBeenCalledTimes(1)
  expect(await listWidgets({ pool, sectionId: section })).toHaveLength(1)

  const target = { sectionId: section, widgetId: receipt.refs.widget, expectedVersion: 1 }
  const changed = await changeWidgets([{
    ...target, op: 'edit', bindings: { value: calculate(record(table, second, amount)) },
  }], context())
  await expect(changeWidgets([{ ...target, op: 'edit', title: 'Другое число' }], context()))
    .rejects.toMatchObject({ code: 'CONFLICT' })
  await undoGroup(changed.groupId, context())
  const copy = await changeWidgets([{
    ...target, expectedVersion: 3, op: 'copy', title: 'Второе число', recordId: second,
  }], context())
  expect(await listWidgets({ pool, sectionId: section })).toMatchObject([
    { id: target.widgetId, version: 3, bindings: { value: definition(first) } },
    { id: copy.refs.widget, version: 1, bindings: { value: definition(second) } },
  ])
})

it('защищает записи, столбцы, таблицы и роль события во входах расчёта', async () => {
  const { section, table, details, amount, link, first, second, third } = await setup('Измерения')
  const widget = await changeWidgets([create(section, {
    kind: 'formula',
    inputs: {
      direct: record(table, first, amount),
      selected: count(table, { recordIds: [second] }),
      filtered: count(details, { timeline: 'current', filters: [{ field: { fieldId: link }, op: 'eq', value: third.toUpperCase() }] }),
    },
    formula: {
      op: 'add', left: { op: 'input', name: 'direct' },
      right: { op: 'add', left: { op: 'input', name: 'selected' }, right: { op: 'input', name: 'filtered' } },
    },
  })], context())
  for (const command of [
    ...[first, second, third].map(recordId => ({ op: 'deleteRecord', collectionId: table, recordId })),
    { op: 'archiveField', fieldId: amount },
    { op: 'archiveField', fieldId: link },
    { op: 'archiveCollection', collectionId: details },
    { op: 'setEvent', collectionId: details, event: null },
  ]) {
    await expect(applyPlan([command], context())).rejects.toMatchObject({ code: 'DEPENDENCY' })
  }
  await undoGroup(widget.groupId, context())
  await applyPlan([...[first, second, third].map(recordId => ({ op: 'deleteRecord', collectionId: table, recordId })),
    { op: 'archiveField', fieldId: amount },
    { op: 'archiveCollection', collectionId: details },
  ], context())
})

it.each(['record', 'query'] as const)('отклоняет сохранение и отмену удаления расчёта с потерянной записью во входе %s', async (kind) => {
  const { section, table, details, amount, link, first } = await setup('Проверяемый вход ' + kind)
  const input = kind === 'record' ? record(table, first, amount)
    : count(details, { filters: [{ field: { fieldId: link }, op: 'ne', value: first }] })
  const command = create(section, calculate(input))
  const created = await changeWidgets([command], context())
  const removed = await changeWidgets([{
    op: 'remove', sectionId: section, widgetId: created.refs.widget, expectedVersion: 1,
  }], context())
  await applyPlan([{ op: 'deleteRecord', collectionId: table, recordId: first }], context())
  await expect(undoGroup(removed.groupId, context())).rejects.toMatchObject({ code: 'NOT_FOUND' })
  await expect(changeWidgets([command], context())).rejects.toMatchObject({ code: 'NOT_FOUND' })
  expect(await listWidgets({ pool, sectionId: section })).toEqual([])
})
