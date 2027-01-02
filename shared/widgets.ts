import { z } from 'zod'
import { chartTypes } from './charts'
import type { Aggregate } from './fields'
import { formulaFields, formulaTreeSchema, type FormulaTree, type NamedInput } from './formula'
import type { CellValue, FieldMeta, QueryColumn, QueryResult } from './model'
import type { TimeBoundary } from './events'
import { querySchema, type Query } from './query'

export const widgetSizes = ['small', 'medium', 'wide', 'full'] as const
export const widgetBackgrounds = ['surface', 'blue', 'ink', 'green', 'plum', 'ocean', 'forest', 'sunset'] as const
export const widgetPatterns = ['none', 'waves', 'dots', 'rings'] as const
export const widgetAccents = ['blue', 'green', 'amber', 'violet'] as const
export const widgetIcons = ['card', 'wallet', 'activity', 'dumbbell', 'book', 'car', 'heart', 'moon', 'star', 'calendar', 'clock', 'target'] as const
export const widgetTemplates = ['card', 'number', 'progress', 'chart', 'list'] as const
const numberView = z.enum(['number', 'line', 'bar'])
const numberMethod = z.enum(['last', 'max', 'min', 'avg', 'sum', 'count'])
const numberPeriod = z.enum(['month', '30', '90', 'all'])
export type WidgetNumber = {
  collectionId: string
  fieldId: string | null
  method: z.infer<typeof numberMethod>
  dayMethod?: Aggregate
  period: z.infer<typeof numberPeriod> | 'custom'
  customPeriod?: string
  dated: boolean
  view: z.infer<typeof numberView>
  comparison: boolean
}

export function widgetMethods(field: FieldMeta, dated: boolean, dayMethod: Aggregate = 'max'): WidgetNumber['method'][] {
  if (field.computed || field.archived || !['money', 'integer', 'decimal'].includes(field.type)) return []
  const methods: WidgetNumber['method'][] = field.aggregates.filter(op => op !== 'count')
  if (dated && field.aggregates.includes(dayMethod)) methods.unshift('last')
  return methods
}

export function canCompareNumber(number: Pick<WidgetNumber, 'dated' | 'method' | 'period'>) {
  return number.dated && (number.method === 'last' || number.period !== 'all')
}

export type WidgetSize = typeof widgetSizes[number]
export type WidgetStyle = {
  size: WidgetSize
  background: typeof widgetBackgrounds[number]
  pattern: typeof widgetPatterns[number]
  accent: typeof widgetAccents[number]
}
export type WidgetBlock = { id: string } & (
  | { kind: 'stack' | 'row' | 'columns', children: WidgetBlock[], gap?: 'none' | 'xs' | 'sm' | 'md' | 'lg', align?: 'top' | 'bottom' | 'between' }
  | { kind: 'title' | 'caption', text?: string, slot?: string }
  | { kind: 'value', slot: string, size?: 'md' | 'lg' | 'xl', view?: WidgetNumber['view'], comparison?: boolean }
  | { kind: 'pair', label: string, slot: string }
  | { kind: 'progress' | 'dots', slot: string, limit: string }
  | { kind: 'sparkline', slot: string }
  | { kind: 'list', slot: string }
  | { kind: 'chart', slot: string, chartType: typeof chartTypes[number] }
  | { kind: 'icon', name: typeof widgetIcons[number] }
)
export type WidgetInput =
  | { kind: 'record', collectionId: string, recordId: string, fieldId?: string }
  | { kind: 'query', query: Query, key?: string }
export type WidgetFormulaBinding = {
  kind: 'formula'
  inputs: Record<string, WidgetInput>
  formula: FormulaTree<NamedInput>
}
export type WidgetBinding = WidgetInput | WidgetFormulaBinding

export function widgetInputs(binding: WidgetBinding): WidgetInput[] {
  return binding.kind === 'formula' ? Object.values(binding.inputs) : [binding]
}

export type WidgetLayout = { style: WidgetStyle, root: WidgetBlock }
export type WidgetMeta = WidgetLayout & {
  id: string
  title: string
  sectionId: string
  version: number
  position: number
  homePosition?: number | null
  homeSize?: WidgetSize | null
  pinned: boolean
  bindings: Record<string, WidgetBinding>
  automatic?: boolean
}
export type WidgetSource = Pick<Query, 'collectionId' | 'filters' | 'sinceLast' | 'recordIds' | 'excludeMarked' | 'excludeMarkers' | 'timeline' | 'movements'>
export type WidgetCalculation = {
  rows: {
    label: string, field?: string, sign?: '+' | '−', cell: WidgetCell,
    input?: string, source?: WidgetSource,
  }[]
  total: WidgetCell
  expression?: string
}
export type WidgetView = WidgetMeta & {
  settings?: { color: boolean, number?: WidgetNumber, formula?: { slot: string, limit?: string } }
  comparison?: { difference: string, label: string }
  calculations?: Record<string, WidgetCalculation>
  sparkline?: { date: string, value: string }[]
  listLabels?: Record<string, string>
  listDirections?: Record<string, string>
  data: Record<string, QueryResult>
  sources: Record<string, WidgetSource>
  errors: Record<string, string>
}
export type Overview = TimeBoundary & { items: WidgetView[], goals?: import('./goals').GoalView[] }

export function orderWidgetsForHome<T extends WidgetMeta>(items: readonly T[]): T[] {
  return items.toSorted((a, b) => (a.homePosition ?? a.position) - (b.homePosition ?? b.position)
    || a.id.localeCompare(b.id))
}

export function widgetsForHome<T extends WidgetMeta>(items: readonly T[]): T[] {
  const pinned = items.filter(item => item.pinned)
  return pinned.length ? orderWidgetsForHome(pinned) : orderWidgetsForHome(items).slice(0, 2)
}

const uuid = z.uuid().toLowerCase()
const name = z.string().trim().min(1).max(200)
const text = z.string().trim().min(1).max(120)
const key = z.string().regex(/^[\p{L}][\p{L}\p{N}_-]{0,39}$/u, 'Нужен короткий идентификатор без пробелов')
  .refine(k => !['constructor', 'prototype'].includes(k), 'Зарезервированный идентификатор')
const gap = z.enum(['none', 'xs', 'sm', 'md', 'lg'])
const align = z.enum(['top', 'bottom', 'between'])
const numberSize = z.enum(['md', 'lg', 'xl'])
const widgetStyle = z.strictObject({
  size: z.enum(widgetSizes),
  background: z.enum(widgetBackgrounds),
  pattern: z.enum(widgetPatterns),
  accent: z.enum(widgetAccents),
})

export const widgetLimits = { small: 6, medium: 12, wide: 16, full: 20 } as const
const depthLimit = 4

// Сначала ограничиваем объём входа. Одного superRefine после рекурсивного
// разбора недостаточно: стек может переполниться ещё во время парсинга.
const boundedTree = z.unknown().superRefine((root, ctx) => {
  const queue = [{ node: root, level: 1 }]
  for (const { node, level } of queue) {
    if (level > depthLimit) {
      ctx.addIssue({ code: 'custom', message: 'Допускается не больше 4 уровней вложенности блоков.' })
      return
    }
    if (!node || typeof node !== 'object' || !('children' in node) || !Array.isArray(node.children)) continue
    if (queue.length + node.children.length > widgetLimits.full) {
      ctx.addIssue({ code: 'custom', message: 'Виджет вмещает до 20 блоков. Разделите его на два.' })
      return
    }
    for (const child of node.children) queue.push({ node: child, level: level + 1 })
  }
})
const block: z.ZodType<WidgetBlock> = z.discriminatedUnion('kind', [
  z.strictObject({
    id: key, kind: z.enum(['stack', 'row', 'columns']), children: z.array(z.lazy(() => block)).min(1),
    gap: gap.optional(), align: align.optional(),
  }),
  z.strictObject({ id: key, kind: z.enum(['title', 'caption']), text: text.optional(), slot: key.optional() }),
  z.strictObject({
    id: key, kind: z.literal('value'), slot: key, size: numberSize.optional(),
    view: numberView.optional(), comparison: z.boolean().optional(),
  }),
  z.strictObject({ id: key, kind: z.literal('pair'), label: text, slot: key }),
  z.strictObject({ id: key, kind: z.enum(['progress', 'dots']), slot: key, limit: key }),
  z.strictObject({ id: key, kind: z.enum(['sparkline', 'list']), slot: key }),
  z.strictObject({ id: key, kind: z.literal('chart'), slot: key, chartType: z.enum(chartTypes) }),
  z.strictObject({ id: key, kind: z.literal('icon'), name: z.enum(widgetIcons) }),
])
export const widgetBlockSchema = boundedTree.pipe(block)
const directBinding = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('record'), collectionId: uuid, recordId: uuid, fieldId: uuid.optional() }),
  z.strictObject({ kind: z.literal('query'), query: querySchema, key: z.string().trim().min(1).max(100).optional() }),
])
const inputName = z.string().min(1).max(80)
  .refine(s => s.trim() === s && !['__proto__', 'constructor', 'prototype'].includes(s), 'Недопустимое имя входа')

export function formulaInputIssue(input: WidgetInput) {
  if (input.kind === 'record') return input.fieldId ? undefined : 'Укажите числовой столбец записи.'
  const { query, key } = input
  if (!query.aggregates.length || query.groupBy.length || query.select.length || query.offset) {
    return 'Нужен один числовой итог без группировки, списка и смещения.'
  }
  const measures = [...query.aggregates, ...query.ratios]
  if (key ? !measures.some(item => item.key === key) : measures.length !== 1) {
    return 'Выберите один числовой итог запроса по ключу key.'
  }
}

export const widgetFormulaSchema = z.strictObject({
  kind: z.literal('formula'),
  inputs: z.record(inputName, directBinding),
  formula: formulaTreeSchema<NamedInput>(z.strictObject({ op: z.literal('input'), name: inputName })),
}).superRefine(({ inputs, formula }, ctx) => {
  const used = new Set(formulaFields(formula).map(ref => ref.name))
  for (const key of used) {
    if (!Object.hasOwn(inputs, key)) ctx.addIssue({ code: 'custom', message: `Не задан вход «${key}».` })
  }
  for (const [key, input] of Object.entries(inputs)) {
    const reason = used.has(key) ? formulaInputIssue(input) : 'Вход не используется в формуле.'
    if (reason) ctx.addIssue({ code: 'custom', path: ['inputs', key], message: `Вход «${key}». ${reason}` })
  }
})
const binding = z.discriminatedUnion('kind', [directBinding, widgetFormulaSchema])
const bindings = z.record(key, binding)
  .refine(obj => Object.keys(obj).length <= 16 && Object.values(obj).flatMap(widgetInputs).length <= 16,
    'Допускается до 16 источников в одном виджете.')

export function widgetBlocks(root: WidgetBlock): WidgetBlock[] {
  return [root, ...('children' in root ? root.children.flatMap(widgetBlocks) : [])]
}

export type WidgetCell = { value: CellValue | undefined, column: QueryColumn }

export function widgetCell(widget: WidgetView, slot: string): WidgetCell | undefined {
  const binding = widget.bindings[slot]
  const result = widget.data[slot]
  const column = binding?.kind === 'query' && binding.key
    ? result?.columns.find(column => column.key === binding.key)
    : result?.columns[0]
  if (column) return { value: result?.rows[0]?.[column.key], column }
}

// Автоматическая линия не становится частью сохранённой компоновки.
export function singleNumberCell(widget: WidgetView) {
  if (widget.style.background === 'surface') return
  let slot: string | undefined
  for (const block of widgetBlocks(widget.root)) {
    if ('children' in block || block.kind === 'icon') continue
    if (block.kind === 'title' || block.kind === 'caption') {
      const extra = block.slot && widgetCell(widget, block.slot)
      if (extra && ['decimal', 'integer', 'money'].includes(extra.column.type)) return
      continue
    }
    if (block.kind !== 'value' || slot) return
    slot = block.slot
  }
  if (!slot) return
  const cell = widgetCell(widget, slot)
  if (!cell || !['decimal', 'integer', 'money'].includes(cell.column.type)) return
  return { slot, ...cell }
}

export function widgetSlots(root: WidgetBlock) {
  const slots = new Set<string>()
  for (const b of widgetBlocks(root)) {
    if ('slot' in b && b.slot) slots.add(b.slot)
    if ('limit' in b) slots.add(b.limit)
  }
  return slots
}

export const widgetDefinitionSchema = z.strictObject({ root: widgetBlockSchema, style: widgetStyle, bindings })
  .superRefine(({ root, style, bindings }, ctx) => {
    const fail = (message: string) => ctx.addIssue({ code: 'custom', message })
    const blocks = widgetBlocks(root)
    const limit = widgetLimits[style.size]
    if (blocks.length > limit) fail(`В размере ${style.size} помещается ${limit} блоков. Увеличьте размер или удалите лишнее.`)
    const ids = new Set<string>()
    function check(b: WidgetBlock, narrow: boolean) {
      if (ids.has(b.id)) fail(`Повторяется ID блока «${b.id}». Задайте разные ID.`)
      ids.add(b.id)
      if (b.kind === 'caption' && !b.text && !b.slot) fail('Для подписи укажите текст или источник данных.')
      if ((b.kind === 'chart' || b.kind === 'list' || b.kind === 'sparkline') && bindings[b.slot]?.kind === 'formula') {
        fail('Для списка или графика задайте источник с kind:query.')
      }
      if (b.kind === 'columns' && b.children.length !== 2) fail('У двух колонок должно быть ровно два дочерних блока.')
      if (b.kind === 'row' && b.children.length > 3) fail('В ряду помещается до трёх блоков.')
      if (b.kind === 'chart' && (narrow || style.background !== 'surface' || style.pattern !== 'none')) {
        fail('Для полного графика нужен нейтральный фон surface без узора и отдельная строка. В колонке используйте sparkline.')
      }
      if (narrow && (b.kind === 'list' || b.kind === 'columns' || (b.kind === 'value' && b.size === 'xl'))) {
        fail(`Блоку «${b.id}» нужна отдельная строка. Поместите его в stack или уменьшите число.`)
      }
      if ('children' in b) for (const child of b.children) check(child, narrow || b.kind !== 'stack')
    }
    check(root, false)
    if (blocks.filter(b => b.kind === 'list' || b.kind === 'chart').length > 1) fail('Поместите каждый список и полный график в свой виджет.')
    const slots = widgetSlots(root)
    if (!slots.size || !blocks.some(b => 'slot' in b && b.slot && b.kind !== 'title' && b.kind !== 'caption')) {
      fail('Добавьте содержимое с данными, например value, list или chart.')
    }
    for (const slot of slots) if (!Object.hasOwn(bindings, slot)) fail(`Добавьте источник bindings.${slot}.`)
    for (const slot of Object.keys(bindings)) if (!slots.has(slot)) fail(`Источник «${slot}» не используется. Удалите его или добавьте блок.`)
  })

const patch = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('set'), id: key, props: z.strictObject({
    gap, align, size: numberSize, view: numberView, comparison: z.boolean(), name: z.enum(widgetIcons), text, label: text, slot: key, limit: key, chartType: z.enum(chartTypes),
  }).partial() }),
  z.strictObject({ op: z.literal('insert'), parentId: key, block: widgetBlockSchema, beforeId: key.optional() }),
  z.strictObject({ op: z.literal('remove'), id: key }),
  z.strictObject({ op: z.literal('swap'), id: key, withId: key }),
  z.strictObject({ op: z.literal('move'), id: key, parentId: key, beforeId: key.optional() }),
  z.strictObject({ op: z.literal('replace'), id: key, block: widgetBlockSchema }),
])
export type WidgetPatch = z.infer<typeof patch>
const target = { sectionId: uuid, widgetId: uuid, expectedVersion: z.int().nonnegative() }
export const configureWidgetSchema = z.strictObject({
  op: z.literal('configure'), ...target, title: name.optional(), background: z.enum(widgetBackgrounds).optional(),
  fieldId: uuid.nullable().optional(), method: numberMethod.optional(), period: numberPeriod.optional(),
  view: numberView.optional(), comparison: z.boolean().optional(),
})
export type ConfigureWidget = z.infer<typeof configureWidgetSchema>
export const widgetCommandSchema = z.discriminatedUnion('op', [
  configureWidgetSchema,
  z.strictObject({
    op: z.literal('create'), sectionId: uuid, title: name, bindings, root: widgetBlockSchema.optional(),
    template: z.union([z.enum(widgetTemplates), uuid]).optional(), chartType: z.enum(chartTypes).optional(),
    style: widgetStyle.partial().optional(),
  }),
  z.strictObject({
    op: z.literal('edit'), ...target, title: name.optional(), style: widgetStyle.partial().optional(),
    bindings: bindings.optional(), patches: z.array(patch).max(16).optional(),
  }),
  z.strictObject({ op: z.literal('move'), ...target, beforeId: uuid.nullable() }),
  z.strictObject({ op: z.literal('moveHome'), ...target, beforeId: uuid.nullable() }),
  z.strictObject({ op: z.literal('resizeHome'), ...target, size: z.enum(widgetSizes) }),
  z.strictObject({ op: z.literal('removeHome'), ...target }),
  z.strictObject({ op: z.literal('resize'), ...target, size: z.enum(widgetSizes) }),
  z.strictObject({ op: z.literal('remove'), ...target }),
  z.strictObject({ op: z.literal('pin'), ...target, pinned: z.boolean() }),
  z.strictObject({ op: z.literal('saveTemplate'), ...target, name }),
  z.strictObject({ op: z.literal('copy'), ...target, title: name, recordId: uuid }),
])
export const widgetPlanSchema = z.array(widgetCommandSchema).min(1).max(12)
export type WidgetCommand = z.infer<typeof widgetCommandSchema>
export type WidgetPlan = z.infer<typeof widgetPlanSchema>
