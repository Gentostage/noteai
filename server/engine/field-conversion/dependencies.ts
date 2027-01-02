import { eq } from 'drizzle-orm'
import { formulaFields } from '../../../shared/formula'
import type { Tx } from '../../db'
import { collections, fields, relations, sections, tableFilters, type Field } from '../../db/schema'
import { validateArchivedObligation } from '../archived-obligation'
import { validateCollectionField, type CatalogLookup } from '../catalog'
import { catalogViews } from '../catalog-view'
import { EngineError } from '../errors'
import { validateEventSpec } from '../event-config'
import { eventFieldRole } from '../event-dependencies'
import { retainedFields, resultFitsField } from '../formula-inputs'
import { validateInside } from '../inside'
import { schedulesFrom } from '../obligation-query'
import { validateComputedField } from '../query'
import { computedQuery, queryFieldIds } from '../query/computed'
import { queryCalendar } from '../query/filters'
import { validateSavedFilter } from '../table-filters'
import { checkDependency, checkInputDependencies, checkQueryReferences, checkReferenceFilters, conversionAccess, usesField } from './input-dependencies'

export async function checkConversionDependencies(tx: Tx, before: Field, after: Field, timeZone: string, now: Date) {
  const tables = await tx.select().from(collections)
  const current = tables.find(table => table.id === before.collectionId)!
  // Для ссылки на новую таблицу проверяем устройство будущего каталога.
  if (after.targetCollectionId && !tables.some(table => table.id === after.targetCollectionId)) {
    tables.push({
      ...current, id: after.targetCollectionId, name: after.name, titleFieldId: null,
      excludeFromTotalsFieldId: null, event: null, columns: null,
    })
  }
  const columns = retainedFields(await tx.select().from(fields)).map(field => field.id === before.id ? after : field)
  const links = await tx.select().from(relations)
  const activeSections = new Set((await tx.select({ id: sections.id }).from(sections).where(eq(sections.archived, false))).map(row => row.id))
  const { active, history } = catalogViews(tables, columns, links, activeSections)

  for (const [fieldId, role, label] of [
    [current.titleFieldId, 'title', 'Название записи'],
    [current.excludeFromTotalsFieldId, 'exclusion', 'Исключение из итогов'],
  ] as const) {
    if (fieldId !== before.id) continue
    await checkDependency(`«${label}» в таблице «${current.name}» использует столбец «${before.name}»`,
      'Назначьте для этой роли другой столбец.', () => validateCollectionField(current.id, after, role))
  }

  let eventChanged = false
  for (const table of tables) {
    const { event } = table
    const role = event && eventFieldRole(event, before.id)
    if (!event || !role) continue
    const { catalog } = active.collections.has(table.id) ? active : history
    await checkDependency(`Столбец «${before.name}» нужен для ${role} в таблице «${table.name}»`,
      'Сначала измените назначение или добавьте отдельный столбец.', async () => {
        await validateEventSpec(tx, table.id, event, undefined, catalog)
        if (catalog.historical && event.obligation) validateArchivedObligation(table.id, table.sectionId, event.obligation, catalog)
      })
    if (active.collections.has(table.id)) eventChanged = true
  }
  if (eventChanged) {
    const eventTables = new Map([...active.eventTables].filter(([, table]) => table.meta.sectionId === current.sectionId))
    await checkDependency(`Сроки и исполнения раздела используют столбец «${before.name}» таблицы «${current.name}»`,
      'Измените настройку срока или добавьте отдельный столбец.', () => { schedulesFrom(eventTables) })
  }

  for (const field of columns) {
    const { id, computed } = field
    const view = active.fields.has(id) ? active : history
    const inside = id === before.id ? before.inside : field.inside
    if (inside && (id === before.id || inside.groupFieldId === before.id || inside.orderFieldId === before.id)) {
      await checkDependency(`Для строк внутри записи в столбце «${field.name}» используется столбец «${before.name}»`,
        'Измените или снимите настройку строк внутри записи.', () => {
          const target = field.targetCollectionId ? view.catalog.collection(field.targetCollectionId) : undefined
          validateInside(field, inside, view.catalog.collection(field.collectionId), target, view.catalog.fields(field.collectionId))
        })
    }
    if (!computed) continue
    const query = 'op' in computed ? undefined : computedQuery(computed)
    const depends = 'op' in computed ? formulaFields(computed).some(ref => usesField(ref, before.id))
      : computed.zeroFieldId === before.id || queryFieldIds(query!).has(before.id)
    if (!depends) continue
    const owner = 'technicalFor' in computed && computed.technicalFor ? history.fields.get(computed.technicalFor) : undefined
    const label = owner?.name ?? field.name
    const archived = (owner ?? field).archived || !active.collections.has(field.collectionId)
    await checkDependency(`${archived ? 'Архивный расчёт' : 'Расчёт'} «${label}» использует столбец «${before.name}»`,
      archived ? 'Добавьте отдельный столбец.' : 'Измените расчёт или добавьте отдельный столбец.', async () => {
        if (query) checkQueryReferences(query, before, after)
        const result = await validateComputedField(tx, field.collectionId, computed, undefined, field.id, view.catalog)
        if (!resultFitsField(field, result)) {
          throw new EngineError('VALIDATION', 'Тип или единица результата перестанет соответствовать сохранённому расчёту.')
        }
      })
  }

  for (const filter of await tx.select().from(tableFilters).where(eq(tableFilters.archived, false))) {
    if (filter.groupBy !== before.id && !filter.filter.some(condition => usesField(condition.field, before.id))) continue
    await checkDependency(`Отбор «${filter.name}» использует столбец «${before.name}»`,
      'Измените условия или группировку отбора.', () => {
        checkReferenceFilters(filter.filter, before, after)
        validateSavedFilter(history, history.catalog.collection(filter.collectionId), filter, true)
      })
  }

  const sectionViews = new Map<string, { catalog: CatalogLookup, access: ReturnType<typeof conversionAccess> }>()
  await checkInputDependencies(tx, before, after, queryCalendar(timeZone, now), sectionId => {
    const saved = sectionViews.get(sectionId)
    if (saved) return saved
    const view = activeSections.has(sectionId) ? active : history
    const scope = [...view.collections.values()].filter(table => table.sectionId === sectionId)
    const ids = new Set(scope.map(table => table.id))
    const result = {
      catalog: view.catalog,
      access: conversionAccess(tx, sectionId, {
        collections: scope, fields: [...view.fields.values()].filter(field => ids.has(field.collectionId)),
      }),
    }
    sectionViews.set(sectionId, result)
    return result
  })
}
