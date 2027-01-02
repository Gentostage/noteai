import { z } from 'zod'
import { aggregateSchema, decimalSchema, fieldTypeSchema, moneySchema, valueSchema } from './fields'
import { convertFieldCommand } from './field-conversion'
import { recordFileIdsSchema } from './record-files'
import { formulaSchema, type FormulaNode } from './formula'
import { queryFilter, sinceLastSchema, tableConditionsSchema } from './query'
import { eventSchema, timelineSchema } from './events'
import { ruleTextSchema, ruleTitleSchema } from './rules'
import { currentGoal, goalDirection, goalQuery, goalTarget } from './goals'
import { goalPeriodSchema } from './goal-period'
import { boardColors } from './boards'
import { tableColumnSchema } from './table-columns'

const name = z.string().trim().min(1).max(200)
const ref = z.string().regex(/^[\p{L}][\p{L}\p{N}_-]{0,62}$/u)
const id = z.union([z.uuid(), z.string().startsWith('$').refine(v => ref.safeParse(v.slice(1)).success)])
const values = z.record(id, valueSchema)
const version = z.int().positive()
const expectedVersion = version.optional()
const color = z.enum(boardColors)
const create = { ref: ref.optional(), name }
const pair = { relationId: id, sourceId: id, targetId: id }

export const rollupSchema = (id: z.ZodType<string>) => z.strictObject({
  sourceCollectionId: id,
  linkFieldId: id,
  aggregate: aggregateSchema,
  fieldId: id.optional(),
  timeline: timelineSchema.optional(),
  movements: z.boolean().optional(),
  magnitude: z.boolean().optional(),
  zeroFieldId: id.optional(),
  excludeMarked: z.boolean().optional(),
  filters: z.array(queryFilter(id)).default([]),
  sinceLast: sinceLastSchema(id).optional(),
})
// Привязка отметки создаётся только через trackValue.
export type RollupField = z.infer<ReturnType<typeof rollupSchema>> & {
  baseline?: { valueFieldId: string, atFieldId: string, operation: 'add' | 'subtract' }
  technicalFor?: string
  technicalRole?: 'input'
}
export type ComputedField = RollupField | FormulaNode

export const insideSchema = (id: z.ZodType<string>) => z.strictObject({
  groupFieldId: id.optional(), orderFieldId: id.optional(),
})
export type InsideField = z.infer<ReturnType<typeof insideSchema>>

const goalSettings = {
  query: z.union([goalQuery(id), currentGoal]), period: goalPeriodSchema, direction: goalDirection,
}
const otherCommands = [
  z.strictObject({ op: z.literal('createGoal'), ...create, sectionId: id.optional(), ...goalSettings, target: goalTarget }),
  z.strictObject({
    op: z.literal('setGoalTarget'), goalId: id, target: goalTarget, expectedVersion,
    settings: z.strictObject({ name, ...goalSettings }).optional(),
  }),
  z.strictObject({ op: z.literal('removeGoal'), goalId: id, expectedVersion }),
  z.strictObject({ op: z.literal('createSection'), ...create }),
  z.strictObject({ op: z.literal('rememberRule'), sectionId: id.nullable(), title: ruleTitleSchema, text: ruleTextSchema, ref: ref.optional() }),
  z.strictObject({ op: z.literal('renameSection'), sectionId: id, name }),
  z.strictObject({ op: z.literal('archiveSection'), sectionId: id }),
  z.strictObject({ op: z.literal('setSectionHome'), sectionId: id, hidden: z.boolean(), expectedVersion }),
  z.strictObject({ op: z.literal('moveSection'), sectionId: id, beforeId: id.nullable(), expectedVersion }),
  z.strictObject({ op: z.literal('createCollection'), sectionId: id, ...create }),
  z.strictObject({ op: z.literal('renameCollection'), collectionId: id, name, expectedVersion }),
  z.strictObject({ op: z.literal('setTitleField'), collectionId: id, fieldId: id.nullable() }),
  z.strictObject({
    op: z.literal('setColumns'), collectionId: id,
    columns: z.array(tableColumnSchema.extend({ fieldId: id })).min(1), expectedVersion: version,
  }),
  z.strictObject({
    op: z.literal('saveTableFilter'), collectionId: id, filterId: z.uuid().toLowerCase().optional(),
    name, filter: tableConditionsSchema, groupBy: z.uuid().toLowerCase().nullable(), expectedVersion,
  }).refine(c => c.filterId ? c.expectedVersion !== undefined : c.expectedVersion === undefined, {
    path: ['expectedVersion'], message: 'Укажите версию при изменении сохранённого отбора.',
  }),
  z.strictObject({ op: z.literal('archiveTableFilter'), filterId: z.uuid().toLowerCase(), expectedVersion: version }),
  z.strictObject({ op: z.literal('setExclusionField'), collectionId: id, fieldId: id.nullable() }),
  z.strictObject({ op: z.literal('setEvent'), collectionId: id, event: eventSchema(id).nullable(), inferRoles: z.literal(false).optional() }),
  z.strictObject({ op: z.literal('setRollupScope'), fieldId: id, timeline: timelineSchema, movements: z.boolean().optional() }),
  z.strictObject({ op: z.literal('archiveCollection'), collectionId: id, expectedVersion }),
  z.strictObject({
    op: z.literal('addField'), collectionId: id, ...create, type: fieldTypeSchema,
    required: z.boolean().optional(),
    unit: z.string().trim().min(1).max(64).optional(),
    aggregates: z.array(aggregateSchema).max(aggregateSchema.options.length).optional(),
    targetCollectionId: id.optional(),
  }),
  z.strictObject({ op: z.literal('addComputedField'), collectionId: id, ...create, computed: rollupSchema(id) }),
  z.strictObject({
    op: z.literal('setFormula'), fieldId: id.optional(), collectionId: id.optional(), name: name.optional(),
    ref: ref.optional(), expectedVersion, formula: formulaSchema(id), seedMarkers: z.literal(true).optional(),
    rollups: z.record(z.string().regex(/^rollup[1-9]\d?$/), rollupSchema(id))
      .refine(value => Object.keys(value).length <= 16, 'Допускается до 16 источников.').optional(),
  }).refine(c => c.fieldId ? !c.collectionId && !c.name : c.collectionId && c.name && !c.seedMarkers && !c.expectedVersion,
    'Для замены задайте fieldId. Для создания нужны collectionId и name.'),
  z.strictObject({ op: z.literal('renameField'), fieldId: id, name, expectedVersion }),
  z.strictObject({ op: z.literal('setFieldRequired'), fieldId: id, required: z.boolean(), expectedVersion }),
  z.strictObject({ op: z.literal('setInside'), fieldId: id, expectedVersion, inside: insideSchema(id).nullable() })
    .refine(c => c.expectedVersion !== undefined || c.fieldId.startsWith('$'), {
      path: ['expectedVersion'], message: 'Укажите версию существующего столбца.',
    }),
  z.strictObject({ op: z.literal('archiveField'), fieldId: id, expectedVersion }),
  z.strictObject({ op: z.literal('addOption'), fieldId: id, ...create, color: color.optional() }),
  z.strictObject({ op: z.literal('renameOption'), optionId: id, name, expectedVersion }),
  z.strictObject({ op: z.literal('archiveOption'), optionId: id, expectedVersion }),
  z.strictObject({ op: z.literal('setOptionColor'), optionId: id, color, expectedVersion: version }),
  z.strictObject({ op: z.literal('createRelation'), sourceCollectionId: id, targetCollectionId: id, ...create }),
  z.strictObject({ op: z.literal('renameRelation'), relationId: id, name }),
  z.strictObject({ op: z.literal('archiveRelation'), relationId: id }),
  z.strictObject({ op: z.literal('linkRecords'), ...pair }),
  z.strictObject({ op: z.literal('unlinkRecords'), ...pair }),
  z.strictObject({
    op: z.literal('allocate'), collectionId: id, sourceId: id,
    targets: z.array(z.strictObject({ recordId: id, values: values.optional(), ref: ref.optional() })).min(1).max(100),
  }),
  z.strictObject({
    op: z.literal('fulfill'), collectionId: id, recordId: id, expectedVersion,
    date: z.union([z.iso.date(), z.iso.datetime({ offset: true })]).optional(),
    amount: z.union([z.int32(), decimalSchema, moneySchema]).optional(),
    values: values.optional(), remainderValues: values.optional(),
  }),
  z.strictObject({
    op: z.literal('trackValue'), fieldId: id, sourceCollectionId: id, linkFieldId: id,
    dateFieldId: id.optional(), valueFieldId: id.optional(), operation: z.enum(['add', 'subtract']),
    magnitude: z.boolean().optional(), ref: ref.optional(),
    parts: z.strictObject({
      names: z.tuple([name, name]), rateFieldId: id.optional(), divisor: decimalSchema.optional(), scale: z.int().min(0).max(12).optional(),
    }).optional(),
  }),
  z.strictObject({
    op: z.literal('markValue'), fieldId: id, recordId: id, value: z.union([z.int32(), decimalSchema, moneySchema]),
    at: z.iso.datetime({ offset: true }).optional(), expectedVersion,
  }),
  z.strictObject({
    op: z.literal('asTransfer'), collectionId: id, recordId: id, expectedVersion, ref: ref.optional(),
    fromFieldId: id, dateFieldId: id.optional(), valueFieldId: id.optional(), totalFieldId: id.optional(),
    targetId: id.optional(), newTargetName: name.optional(),
  }),
] as const
const createRecord = z.strictObject({ op: z.literal('createRecord'), collectionId: id, ref: ref.optional(), values, excludeFromTotals: z.boolean().optional() })
const updateRecord = z.strictObject({ op: z.literal('updateRecord'), collectionId: id, recordId: id, values, expectedVersion, excludeFromTotals: z.boolean().optional() })
const deleteRecord = z.strictObject({ op: z.literal('deleteRecord'), collectionId: id, recordId: id, expectedVersion })
export const commandSchema = z.discriminatedUnion('op', [...otherCommands, createRecord, updateRecord, deleteRecord])
export const planSchema = z.array(commandSchema).min(1)

// Вложения записи и вид столбца меняет только ручная форма. Чат, планы по фото и MCP используют planSchema.
const fileIds = recordFileIdsSchema.optional()
export const manualPlanSchema = z.array(z.discriminatedUnion('op', [
  ...otherCommands,
  convertFieldCommand,
  createRecord.extend({ fileIds }),
  updateRecord.extend({ fileIds }).refine(c => !c.fileIds || c.expectedVersion, 'Для изменения вложений укажите версию записи.'),
  deleteRecord,
])).min(1).refine(plan => plan.length === 1 || !plan.some(c => c.op === 'convertField'),
  'Вид столбца меняется отдельным планом после просмотра.')
export type Plan = z.infer<typeof manualPlanSchema>
export type Command = Plan[number]

export const messageSchema = z.strictObject({
  clientId: z.string().trim().min(1).max(200),
  source: z.string().min(1),
  expectedSchemaVersion: z.int().nonnegative().optional(),
})
export type Message = z.infer<typeof messageSchema>
