import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { decimalSchema } from '../../shared/fields'
import type { FormulaPreviewRequest } from '../../shared/formula-preview'
import { asFormula, widgetFormula } from '../../shared/widget-formula'
import {
  canCompareNumber, widgetBlocks, widgetCell, widgetCommandSchema, widgetDefinitionSchema, widgetSlots,
  type WidgetBinding, type WidgetBlock, type WidgetCell, type WidgetCommand, type WidgetFormulaBinding, type WidgetMeta,
} from '../../shared/widgets'
import type { Tx } from '../db'
import { checkVersion } from './catalog'
import { EngineError, parse } from './errors'
import type { QueryCalendar } from './query/events'
import { resolveWidgetData } from './widget-data'
import { builtIn, invalid } from './widget-layout'
import { configureWidget, numberPlan } from './widget-settings'
import { sectionOverview } from './widget-views'

type Settings = NonNullable<FormulaPreviewRequest['widget']>
type Command = Extract<WidgetCommand, { op: 'create' | 'edit' }>

async function configured(tx: Tx, card: WidgetMeta, changes: Settings['number']) {
  if (!changes || !Object.keys(changes).length) return card
  const next = await configureWidget(tx, card, {
    op: 'configure', sectionId: card.sectionId, widgetId: card.id, expectedVersion: card.version, ...changes,
  })
  return { ...card, ...next }
}

export async function savedFormulaCard(tx: Tx, sectionId: string, calendar: QueryCalendar, settings?: Settings) {
  if (!settings?.widgetId) return
  const items = await sectionOverview(tx, sectionId, calendar)
  const saved = items.find(item => item.id === settings.widgetId)
  if (!saved) throw new EngineError('NOT_FOUND', 'Карточка не найдена в этом разделе.')
  checkVersion(saved, settings.expectedVersion)
  const layout = widgetFormula(saved)
  if (!layout) invalid('Эту карточку нельзя изменить одной формулой.')
  const base = await configured(tx, saved, settings.baseNumber)
  return { saved, base, ...layout, binding: asFormula(base.bindings[layout.slot]!) }
}

type Original = Awaited<ReturnType<typeof savedFormulaCard>>

function commandFor(card: WidgetMeta, saved?: WidgetMeta): Command | undefined {
  const { root, style, bindings, title, sectionId } = card
  if (!saved) return { op: 'create', sectionId, root, style, bindings, title }
  const action: Extract<Command, { op: 'edit' }> = {
    op: 'edit', widgetId: saved.id, sectionId, expectedVersion: saved.version,
  }
  if (title !== saved.title) action.title = title
  if (!isDeepStrictEqual(style, saved.style)) action.style = style
  if (!isDeepStrictEqual(root, saved.root)) action.patches = [{ op: 'replace', id: saved.root.id, block: root }]
  const changed = Object.entries(bindings).filter(([slot, binding]) => !isDeepStrictEqual(binding, saved.bindings[slot]))
  if (changed.length) action.bindings = Object.fromEntries(changed)
  if (action.title || action.style || action.patches || action.bindings) return action
}

function constant(text: string, cell: WidgetCell, currency: string): WidgetFormulaBinding {
  const amount = text.replaceAll(/\s/gu, '').replace(',', '.')
  if (!decimalSchema.safeParse(amount).success || amount.startsWith('-') || !/[1-9]/.test(amount)) {
    invalid('Для полосы нужно число больше нуля.')
  }
  const { value, column } = cell
  const single = Array.isArray(value) ? value[0] : value
  const code = single && typeof single === 'object' && 'currency' in single ? single.currency : currency
  return {
    kind: 'formula', inputs: {}, formula: {
      op: 'value', value: column.type === 'money' ? { amount, currency: code } : amount,
      ...(column.unit && { unit: column.unit }),
    },
  }
}

function trimBindings(card: WidgetMeta) {
  const slots = widgetSlots(card.root)
  card.bindings = Object.fromEntries(Object.entries(card.bindings).filter(([key]) => slots.has(key)))
}

function removeBlock(root: WidgetBlock, id: string) {
  if (!('children' in root)) return
  root.children = root.children.filter(child => child.id !== id)
  for (const child of root.children) removeBlock(child, id)
}

function nextId(keys: string[], name: string) {
  let index = 0
  while (keys.includes(name + (index || ''))) index++
  return name + (index || '')
}

function addBar(card: WidgetMeta, slot: string, binding: WidgetFormulaBinding, old?: WidgetBlock) {
  const blocks = widgetBlocks(card.root)
  const limit = old && 'limit' in old ? old.limit : nextId(Object.keys(card.bindings), 'limit')
  const ids = blocks.map(block => block.id)
  const bar: WidgetBlock = { id: old?.id ?? nextId(ids, 'progress'), kind: 'progress', slot, limit }
  const value = blocks.find(block => block.kind === 'value')!
  const parent = blocks.find(block => 'children' in block && block.children.includes(value))
  if (parent && 'children' in parent) parent.children.splice(parent.children.indexOf(value) + 1, 0, bar)
  else card.root = { id: nextId(ids, 'body'), kind: 'stack', gap: 'xs', children: [card.root, bar] }
  card.bindings[limit] = binding
}

function adaptNumber(card: WidgetMeta, calendar: QueryCalendar, hasLimit: boolean, original: Original) {
  const tables = calendar.page!.tables
  const prior = original && numberPlan(original.base, tables)
  const value = widgetBlocks(card.root).find(block => block.kind === 'value')!
  const binding = card.bindings[value.slot]
  // У прежних карточек могла быть отдельная линия того же показателя.
  // Сохраняем её отбор вместе с числом, пока есть общий источник и дата.
  if (prior?.line && prior.plot) {
    if (!hasLimit && binding?.kind === 'query' && binding.query.collectionId === prior.number.collectionId) {
      const { groupBy, orderBy, limit } = prior.plot.query
      const key = binding.query.aggregates[0]?.key
      card.bindings[prior.line.slot] = { kind: 'query', query: { ...binding.query, groupBy, orderBy, limit }, key }
    }
    if (hasLimit || !numberPlan(card, tables)) {
      removeBlock(card.root, prior.line.id)
      trimBindings(card)
    }
  }
  const plan = !hasLimit && numberPlan(card, tables)
  if (!plan || !plan.number.dated) delete value.view
  if (!plan || !canCompareNumber(plan.number)) delete value.comparison
}

async function resolve(tx: Tx, card: WidgetMeta, calendar: QueryCalendar, slot: string) {
  const definition = parse(widgetDefinitionSchema, { root: card.root, style: card.style, bindings: card.bindings })
  const [widget] = await resolveWidgetData(tx, [{ ...card, ...definition }], calendar)
  const issue = Object.values(widget!.errors)[0]
  if (issue) invalid(issue)
  const cell = widgetCell(widget!, slot)
  if (!cell || !['decimal', 'integer', 'money'].includes(cell.column.type)) invalid('Выберите числовой столбец.')
  return { widget: widget!, cell }
}

export async function previewFormulaCard(
  tx: Tx, request: FormulaPreviewRequest, original: Original, binding: WidgetFormulaBinding,
  calendar: QueryCalendar, currency: string,
) {
  const { widget: settings, sectionId } = request
  const slot = original?.slot ?? 'value'
  const limit = settings?.limit ?? original?.limit
  const title = settings?.title || original?.base.title || 'Карточка'
  let card: WidgetMeta = original ? structuredClone(original.base) : {
    id: randomUUID(), sectionId, title, version: 0, position: 0, pinned: false, ...builtIn('number'), bindings: {},
  }
  if (!original) card.style.size = 'medium'
  const previous = card.bindings[slot]
  const single = binding.formula.op === 'input' && binding.inputs[binding.formula.name]
  const source: WidgetBinding = isDeepStrictEqual(original?.binding, binding) ? previous!
    : single && (single.kind === 'query' || previous?.kind === 'record') ? single : binding
  const bar = widgetBlocks(card.root).find(block => block.kind === 'progress')
  const changeBar = limit !== original?.limit || !isDeepStrictEqual(source, previous)
  if (bar && changeBar) removeBlock(card.root, bar.id)
  card.bindings[slot] = source
  card.title = title
  if (settings?.background) card.style.background = settings.background
  if (changeBar) {
    trimBindings(card)
    adaptNumber(card, calendar, !!limit, original)
  }
  if (settings?.number && numberPlan(card, calendar.page!.tables)) {
    const { view, comparison, ...sourceSettings } = settings.number
    card = await configured(tx, card, limit ? sourceSettings : { ...sourceSettings, view, comparison })
    if (limit) adaptNumber(card, calendar, true, original)
  }
  let result = await resolve(tx, card, calendar, slot)
  if (limit && changeBar) {
    addBar(card, slot, constant(limit, result.cell, currency), bar)
    result = await resolve(tx, card, calendar, slot)
  }
  const command = settings && commandFor(card, original?.saved)
  if (command) parse(widgetCommandSchema, command)
  return { ...result, binding: asFormula(card.bindings[slot]!), command }
}
