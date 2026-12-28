import { formatCell } from '../../shared/format'
import { formulaFields } from '../../shared/formula'
import type { QueryColumn, QueryResult } from '../../shared/model'
import { querySchema, type Query } from '../../shared/query'
import { widgetBlocks, type WidgetBinding, type WidgetMeta, type WidgetSource, type WidgetView } from '../../shared/widgets'
import type { Tx } from '../db'
import { getCollection, listFields } from './catalog'
import { EngineError, parse } from './errors'
import { executeQuery } from './query'
import { executeQueryBatch } from './query/batch'
import { computedQuery } from './query/computed'
import { ChatAccess, isScopeViolation } from './scope'
import { checkWidgetBlocks } from './widget-data/blocks'
import { fillCardHistory } from './widget-data/history'
import { fillListLabels } from './widget-data/list-labels'
import { recentListQuery } from './widget-data/recent'

type Calendar = Parameters<typeof executeQuery>[2]
type ValidationMode = boolean | 'restore'
type Field = Awaited<ReturnType<typeof listFields>>[number]
type RecordBinding = Extract<WidgetBinding, { kind: 'record' }>
type QuerySlot = { view: WidgetView, name: string, key?: string }
type RecordSlot = { view: WidgetView, name: string, binding: RecordBinding, access: ChatAccess }

function querySource({ collectionId, filters, sinceLast, recordIds, excludeMarked, excludeMarkers, timeline, movements }: WidgetSource): WidgetSource {
  return { collectionId, filters, ...(sinceLast && { sinceLast }), ...(recordIds && { recordIds }),
    ...(timeline && { timeline }), ...(movements !== undefined && { movements }),
    ...(excludeMarked !== undefined && { excludeMarked }), ...(excludeMarkers !== undefined && { excludeMarkers }) }
}

function recordSource(binding: RecordBinding, fields: Map<string, Field>): WidgetSource {
  const found = new Map<string, WidgetSource>()
  const visited = new Set<string>()
  let indirect = false
  function collect(fieldId: string) {
    if (visited.has(fieldId)) return
    visited.add(fieldId)
    const definition = fields.get(fieldId)?.computed
    if (!definition) return
    if ('op' in definition) {
      for (const ref of formulaFields(definition)) {
        if (ref.via) indirect = true
        else collect(ref.fieldId)
      }
    }
    else {
      const source = querySource(computedQuery(definition, [binding.recordId]))
      found.set(JSON.stringify(source), source)
    }
  }
  if (binding.fieldId) collect(binding.fieldId)
  // Однозначный свод открывает участвующие записи, арифметика из разных
  // источников открывает строку с вычисляемым столбцом.
  if (!indirect && found.size === 1) return found.values().next().value!
  return { collectionId: binding.collectionId, recordIds: [binding.recordId], filters: [] }
}

function setSlotError(view: WidgetView, name: string, error: unknown, validate: ValidationMode) {
  if (!(error instanceof EngineError) || !['VALIDATION', 'NOT_FOUND', 'SCOPE_VIOLATION', 'INVALID_AGGREGATE', 'MIXED_CURRENCIES'].includes(error.code)) {
    throw error
  }
  if (validate) {
    if (isScopeViolation(error)) {
      error.details.slot = name
      throw error
    }
    throw new EngineError(error.code, `Виджет «${view.title}», привязка «${name}». ${error.message}`, {
      ...error.details, slot: name,
    })
  }
  view.errors[name] = error.message
}

async function loadRecordSlots(tx: Tx, slots: RecordSlot[], calendar: Calendar, validate: ValidationMode) {
  const { access, binding: { collectionId } } = slots[0]!
  await access.collection(collectionId)
  const source = calendar.page?.tables.get(collectionId)
  const collection = source?.meta ?? await getCollection(tx, collectionId)
  const fields = source?.fields ?? new Map((await listFields(tx, collectionId)).map(field => [field.id, field]))
  const selected = new Set<string>()
  const valid: { slot: RecordSlot, fieldId: string | null }[] = []
  for (const slot of slots) {
    const fieldId = slot.binding.fieldId ?? collection.titleFieldId
    try {
      if (fieldId) {
        if (!fields.has(fieldId)) {
          throw new EngineError('NOT_FOUND', 'Выберите действующий столбец указанной таблицы.', { collectionId, fieldId })
        }
        await access.field(fieldId)
        selected.add(fieldId)
      }
      valid.push({ slot, fieldId })
    }
    catch (error) { setSlotError(slot.view, slot.name, error, validate) }
  }
  if (!valid.length) return

  const recordIds = [...new Set(valid.map(({ slot }) => slot.binding.recordId))]
  const result = await executeQuery(tx, {
    collectionId, recordIds, select: [...selected].map(fieldId => ({ key: fieldId, field: { fieldId } })),
    filters: [], groupBy: [], aggregates: [], ratios: [], orderBy: [], limit: recordIds.length,
  }, calendar, access)
  const rows = new Map(result.rows.map(row => [row.id, row]))
  const columns = new Map(result.columns.map(column => [column.key, column]))
  for (const { slot: { binding, view, name }, fieldId } of valid) {
    const row = rows.get(binding.recordId)
    // При отмене изменения виджета удалённая запись остаётся пустой привязкой.
    if (!row && validate === true) {
      setSlotError(view, name, new EngineError('NOT_FOUND', 'Запись не найдена в указанной таблице или удалена.', {
        collectionId, recordId: binding.recordId,
      }), validate)
    }
    const field = fieldId ? columns.get(fieldId) : undefined
    let value = field && row ? row[field.key] ?? null : null
    const column: QueryColumn = field && binding.fieldId ? { ...field, key: 'value' } : { key: 'value', type: 'text' }
    if (!binding.fieldId) {
      value = field && value != null && value !== '' ? formatCell(value, field, calendar.timeZone) : 'Без названия'
    }
    view.data[name] = { columns: [column], rows: row ? [{ value }] : [] }
    view.sources[name] = recordSource(binding, fields)
  }
}

export async function resolveWidgetData(
  tx: Tx, items: WidgetMeta[], calendar: Calendar, access?: ChatAccess, validate: ValidationMode = false,
): Promise<WidgetView[]> {
  const views: WidgetView[] = items.map(item => ({
    ...item, data: Object.create(null), sources: Object.create(null), errors: Object.create(null),
  }))
  const localAccess = new Map<string, ChatAccess>()
  const records = new Map<string, RecordSlot[]>()
  const queries = new Map<string, { query: Query, access: ChatAccess, slots: QuerySlot[] }>()
  const eventDates = new Map<string, string | undefined>()
  function ownerChartSlot(view: WidgetView) {
    // Только пользователь может просматривать и восстанавливать уже сохранённые
    // графики с внешним источником. Новые привязки проверяем в границах раздела.
    if (validate !== true && access === undefined && view.version > 0 && view.root.kind === 'chart') return view.root.slot
  }
  for (const view of views) {
    let local = localAccess.get(view.sectionId)
    if (!local) {
      local = access?.publishedIn(view.sectionId) ?? new ChatAccess(tx, '', view.sectionId)
      if (calendar.page) local.preload(calendar.page.catalog)
      localAccess.set(view.sectionId, local)
    }
    const blocks = widgetBlocks(view.root)
    const listSlots = new Set(blocks.filter(block => block.kind === 'list').map(block => block.slot))
    const datasetSlots = new Set(blocks
      .filter(block => block.kind === 'list' || block.kind === 'sparkline' || block.kind === 'chart')
      .map(block => block.slot))
    for (const [name, binding] of Object.entries(view.bindings)) {
      if (binding.kind === 'record') {
        if (datasetSlots.has(name)) {
          setSlotError(view, name, new EngineError('VALIDATION', 'Для списка или графика задайте источник с kind:query.'), validate)
          continue
        }
        const key = `${view.sectionId}/${binding.collectionId}`
        const slots = records.get(key) ?? []
        slots.push({ view, name, binding, access: local })
        records.set(key, slots)
        continue
      }
      try {
        // На Главной всё дерево уже разобрано widgetDefinitionSchema вместе с запросами.
        const saved = calendar.page ? binding.query : parse(querySchema, binding.query)
        const query = !validate && listSlots.has(name) ? await recentListQuery(tx, saved, calendar, local, eventDates) : saved
        const key = `${view.sectionId}/${JSON.stringify(query)}`
        const item = queries.get(key) ?? { query, access: local, slots: [] as QuerySlot[] }
        item.slots.push({ view, name, key: binding.key })
        queries.set(key, item)
      }
      catch (error) { setSlotError(view, name, error, validate) }
    }
  }

  const requests = [...queries.values()]
  const batch = calendar.page ? await executeQueryBatch(tx, calendar, requests) : undefined
  for (const [index, { query, access: local, slots }] of requests.entries()) {
    let result: QueryResult
    try {
      const loaded = batch?.[index] ?? await executeQuery(tx, query, calendar, local, { splitCurrencies: true })
      if (loaded instanceof EngineError) throw loaded
      result = loaded
    }
    catch (error) {
      const allowed = slots.filter(({ view, name }) => isScopeViolation(error) && ownerChartSlot(view) === name)
      for (const slot of slots) {
        if (!allowed.includes(slot)) setSlotError(slot.view, slot.name, error, validate)
      }
      if (!allowed.length) continue
      try { result = await executeQuery(tx, query, calendar, undefined, { splitCurrencies: true }) }
      catch (fallbackError) {
        for (const { view, name } of allowed) setSlotError(view, name, fallbackError, validate)
        continue
      }
    }
    for (const { view, name, key } of slots) {
      if (view.errors[name]) continue
      if (key && !result.columns.some(column => column.key === key)) {
        setSlotError(view, name, new EngineError('VALIDATION', `Укажите ключ столбца, который возвращает запрос. Ключ «${key}» отсутствует.`), validate)
        continue
      }
      view.data[name] = result
      const current = !query.timeline && (query.groupBy.length || query.aggregates.length) && calendar.clocks.has(query.collectionId)
      view.sources[name] = querySource(current ? { ...query, timeline: 'current' } : query)
    }
  }
  for (const slots of records.values()) {
    try { await loadRecordSlots(tx, slots, calendar, validate) }
    catch (error) {
      if (validate && error instanceof EngineError && error.details.slot) throw error
      for (const { view, name } of slots) setSlotError(view, name, error, validate)
    }
  }
  if (!validate) await fillListLabels(tx, views, calendar, localAccess)
  for (const view of views) {
    checkWidgetBlocks(view, (slot, error) => setSlotError(view, slot, error, validate), {
      layoutTimeZone: validate === true ? calendar.timeZone : undefined,
      allowEmptyChart: ownerChartSlot(view) !== undefined,
    })
  }
  if (!validate) await fillCardHistory(tx, views, calendar, localAccess)
  return views
}
