import { widgetFormula } from '../../shared/widget-formula'
import { formulaFields } from '../../shared/formula'
import { querySchema } from '../../shared/query'
import { canCompareNumber, widgetBlocks, type WidgetInput, type WidgetMeta, type WidgetSource, type WidgetView } from '../../shared/widgets'
import type { Tx } from '../db'
import type { Field } from '../db/schema'
import { EngineError, parse } from './errors'
import { compileWidgetFormula } from './formula-values'
import { computedQuery } from './query/computed'
import type { QueryCalendar } from './query/events'
import { ChatAccess, isScopeViolation } from './scope'
import { checkWidgetBlocks } from './widget-data/blocks'
import { calculateWidgetFormulas, labelFormulaQuery, type FormulaSlot, type WidgetFormulaPlan } from './widget-data/formula'
import { fillCardHistory } from './widget-data/history'
import { isInputError, loadInputs, preloadInputPage, type InputRequest } from './widget-data/inputs'
import { fillListLabels } from './widget-data/list-labels'
import { fillNumberDetails, numberQuery } from './widget-data/number'
import { numberPlan, type NumberPlan } from './widget-settings'
import { recentListQuery } from './widget-data/recent'

type ValidationMode = boolean | 'restore'
type RecordBinding = Extract<WidgetInput, { kind: 'record' }>
type Slot = { view: WidgetView, name: string, formula?: FormulaSlot }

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
  if (!isInputError(error)) throw error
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

export async function preloadWidgetPage(tx: Tx, items: WidgetMeta[], calendar: QueryCalendar) {
  if (!calendar.page && items.some(item => Object.values(item.bindings).some(b => b.kind === 'formula')
    || widgetBlocks(item.root).some(b => b.kind === 'value' && item.bindings[b.slot]?.kind === 'query'))) {
    // Как на Главной, загружаем метаданные для всех входов за один раз.
    return preloadInputPage(tx, items.map(item => item.sectionId), calendar)
  }
  return calendar.page
}

export async function resolveWidgetData(
  tx: Tx, items: WidgetMeta[], calendar: QueryCalendar, access?: ChatAccess, validate: ValidationMode = false,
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
  const inputsToLoad: { slot: Slot, request: InputRequest }[] = []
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
    if (!validate) {
      const formula = widgetFormula(view)
      view.settings = {
        color: !blocks.some(b => b.kind === 'chart'), ...(number && { number: number.number }),
        ...(formula && { formula }),
      }
    }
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
          inputsToLoad.push({
            slot: { view, name, formula },
            request: { ...input, access: local, label: !validate && !!formula, allowMissing: validate !== true && !formula },
          })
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
          inputsToLoad.push({
            slot: { view, name, formula },
            request: { ...input, query, access: local, allowExternal: !formula && ownerChartSlot(view) === name },
          })
        }
        catch (error) { setSlotError({ view, name, formula }, error, validate) }
      }
    }
  }

  const loaded = await loadInputs(tx, inputsToLoad.map(({ request }) => request), calendar)
  for (const [index, { slot, request }] of inputsToLoad.entries()) {
    const result = loaded[index]!
    if (result instanceof EngineError) {
      setSlotError(slot, result, validate)
      continue
    }
    const { view, name, formula } = slot
    if (view.errors[formula?.slot ?? name]) continue
    const target = formula ?? view
    target.data[name] = result.result
    if (request.kind === 'record') {
      const { fields, label } = result.record!
      target.sources[name] = recordSource(request, fields)
      if (formula && request.fieldId) {
        if (result.count) formula.counts.add(name)
        formula.labels.set(name, { label: label ?? name, field: fields.get(request.fieldId)!.name })
      }
    }
    else {
      const { query } = request
      if (formula) labelFormulaQuery(formula, name, query, calendar.page?.tables.get(query.collectionId))
      // Часы у таблицы могут быть от другого графика с явной датой sinceLast.
      const date = calendar.page?.tables.get(query.collectionId)?.meta.event?.dateFieldId ?? eventDates.get(query.collectionId)
      const current = !query.timeline && (query.groupBy.length || query.aggregates.length) && date
      target.sources[name] = querySource(current ? { ...query, timeline: 'current' } : query)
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
