import { isDeepStrictEqual } from 'node:util'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { rollupSchema, type ComputedField } from '../../shared/commands'
import { eventSchema, type EventSpec } from '../../shared/events'
import { decimalSchema } from '../../shared/fields'
import { formulaFields, formulaSchema, type FormulaInput, type FormulaNode } from '../../shared/formula'
import { goalPeriodSchema } from '../../shared/goal-period'
import { goalDirection, goalQuery } from '../../shared/goals'
import type { QueryColumn, QueryResult } from '../../shared/model'
import { tableConditionsSchema, type Query } from '../../shared/query'
import { isTableColumnField } from '../../shared/table-columns'
import { widgetBlockSchema, widgetBlocks, widgetDefinitionSchema, widgetInputs, widgetLimits, widgetSlots, type WidgetInput, type WidgetView } from '../../shared/widgets'
import type { Tx } from '../db'
import { collections, fields, goals, goalTargets, options, relations, sections, tableFilters, widgets, widgetTemplates, type Field, type Relation, type Widget } from '../db/schema'
import { validateCollectionField, type CatalogLookup } from '../engine/catalog'
import { EngineError, parse } from '../engine/errors'
import { validateEventSpec } from '../engine/event-config'
import { validateEventRows } from '../engine/event-data'
import { validateRequiredFields } from '../engine/required-fields'
import { allowedAggregates } from '../engine/field-types'
import { goalPeriods } from '../engine/goal-period'
import { goalTargetAmount, initialGoalTargetDate, validateGoalQuery } from '../engine/goals'
import { validateInside } from '../engine/inside'
import { validateSavedFilter } from '../engine/table-filters'
import { validateSchedules } from '../engine/obligation-data'
import { schedulesFrom, type EventTable } from '../engine/obligation-query'
import { validateComputedField, validateQueryColumns } from '../engine/query'
import { computedQuery, queryFieldIds } from '../engine/query/computed'
import { queryCalendar } from '../engine/query/filters'
import { ChatAccess, isScopeViolation } from '../engine/scope'
import { checkWidgetBlocks } from '../engine/widget-data/blocks'
import { compileWidgetFormula } from '../engine/widget-data/formula'
import { validateWidgetRecords, widgetRecordReferences } from '../engine/widget-records'
import { publicWidget } from '../engine/widget-views'

const id = z.uuid().refine(value => value === value.toLowerCase(), 'Ожидается UUID в нижнем регистре.')
const unit = z.string().min(1).max(64).refine(value => value === value.trim()).nullable()
const currency = z.string().regex(/^[A-Z]{3}$/).nullable()
const event = eventSchema(id)
const goal = goalQuery(id)
const formula = formulaSchema(id)
const rollup = rollupSchema(id).extend({
  baseline: z.strictObject({ valueFieldId: id, atFieldId: id, operation: z.enum(['add', 'subtract']) }).optional(),
  technicalFor: id.optional(),
})

function invalid(message: string): never {
  throw new EngineError('VALIDATION', message)
}

function parseStored<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = parse(schema, value)
  if (!isDeepStrictEqual(parsed, value)) invalid('Сохранённое описание неполное или неверно оформлено.')
  return parsed
}

async function check(context: string, validate: () => void | Promise<void>) {
  try { await validate() }
  catch (error) {
    if (!(error instanceof EngineError) || error.code === 'DATABASE' || error.code === 'BUSY') throw error
    throw new EngineError('VALIDATION', `${context}. ${error.message}`, error.details)
  }
}

function storedFormula(node: FormulaInput): node is FormulaNode {
  switch (node.op) {
    case 'previous': return false
    case 'field': case 'value': return true
    case 'round': return storedFormula(node.value)
    case 'firstOf': return node.items.every(storedFormula)
    default: return storedFormula(node.left) && storedFormula(node.right)
  }
}

function calculation(source: unknown): ComputedField {
  if (!source || typeof source !== 'object') invalid('Неверное описание вычисляемого столбца.')
  if (!('op' in source)) return parseStored(rollup, source)
  const tree = parseStored(formula, source)
  if (!storedFormula(tree)) invalid('Ссылка previous должна быть заменена на ID прежнего свода.')
  return tree
}

function byId<T extends { id: string }>(rows: Iterable<T>) {
  return new Map(Array.from(rows, row => [row.id, row]))
}

function lookup(tables: Map<string, EventTable>, columns: Map<string, Field>, links: Map<string, Relation>, historical: boolean): CatalogLookup {
  function get<T>(items: Map<string, T>, identifier: string, label: string) {
    const row = items.get(identifier)
    if (!row) invalid(`${label} отсутствует или архивирован. ID ${identifier}.`)
    return row
  }
  return {
    historical,
    collection: identifier => get(tables, identifier, 'Таблица').meta,
    fields: identifier => get(tables, identifier, 'Таблица').fields,
    field: identifier => get(columns, identifier, 'Столбец'),
    relation: identifier => get(links, identifier, 'Тип связи'),
  }
}

function verifyDependencies(columns: Field[]) {
  const computed = new Set(columns.filter(field => field.computed).map(field => field.id))
  const dependents = new Map<string, string[]>()
  const remaining = new Map<string, number>()
  for (const { id, computed: definition } of columns) {
    if (!definition) continue
    const inputs = 'op' in definition
      ? new Set(formulaFields(definition).flatMap(({ fieldId, via }) => via ? [fieldId, via] : [fieldId]))
      : queryFieldIds(computedQuery(definition))
    if ('zeroFieldId' in definition && definition.zeroFieldId) inputs.add(definition.zeroFieldId)
    const dependencies = [...inputs].filter(id => computed.has(id))
    remaining.set(id, dependencies.length)
    for (const dependency of dependencies) {
      const users = dependents.get(dependency) ?? []
      users.push(id)
      dependents.set(dependency, users)
    }
  }
  const ready = [...remaining].flatMap(([id, count]) => count ? [] : [id])
  for (const id of ready) {
    remaining.delete(id)
    for (const user of dependents.get(id) ?? []) {
      const count = remaining.get(user)! - 1
      remaining.set(user, count)
      if (!count) ready.push(user)
    }
  }
  if (remaining.size) invalid('Циклическая зависимость вычисляемых столбцов в архиве.')
}

// Экспорт опускает удалённые строки. Сохранённый отбор по такой строке даёт
// пустой результат и всё ещё принадлежит таблице назначения ссылки.
class RestoredAccess extends ChatAccess {
  override record(collectionId: string, _id: string, argument = 'recordId') {
    return this.collection(collectionId, argument)
  }
}

function archiveQuery(query: Query, table: ReturnType<CatalogLookup['collection']>, catalog: CatalogLookup): Query {
  // Дату в действующей таблице могли убрать после архивации потребителя.
  if (catalog.historical && query.timeline && !query.sinceLast && !table.event?.dateFieldId) {
    return { ...query, timeline: 'all' }
  }
  return query
}

async function validateWidget(tx: Tx, row: Widget, catalog: CatalogLookup, calendar: ReturnType<typeof queryCalendar>, access: ChatAccess) {
  const { root, style, bindings } = parseStored(widgetDefinitionSchema, { root: row.root, style: row.style, bindings: row.bindings })
  const blocks = widgetBlocks(root)
  if (row.homeSize !== null && blocks.length > widgetLimits[row.homeSize]) {
    invalid(`В размере ${row.homeSize} на Главной помещается ${widgetLimits[row.homeSize]} блоков.`)
  }
  const datasetSlots = new Set(blocks.flatMap(block =>
    block.kind === 'list' || block.kind === 'chart' || block.kind === 'sparkline' ? [block.slot] : []))
  const data: Record<string, QueryResult> = Object.create(null)

  async function inputColumns(input: WidgetInput, legacyChart = false): Promise<{ columns: QueryColumn[], count?: boolean }> {
    if (input.kind === 'record') {
      const collection = catalog.collection(input.collectionId)
      await access.collection(collection.id)
      const fieldId = input.fieldId ?? collection.titleFieldId
      const field = fieldId ? catalog.field(fieldId) : undefined
      if (field && field.collectionId !== collection.id) invalid('Выберите столбец указанной таблицы.')
      if (field) await access.field(field.id)
      const computed = field?.computed
      return {
        columns: [{ key: 'value', ...(input.fieldId && field ? { type: field.type, unit: field.unit } : { type: 'text' as const }) }],
        count: !!computed && 'aggregate' in computed && computed.aggregate === 'count',
      }
    }

    const collection = catalog.collection(input.query.collectionId)
    const query = archiveQuery(input.query, collection, catalog)
    // Старый API отдельного графика допускал внешний источник.
    const labels = await access.query({ ...query, recordIds: undefined }).catch((error: unknown) => {
      if (legacyChart && isScopeViolation(error)) return undefined
      throw error
    })
    const columns = await validateQueryColumns(tx, query, calendar, catalog, labels)
    if (input.key && !columns.some(column => column.key === input.key)) {
      invalid(`Ключ «${input.key}» отсутствует в результате запроса.`)
    }
    return { columns }
  }

  for (const [slot, binding] of Object.entries(bindings)) {
    await check(`Привязка «${slot}»`, async () => {
      if (binding.kind !== 'query' && datasetSlots.has(slot)) invalid('Для списка или графика задайте источник с kind:query.')
      if (binding.kind !== 'formula') {
        const { columns } = await inputColumns(binding, root.kind === 'chart' && root.slot === slot)
        data[slot] = { columns, rows: [] }
        return
      }
      const inputs: Record<string, QueryResult> = Object.create(null)
      const counts = new Set<string>()
      for (const [name, input] of Object.entries(binding.inputs)) {
        await check(`Вход «${name}»`, async () => {
          const { columns, count } = await inputColumns(input)
          inputs[name] = { columns, rows: [] }
          if (count) counts.add(name)
        })
      }
      const { column } = await compileWidgetFormula(binding, inputs, counts)
      await validateWidgetRecords(tx, widgetRecordReferences(widgetInputs(binding)), catalog)
      data[slot] = { columns: [column], rows: [] }
    })
  }
  // Отдельные графики старого API допускают любой корректный запрос. Для
  // остальных блоков проверяем структуру и типы независимо от чисел в строках.
  if (root.kind === 'chart' && root.id === 'chart' && root.slot === 'data') return
  const view: WidgetView = { ...publicWidget(row), root, style, bindings, data, sources: {}, errors: {} }
  checkWidgetBlocks(view, (_slot, error) => { throw error }, { allowEmptyChart: false })
}

async function validateTableSettings(
  tx: Tx, tables: (typeof collections.$inferSelect)[], fields: Map<string, Field>, variants: (typeof options.$inferSelect)[],
) {
  const collections = byId(tables)
  const available = { fields, collections }
  for (const table of tables) {
    const seen = new Set<string>()
    for (const { fieldId } of table.columns ?? []) {
      const field = fields.get(fieldId)
      const owner = field && collections.get(field.collectionId)
      if (!field || !owner || !isTableColumnField(table, field, owner, true) || seen.has(fieldId)) {
        invalid(`Проверьте порядок столбцов таблицы «${table.name}».`)
      }
      seen.add(fieldId)
    }
  }
  const choices = byId(variants)
  const links: { id: string, target: string }[] = []
  for (const view of await tx.select().from(tableFilters)) {
    await check(`Отбор «${view.name}»`, () => {
      const table = collections.get(view.collectionId)!
      const filter = parseStored(tableConditionsSchema, view.filter)
      for (const { field, condition } of validateSavedFilter(available, table, { filter, groupBy: view.groupBy }, true)) {
        if (field.type !== 'link' && field.type !== 'choice') continue
        const values = condition.op === 'in' ? condition.values : condition.op === 'eq' ? [String(condition.value)] : []
        for (const value of values) {
          const id = value.toLowerCase()
          if (field.type === 'link') links.push({ id, target: field.targetCollectionId! })
          else if (choices.get(id)?.fieldId !== field.id) invalid('Вариант принадлежит другому столбцу.')
        }
      }
    })
  }
  // Удалённой цели в архиве нет. Сохраняем её ID, но не принимаем ID чужой таблицы.
  if (links.length) {
    const wrong = await tx.execute(sql`select 1 from jsonb_to_recordset(${JSON.stringify(links)}::jsonb) as link(id text, target text)
      join restore_rows s on s.item ? 'id' and s.kind <> 'computed' and s.item->>'id' = link.id
      where s.kind <> 'records' or s.item->>'collectionId' <> link.target limit 1`)
    if (wrong.rowCount) invalid('В отборе указана запись другой таблицы.')
  }
}

export async function validateCatalog(tx: Tx, timeZone: string, now: Date) {
  const calendar = queryCalendar(timeZone, now)
  const groups = byId(await tx.select().from(sections))
  const tables = await tx.select().from(collections)
  const columns = await tx.select().from(fields)
  const links = await tx.select().from(relations)
  const optionRows = await tx.select().from(options)
  const goalRows = await tx.select().from(goals)
  const targets = Map.groupBy(await tx.select().from(goalTargets), row => row.goalId)
  const widgetRows = await tx.select().from(widgets)
  const templates = await tx.select().from(widgetTemplates)

  function customSection(sectionId: string) {
    const section = groups.get(sectionId)
    if (!section || section.builtin) invalid('Таблица, цель или виджет должны принадлежать пользовательскому разделу.')
    return section
  }

  // Сначала разбираем все определения. Валидатор запроса может обратиться к
  // формулам других столбцов и ролям событий в таблицах-источниках.
  for (const row of tables) {
    await check(`Таблица «${row.name}»`, () => {
      customSection(row.sectionId)
      if (row.event) row.event = parseStored(event, row.event)
    })
  }
  for (const row of columns) {
    await check(`Столбец «${row.name}»`, () => {
      parse(unit, row.unit)
      if (allowedAggregates(row.type, row.aggregates).length !== row.aggregates.length) invalid('Агрегаты столбца повторяются.')
      if (row.computed) {
        if (row.aggregates.length || row.type === 'link') invalid('У вычисляемого столбца нет агрегатов и хранимой ссылки.')
        row.computed = calculation(row.computed)
      }
    })
  }
  await check('Вычисляемые столбцы', () => verifyDependencies(columns))

  const activeTableRows = tables.filter(table => !table.archived && !groups.get(table.sectionId)!.archived)
  const activeTableIds = new Set(activeTableRows.map(table => table.id))
  const activeFields = byId(columns.filter(field => !field.archived && activeTableIds.has(field.collectionId)))
  const allFields = byId(columns)
  await validateTableSettings(tx, tables, allFields, optionRows)
  const byCollection = Map.groupBy(columns, row => row.collectionId)
  const bySection = Map.groupBy(tables, row => row.sectionId)
  const allTables = new Map(tables.map(meta => [meta.id, { meta, fields: byId(byCollection.get(meta.id) ?? []) }]))
  const activeTables = new Map(activeTableRows.map(meta => [meta.id, {
    meta, fields: byId((byCollection.get(meta.id) ?? []).filter(field => !field.archived)),
  }]))
  const active = lookup(activeTables, activeFields, byId(links.filter(row => !row.archived
    && activeTableIds.has(row.sourceCollectionId) && activeTableIds.has(row.targetCollectionId))), false)
  const historical = lookup(allTables, allFields, byId(links), true)
  const localAccess = new Map<string, ChatAccess>()
  function sectionAccess(sectionId: string) {
    let access = localAccess.get(sectionId)
    if (!access) {
      access = new RestoredAccess(tx, '', sectionId)
      const collections = bySection.get(sectionId) ?? []
      access.preload({ collections, fields: collections.flatMap(row => byCollection.get(row.id) ?? []) })
      localAccess.set(sectionId, access)
    }
    return access
  }

  for (const table of tables) {
    const catalog = activeTableIds.has(table.id) ? active : historical
    await check(`Таблица «${table.name}»`, async () => {
      if (table.titleFieldId) validateCollectionField(table.id, catalog.field(table.titleFieldId), 'title')
      if (table.excludeFromTotalsFieldId) validateCollectionField(table.id, catalog.field(table.excludeFromTotalsFieldId), 'exclusion')
      if (!table.event) return
      await validateEventSpec(tx, table.id, table.event, undefined, catalog)
      const obligation = table.event.obligation
      if (obligation?.includePast && obligation.start) invalid('У срока с учётом прошлых действий нет начальной границы.')
      if (catalog.historical && obligation) validateArchivedObligation(table.id, table.sectionId, obligation, catalog)
    })
  }
  for (const field of columns) {
    const catalog = activeFields.has(field.id) ? active : historical
    await check(`Столбец «${field.name}»`, async () => {
      const target = field.targetCollectionId ? catalog.collection(field.targetCollectionId) : undefined
      if (field.inside) validateInside(field, field.inside, catalog.collection(field.collectionId), target, catalog.fields(field.collectionId))
      if (!field.computed) return
      const definition = field.computed
      if ('technicalFor' in definition && definition.technicalFor) {
        const owner = historical.field(definition.technicalFor)
        if (owner.id === field.id || owner.collectionId !== field.collectionId || owner.type !== field.type || owner.unit !== field.unit) {
          invalid('Служебный свод должен относиться к другому столбцу того же типа и единицы в этой таблице.')
        }
      }
      const result = await validateComputedField(tx, field.collectionId, definition, undefined, field.id, catalog)
      const numeric = (type: string) => type === 'integer' || type === 'decimal'
      const unitMatches = (result.unit ?? null) === field.unit || ('previousMovement' in result && field.unit === null)
      if ((result.type !== field.type && !('op' in definition && numeric(result.type) && numeric(field.type)))
        || !unitMatches) {
        invalid('Сохранённые тип и единица не совпадают с вычислением столбца.')
      }
    })
  }
  for (const option of optionRows) {
    if (historical.field(option.fieldId).type !== 'choice') invalid(`Вариант «${option.name}» принадлежит столбцу без выбора.`)
  }

  for (const { meta, fields } of activeTables.values()) {
    await validateRequiredFields(tx, meta, [...fields.values()])
    if (meta.event) await check(`События таблицы «${meta.name}»`, () => validateEventRows(tx, meta.id, meta.event!, fields))
  }
  await check('Настройка обязательств', () => validateSchedules(tx, schedulesFrom(activeTables), calendar))

  for (const row of goalRows) {
    await check(`Цель «${row.name}»`, async () => {
      const section = customSection(row.sectionId)
      const catalog = row.archived || section.archived ? historical : active
      const query = parseStored(goal, row.query)
      const period = parse(goalPeriodSchema, row.period)
      parse(goalDirection, row.direction)
      parse(currency, row.currency)
      const { unit, monetary } = await validateGoalQuery(tx, query, period, sectionAccess(row.sectionId), catalog)
      if (unit !== row.unit || monetary !== Boolean(row.currency)) invalid('Единица или валюта не соответствует показателю цели.')
      const versions = targets.get(row.id) ?? []
      if (!versions.some(version => version.from === initialGoalTargetDate)) invalid('Нет исходного значения цели.')
      for (const { from, amount } of versions) {
        const number = parse(decimalSchema, amount)
        goalTargetAmount(number, query.aggregate, row.currency)
        if (from === initialGoalTargetDate) continue
        const date = new Date(`${from}T00:00:00Z`)
        if (goalPeriods(period, 'UTC', date)[0]?.from !== from) invalid('Дата версии цели должна совпадать с началом периода.')
      }
    })
  }
  for (const row of widgetRows) {
    await check(`Виджет «${row.title}»`, () => {
      const section = customSection(row.sectionId)
      return validateWidget(tx, row, row.archived || section.archived ? historical : active, calendar, sectionAccess(row.sectionId))
    })
  }
  for (const row of templates) {
    await check(`Шаблон «${row.name}»`, () => {
      customSection(row.sectionId)
      const root = parse(widgetBlockSchema, row.root)
      const bindings = Object.fromEntries([...widgetSlots(root)].map(slot => [slot,
        { kind: 'query', query: { collectionId: row.sectionId } },
      ]))
      parse(widgetDefinitionSchema, { root, style: row.style, bindings })
    })
  }
}

function validateArchivedObligation(collectionId: string, sectionId: string, obligation: NonNullable<EventSpec['obligation']>, catalog: CatalogLookup) {
  const action = catalog.field(obligation.linkFieldId)
  const target = obligation.objectFieldId ? catalog.field(obligation.objectFieldId).targetCollectionId : collectionId
  if (action.type !== 'link' || !target || action.targetCollectionId !== target || action.collectionId === collectionId
    || catalog.collection(action.collectionId).sectionId !== sectionId) {
    invalid('Для обязательства нужна ссылка из таблицы исполнений того же раздела.')
  }
  if (obligation.priorityFieldId) {
    const priority = catalog.field(obligation.priorityFieldId)
    if (priority.type !== 'integer' || priority.collectionId !== collectionId) invalid('Для приоритета выберите целое число в таблице обязательств.')
  }
  if (obligation.sourceFieldId) {
    const source = catalog.field(obligation.sourceFieldId)
    if (source.type !== 'link' || source.id === action.id || source.collectionId !== action.collectionId
      || catalog.collection(source.targetCollectionId!).sectionId !== sectionId) invalid('Источник должен ссылаться на таблицу этого раздела.')
  }
}
