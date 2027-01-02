import { z } from 'zod'
import type { Command } from './commands'
import { fieldTypeSchema, moneySchema } from './fields'
import { goalPeriodSchema } from './goal-period'
import { goalDirection, goalDue, type GoalView } from './goals'
import type { ColumnExpression, FormulaDocument, FormulaProblem, FormulaRecord } from './formula-text/types'
import { configureWidgetSchema, type WidgetCommand, type WidgetFormulaBinding, type WidgetView } from './widgets'

const id = z.uuid().toLowerCase()
const position = z.int().min(0).max(32768)
const reference = z.strictObject({
  from: position, to: position,
  kind: z.enum(['collection', 'field', 'record', 'option', 'block', 'link', 'input']),
  id: z.string().min(1).max(80),
})
const document: z.ZodType<FormulaDocument> = z.strictObject({
  text: z.string().max(32768), refs: z.array(reference).max(512),
}).refine(value => value.refs.every(ref => ref.from < ref.to && ref.to <= value.text.length),
  'Ссылка должна находиться внутри формулы.')

export const formulaRecordsSchema = z.strictObject({
  sectionId: id, collectionId: id, term: z.string().trim().max(512), offset: z.int().min(0).max(1000000).default(0),
})
const number = configureWidgetSchema.pick({ fieldId: true, method: true, period: true, view: true, comparison: true })
const widget = z.strictObject({
  widgetId: id.optional(), expectedVersion: z.int().nonnegative().optional(), title: z.string().trim().max(200),
  background: configureWidgetSchema.shape.background, limit: z.string().trim().max(256).optional(),
  number: number.optional(), baseNumber: number.optional(),
}).refine(value => !!value.widgetId === (value.expectedVersion !== undefined), 'Укажите карточку и её версию вместе.')

const draftColumn = z.strictObject({
  ref: z.string().regex(/^[\p{L}][\p{L}\p{N}_-]{0,62}$/u), name: z.string().trim().min(1).max(200),
  type: fieldTypeSchema, unit: z.string().trim().min(1).max(64).optional(), targetCollectionId: id.optional(),
})
export type DraftColumn = z.infer<typeof draftColumn>
const column = z.strictObject({
  collectionId: z.union([id, z.literal('$table')]), fieldId: id.optional(), expectedVersion: z.int().positive().optional(),
  draft: z.array(draftColumn).max(500).optional(),
}).refine(value => !!value.fieldId === (value.expectedVersion !== undefined)
  && !!value.draft === (value.collectionId === '$table') && !(value.draft && value.fieldId), 'Проверьте таблицу и версию столбца.')

const goal = z.strictObject({
  goalId: id.optional(), expectedVersion: z.int().positive().optional(),
  name: z.string().trim().max(200), kind: z.enum(['current', 'period']),
  period: goalPeriodSchema, direction: goalDirection, target: z.string().trim().max(256),
  due: goalDue.optional(), currency: moneySchema.shape.currency.optional(),
}).refine(value => !!value.goalId === (value.expectedVersion !== undefined), 'Укажите цель и её версию вместе.')

export const formulaPreviewSchema = z.strictObject({
  sectionId: id, document: document.optional(), widget: widget.optional(), column: column.optional(), goal: goal.optional(),
}).refine(value => !!value.document || !!value.widget?.widgetId || !!value.column?.fieldId || !!value.goal?.goalId, 'Укажите формулу.')
  .refine(value => [value.widget, value.column, value.goal].filter(Boolean).length <= 1, 'Выберите одно место для расчёта.')

export type FormulaPreviewRequest = z.infer<typeof formulaPreviewSchema>
export type FormulaPreview = {
  document?: FormulaDocument
  binding?: WidgetFormulaBinding
  column?: ColumnExpression
  records: FormulaRecord[]
  currency: string
  result?: string
  problem?: FormulaProblem
  widget?: WidgetView
  goal?: GoalView
  goalCommand?: Extract<Command, { op: 'createGoal' | 'setGoalTarget' }>
  goalWarning?: string
  goalError?: string
  goalCurrency?: string
  command?: Extract<WidgetCommand, { op: 'create' | 'edit' }>
}
