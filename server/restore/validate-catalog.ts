import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { rollupSchema, type ComputedField } from '../../shared/commands'
import { eventSchema } from '../../shared/events'
import { decimalSchema } from '../../shared/fields'
import { formulaFields, formulaSchema, type FormulaInput, type FormulaNode } from '../../shared/formula'
import { goalPeriodSchema } from '../../shared/goal-period'
import { goalDirection, goalQuery, storedCurrentGoal } from '../../shared/goals'
import { isTableColumnField } from '../../shared/table-columns'
import { widgetBlockSchema, widgetDefinitionSchema, widgetSlots } from '../../shared/widgets'
import type { Tx } from '../db'
import { collections, fields, goals, goalTargets, options, relations, sections, tableFilters, widgets, widgetTemplates, type Field } from '../db/schema'
import { validateArchivedObligation } from '../engine/archived-obligation'
import { byId, catalogViews } from '../engine/catalog-view'
import { resultFitsField } from '../engine/formula-inputs'
import { validateCollectionField } from '../engine/catalog'
import { parse } from '../engine/errors'
import { validateEventSpec } from '../engine/event-config'
import { validateEventRows } from '../engine/event-data'
import { validateRequiredFields } from '../engine/required-fields'
import { allowedAggregates } from '../engine/field-types'
import { goalPeriods } from '../engine/goal-period'
import { initialGoalTargetDate } from '../engine/goals'
import { goalTargetAmount, validateGoalQuery } from '../engine/goal-source'
import { validateInside } from '../engine/inside'
import { historicalFilterReferences, validateHistoricalFilterChoices } from '../engine/table-filters'
import { validateSchedules } from '../engine/obligation-data'
import { schedulesFrom } from '../engine/obligation-query'
import { validateComputedField } from '../engine/query'
import { computedQuery, queryFieldIds } from '../engine/query/computed'
import { queryCalendar } from '../engine/query/filters'
import { ChatAccess } from '../engine/scope'
import { bindingColumns, validateWidget } from './validate-bindings'
import { latestFormatVersion } from './format'
import { check, invalid, parseStored } from './validation'

const id = z.uuid().refine(value => value === value.toLowerCase(), 'Ожидается UUID в нижнем регистре.')
const unit = z.string().min(1).max(64).refine(value => value === value.trim()).nullable()
const currency = z.string().regex(/^[A-Z]{3}$/).nullable()
const event = eventSchema(id)
const goal = z.union([goalQuery(id), storedCurrentGoal])
const formula = formulaSchema(id)
const rollup = rollupSchema(id).extend({
  baseline: z.strictObject({ valueFieldId: id, atFieldId: id, operation: z.enum(['add', 'subtract']) }).optional(),
  technicalFor: id.optional(), technicalRole: z.literal('input').optional(),
})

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
      const references = historicalFilterReferences(available, view)
      validateHistoricalFilterChoices(references.choices, choices)
      for (const { id, target } of references.links) links.push({ id, target })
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

export async function validateCatalog(tx: Tx, timeZone: string, now: Date, formatVersion = latestFormatVersion) {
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

  const ids = new Set([...groups.values()].filter(row => !row.archived).map(row => row.id))
  const views = catalogViews(tables, columns, links, ids)
  const { catalog: active, fields: activeFields, eventTables: activeTables } = views.active
  const { catalog: historical, fields: allFields, byCollection } = views.history
  await validateTableSettings(tx, tables, allFields, optionRows)
  const bySection = Map.groupBy(tables, row => row.sectionId)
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
    const catalog = activeTables.has(table.id) ? active : historical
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
      if ('technicalRole' in definition && definition.technicalRole) {
        if (!definition.technicalFor || definition.baseline) invalid('Проверьте назначение служебного входа формулы.')
        const owner = catalog.field(definition.technicalFor)
        if (owner.collectionId !== field.collectionId || owner.id === field.id) invalid('Свод и его расчёт должны быть в одной таблице.')
        if (!field.archived && (!owner.computed || !('op' in owner.computed)
          || !formulaFields(owner.computed).some(ref => ref.fieldId === field.id && !ref.via))) {
          invalid('Служебный вход должен использоваться в формуле своего столбца.')
        }
      }
      else if ('technicalFor' in definition && definition.technicalFor) {
        const owner = historical.field(definition.technicalFor)
        if (owner.id === field.id || owner.collectionId !== field.collectionId || owner.type !== field.type || owner.unit !== field.unit) {
          invalid('Служебный свод должен относиться к другому столбцу того же типа и единицы в этой таблице.')
        }
      }
      const result = await validateComputedField(tx, field.collectionId, definition, undefined, field.id, catalog)
      if (!resultFitsField(field, result)) {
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
      const access = sectionAccess(row.sectionId)
      if ('kind' in query) {
        if (formatVersion < 6 || period !== 'all' || (row.direction === 'atMost') !== (query.start !== undefined)) {
          invalid('Для цели по текущему числу проверьте период и начальное значение.')
        }
        const { formulaColumn } = bindingColumns(tx, catalog, calendar, access)
        const column = await formulaColumn(query.binding)
        if ((column.unit ?? null) !== row.unit || (column.type === 'money') !== !!row.currency) {
          invalid('Валюта или единица цели не подходит для результата формулы.')
        }
        const versions = targets.get(row.id) ?? []
        if (versions.length !== 1 || versions[0]!.from !== initialGoalTargetDate) invalid('Цели по текущему числу нужно одно число.')
        goalTargetAmount(parse(decimalSchema, versions[0]!.amount), undefined, row.currency)
        return
      }
      const { unit, monetary } = await validateGoalQuery(tx, query, period, access, catalog)
      if (unit !== row.unit || monetary !== Boolean(row.currency)) invalid('Единица или валюта не соответствует показателю цели.')
      const versions = targets.get(row.id) ?? []
      if (!versions.some(version => version.from === initialGoalTargetDate)) invalid('Нет исходного значения цели.')
      for (const { from, amount } of versions) {
        const number = parse(decimalSchema, amount)
        goalTargetAmount(number, query.aggregate, row.currency)
        // После смены периода сохраняются даты версий прежнего периода.
        if (from === initialGoalTargetDate || formatVersion >= 6) continue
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
