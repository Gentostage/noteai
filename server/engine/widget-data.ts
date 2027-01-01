import { formatCell } from '../../shared/format'
import { formulaFields } from '../../shared/formula'
import type { QueryColumn, QueryResult } from '../../shared/model'
import { querySchema, type Query } from '../../shared/query'
import { canCompareNumber, widgetBlocks, type WidgetInput, type WidgetMeta, type WidgetSource, type WidgetView } from '../../shared/widgets'
import type { Tx } from '../db'
import { getCollection, listFields } from './catalog'
import { EngineError, parse } from './errors'
import { eventCatalog } from './obligation-query'
import { executeQuery } from './query'
import { executeQueryBatch } from './query/batch'
import { computedQuery } from './query/computed'
import { ChatAccess, isScopeViolation } from './scope'
import { checkWidgetBlocks } from './widget-data/blocks'
import { calculateWidgetFormulas, compileWidgetFormula, type FormulaSlot, type WidgetFormulaPlan } from './widget-data/formula'
import { fillCardHistory } from './widget-data/history'
import { fillListLabels } from './widget-data/list-labels'
import { fillNumberDetails, numberQuery } from './widget-data/number'
import { numberPlan, type NumberPlan } from './widget-settings'
import { recentListQuery } from './widget-data/recent'

type Calendar = Parameters<typeof executeQuery>[2]
type ValidationMode = boolean | 'restore'
type Field = Awaited<ReturnType<typeof listFields>>[number]
type RecordBinding = Extract<WidgetInput, { kind: 'record' }>
type Slot = { view: WidgetView, name: string, formula?: FormulaSlot }
type QuerySlot = Slot & { key?: string }
type RecordSlot = Slot & { binding: RecordBinding, access: ChatAccess }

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

function setSlotError({ view, name, formula }: Slot, error: unknown, validate: ValidationMode) {
  if (!(error instanceof EngineError) || !['VALIDATION', 'NOT_FOUND', 'SCOPE_VIOLATION', 'INVALID_AGGREGATE', 'MIXED_CURRENCIES'].includes(error.code)) {
    throw error
  }
  const slot = formula?.slot ?? name
  const message = formula ? `Вход «${name}». ${error.message}` : error.message
  if (validate) {
    if (isScopeViolation(error)) {
      error.details.slot = slot
      throw error
    }
    throw new EngineError(error.code, `Виджет «${view.title}», привязка «${slot}». ${message}`, {
      ...error.details, slot, ...(formula && { input: name }),
    }, error.validationReason)
  }
  view.errors[slot] = message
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
        await access.field(fieldId)
        if (!fields.has(fieldId)) {
          throw new EngineError('NOT_FOUND', 'Выберите действующий столбец указанной таблицы.', { collectionId, fieldId })
        }
        selected.add(fieldId)
      }
      valid.push({ slot, fieldId })
    }
    catch (error) { setSlotError(slot, error, validate) }
  }
  if (!valid.length) return

  const title = collection.titleFieldId
  if (!validate && title && fields.has(title) && slots.some(slot => slot.formula)) {
    await access.field(title)
    selected.add(title)
  }
  const recordIds = [...new Set(valid.map(({ slot }) => slot.binding.recordId))]
  const result = await executeQuery(tx, {
    collectionId, recordIds, select: [...selected].map(fieldId => ({ key: fieldId, field: { fieldId } })),
    filters: [], groupBy: [], aggregates: [], ratios: [], orderBy: [], limit: recordIds.length,
  }, calendar, access)
  const rows = new Map(result.rows.map(row => [row.id, row]))
  const columns = new Map(result.columns.map(column => [column.key, column]))
  for (const { slot, fieldId } of valid) {
    const { binding, view, name, formula } = slot
    const row = rows.get(binding.recordId)
    // При отмене изменения виджета удалённая запись остаётся пустой привязкой.
    if (!row && (validate === true || formula)) {
      setSlotError(slot, new EngineError('NOT_FOUND', 'Запись не найдена в указанной таблице или удалена.', {
        collectionId, recordId: binding.recordId,
      }), validate)
    }
    const field = fieldId ? columns.get(fieldId) : undefined
    let value = field && row ? row[field.key] ?? null : null
    const column: QueryColumn = field && binding.fieldId ? { ...field, key: 'value' } : { key: 'value', type: 'text' }
    if (!binding.fieldId) {
      value = field && value != null && value !== '' ? formatCell(value, field, calendar.timeZone) : 'Без названия'
    }
    const target = formula ?? view
    target.data[name] = { columns: [column], rows: row ? [{ value }] : [] }
    target.sources[name] = recordSource(binding, fields)
    if (formula && fieldId) {
      const field = fields.get(fieldId)!
      const computed = field.computed
      if (computed && 'aggregate' in computed && computed.aggregate === 'count') formula.counts.add(name)
      const label = title && row && row[title] != null && row[title] !== '' && columns.has(title)
        ? formatCell(row[title], columns.get(title)!, calendar.timeZone) : name
      formula.labels.set(name, { label, field: field.name })
    }
  }
}

export async function preloadWidgetPage(tx: Tx, items: WidgetMeta[], calendar: Calendar) {
  if (!calendar.page && items.some(item => Object.values(item.bindings).some(b => b.kind === 'formula')
    || widgetBlocks(item.root).some(b => b.kind === 'value' && item.bindings[b.slot]?.kind === 'query'))) {
    // Как на Главной, загружаем метаданные для всех входов за один раз.
    const tables = await eventCatalog(tx, [...new Set(items.map(item => item.sectionId))])
    const all = [...tables.values()]
    const catalog = { collections: all.map(t => t.meta), fields: all.flatMap(t => [...t.fields.values()]) }
    calendar.page = { tables, catalog }
  }
  return calendar.page
}

export async function resolveWidgetData(
  tx: Tx, items: WidgetMeta[], calendar: Calendar, access?: ChatAccess, validate: ValidationMode = false,
): Promise<WidgetView[]> {
  const views: WidgetView[] = items.map(item => ({
    ...item, data: Object.create(null), sources: Object.create(null), errors: Object.create(null),
  }))
  const parsed = !!calendar.page
  // Каталог живёт в пределах одного снимка данных. Часы обновления общие для всей страницы.
  const eventDates = new Map<string, string | undefined>()
  calendar = { ...calendar, eventDates }
  await preloadWidgetPage(tx, items, calendar)
  const formulas: FormulaSlot[] = []
  const numbers = new Map<WidgetView, NumberPlan>()
  const localAccess = new Map<string, ChatAccess>()
  for (const [sectionId, group] of Map.groupBy(items, item => item.sectionId)) {
    const local = access?.publishedIn(sectionId) ?? new ChatAccess(tx, '', sectionId)
    if (calendar.page) {
      local.preload(calendar.page.catalog)
      await local.preloadWidgetReferences(group)
    }
    localAccess.set(sectionId, local)
  }
  const records = new Map<string, RecordSlot[]>()
  const queries = new Map<string, { query: Query, access: ChatAccess, slots: QuerySlot[] }>()
  function ownerChartSlot(view: WidgetView) {
    // Только пользователь может просматривать и восстанавливать уже сохранённые
    // графики с внешним источником. Новые привязки проверяем в границах раздела.
    if (validate !== true && access === undefined && view.version > 0 && view.root.kind === 'chart') return view.root.slot
  }
  for (const view of views) {
    const local = localAccess.get(view.sectionId)!
    const blocks = widgetBlocks(view.root)
    const number = calendar.page && numberPlan(view, calendar.page.tables)
    if (number) numbers.set(view, number)
    if (!validate) view.settings = { color: !blocks.some(b => b.kind === 'chart'), ...(number && { number: number.number }) }
    if (validate === true) {
      for (const block of blocks) {
        if (block.kind !== 'value') continue
        if (block.comparison && (!number || !canCompareNumber(number.number))) {
          throw new EngineError('VALIDATION', 'Для сравнения выберите одно число за период или последний день с данными.',
            {}, 'commands[], для сравнения нужно одно число за период или последний день')
        }
        if (block.view && block.view !== 'number' && !number?.date) {
          throw new EngineError('VALIDATION', 'Для линии или столбиков нужно одно число и однозначная дата.',
            {}, 'commands[], для графика нужны одно число и однозначная дата')
        }
      }
    }
    const listSlots = new Set(blocks.filter(block => block.kind === 'list').map(block => block.slot))
    const datasetSlots = new Set(blocks
      .filter(block => block.kind === 'list' || block.kind === 'sparkline' || block.kind === 'chart')
      .map(block => block.slot))
    for (const [slot, binding] of Object.entries(view.bindings)) {
      if (binding.kind !== 'query' && datasetSlots.has(slot)) {
        setSlotError({ view, name: slot }, new EngineError('VALIDATION', 'Для списка или графика задайте источник с kind:query.',
          {}, 'commands[].bindings, для списка или графика нужен запрос'), validate)
        continue
      }
      const formula: FormulaSlot | undefined = binding.kind === 'formula' ? {
        view, slot, binding, data: Object.create(null), sources: Object.create(null), counts: new Set(), labels: new Map(),
      } : undefined
      if (formula) formulas.push(formula)
      const inputs = binding.kind === 'formula' ? binding.inputs : { [slot]: binding }
      for (const [name, input] of Object.entries(inputs)) {
        if (input.kind === 'record') {
          const key = `${view.sectionId}/${input.collectionId}`
          const slots = records.get(key) ?? []
          slots.push({ view, name, formula, binding: input, access: local })
          records.set(key, slots)
          continue
        }
        try {
          // На Главной всё дерево уже разобрано widgetDefinitionSchema вместе с запросами.
          const saved = parsed ? input.query : parse(querySchema, input.query)
          let query = saved
          if (!formula && number && (name === number.value.slot || name === number.line?.slot)) {
            query = numberQuery(number, saved, calendar, name === number.line?.slot)
          }
          else if (!validate && !formula && listSlots.has(name)) {
            query = await recentListQuery(tx, saved, calendar, local, eventDates)
          }
          const key = `${view.sectionId}/${JSON.stringify(query)}`
          const item = queries.get(key) ?? { query, access: local, slots: [] as QuerySlot[] }
          item.slots.push({ view, name, formula, key: input.key })
          queries.set(key, item)
        }
        catch (error) { setSlotError({ view, name, formula }, error, validate) }
      }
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
      const allowed = slots.filter(({ view, name, formula }) => !formula && isScopeViolation(error) && ownerChartSlot(view) === name)
      for (const slot of slots) {
        if (!allowed.includes(slot)) setSlotError(slot, error, validate)
      }
      if (!allowed.length) continue
      try { result = await executeQuery(tx, query, calendar, undefined, { splitCurrencies: true }) }
      catch (fallbackError) {
        for (const slot of allowed) setSlotError(slot, fallbackError, validate)
        continue
      }
    }
    for (const slot of slots) {
      const { view, name, key, formula } = slot
      if (view.errors[formula?.slot ?? name]) continue
      if (key && !result.columns.some(column => column.key === key)) {
        setSlotError(slot, new EngineError('VALIDATION', `Укажите ключ столбца, который возвращает запрос. Ключ «${key}» отсутствует.`,
          {}, 'commands[].bindings, ключ столбца отсутствует в результате запроса'), validate)
        continue
      }
      const target = formula ?? view
      target.data[name] = result
      // Часы у таблицы могут быть от другого графика с явной датой sinceLast.
      const date = calendar.page?.tables.get(query.collectionId)?.meta.event?.dateFieldId ?? eventDates.get(query.collectionId)
      const current = !query.timeline && (query.groupBy.length || query.aggregates.length) && date
      target.sources[name] = querySource(current ? { ...query, timeline: 'current' } : query)
    }
  }
  for (const slots of records.values()) {
    try { await loadRecordSlots(tx, slots, calendar, validate) }
    catch (error) {
      if (validate && error instanceof EngineError && error.details.slot) throw error
      for (const slot of slots) setSlotError(slot, error, validate)
    }
  }
  const plans: WidgetFormulaPlan[] = []
  for (const formula of formulas) {
    const { view, slot, binding, data, counts } = formula
    if (view.errors[slot]) continue
    try {
      const compiled = await compileWidgetFormula(binding, data, counts)
      // singleNumberCell выбирает основное число по типу до расчёта точек.
      view.data[slot] = { columns: [compiled.column], rows: [] }
      plans.push({ ...formula, ...compiled })
    }
    catch (error) { setSlotError({ view, name: slot }, error, validate) }
  }
  if (!validate) {
    await fillListLabels(tx, views, calendar, localAccess)
    await fillCardHistory(tx, views.filter(view => !numbers.get(view)?.value.view), calendar, localAccess, plans)
    await fillNumberDetails(tx, numbers, calendar, localAccess)
    for (const [view, plan] of numbers) {
      if (!plan.value.view && view.sparkline) plan.number.view = 'line'
    }
  }
  await calculateWidgetFormulas(tx, plans)
  for (const view of views) {
    checkWidgetBlocks(view, (slot, error) => setSlotError({ view, name: slot }, error, validate), {
      layoutTimeZone: validate === true ? calendar.timeZone : undefined,
      allowEmptyChart: ownerChartSlot(view) !== undefined,
    })
  }
  return views
}
