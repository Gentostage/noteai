import { and, eq, isNotNull } from 'drizzle-orm'
import { formulaFields } from '../../shared/formula'
import { widgetInputs } from '../../shared/widgets'
import type { Tx } from '../db'
import { fields, goals, widgets, type Widget } from '../db/schema'
import type { CatalogKind } from './catalog'
import { EngineError } from './errors'
import { computedQuery, goalRows, queryFieldIds, type RowQuery } from './query/computed'
import type { ChatAccess } from './scope'
import { widgetLinkTargets, widgetRecordReferences, widgetRecordTable } from './widget-records'

async function widgetUsingRecords(tx: Tx, active: Widget[], collectionId: string, ids: ReadonlySet<string>) {
  const users = active.map(widget => ({
    widget,
    references: Object.values(widget.bindings)
      .filter(binding => binding.kind === 'formula')
      .flatMap(binding => widgetRecordReferences(widgetInputs(binding)))
      .filter(ref => ids.has(ref.recordId)),
  }))
  const targets = await widgetLinkTargets(tx, users.flatMap(user => user.references))
  for (const { widget, references } of users) {
    const ref = references.find(item => widgetRecordTable(item, targets) === collectionId)
    if (ref) return { widget, id: ref.recordId }
  }
}

async function widgetDependency(widget: Widget, id: string, access?: ChatAccess, archivingField = false): Promise<never> {
  await access?.widget(widget)
  const graph = widget.root.kind === 'chart'
  const reason = archivingField
    ? `Столбец используется в ${graph ? 'графике' : 'карточке'} «${widget.title}». Уберите ${graph ? 'график' : 'карточку'} через меню в обзоре раздела.`
    : `Объект используется ${graph ? 'графиком' : 'виджетом'} «${widget.title}».`
  throw new EngineError('DEPENDENCY', reason,
    { id, widgetId: widget.id, ...(graph && { chartId: widget.id }) })
}

function computedDefinitions(tx: Tx) {
  return tx.select({ id: fields.id, name: fields.name, collectionId: fields.collectionId, definition: fields.computed })
    .from(fields).where(and(eq(fields.archived, false), isNotNull(fields.computed)))
}

export async function checkRecordQueryDependencies(tx: Tx, collectionId: string, ids: ReadonlySet<string>, access?: ChatAccess) {
  const active = await tx.select().from(widgets).where(eq(widgets.archived, false))
  for (const widget of active) {
    for (const binding of Object.values(widget.bindings).flatMap(widgetInputs)) {
      const marker = binding.kind === 'query' && binding.query.sinceLast?.markerValue
      if (typeof marker === 'string' && ids.has(marker)) await widgetDependency(widget, marker, access)
    }
  }
  const used = await widgetUsingRecords(tx, active, collectionId, ids)
  if (used) await widgetDependency(used.widget, used.id, access)
  for (const field of await computedDefinitions(tx)) {
    const definition = field.definition
    const marker = definition && !('op' in definition) && definition.sinceLast?.markerValue
    if (typeof marker !== 'string' || !ids.has(marker)) continue
    await access?.collection(field.collectionId)
    await access?.computed(definition!)
    throw new EngineError('DEPENDENCY', `Объект нужен для вычисляемого столбца «${field.name}».`, { id: marker, fieldId: field.id })
  }
}

export async function checkQueryDependencies(
  tx: Tx, target: CatalogKind | 'conversion' | { recordCollectionId: string }, id: string,
  scope?: Set<string>, access?: ChatAccess, archivedSection?: string,
) {
  // При архивировании раздела его обзор уходит из навигации вместе с ним.
  if (typeof target === 'object') return checkRecordQueryDependencies(tx, target.recordCollectionId, new Set([id]), access)
  const kind = target
  if (kind === 'section') return
  const active = await tx.select().from(widgets).where(eq(widgets.archived, false))
  const localFields = kind === 'collection'
    ? await tx.select({ id: fields.id }).from(fields).where(eq(fields.collectionId, id))
    : []
  function dependsOn(query: RowQuery) {
    switch (kind) {
      case 'collection': {
        const ids = queryFieldIds(query)
        return query.collectionId === id || localFields.some(f => ids.has(f.id))
      }
      case 'field': return queryFieldIds(query).has(id)
      case 'conversion': return queryFieldIds({ ...query, select: [] }).has(id)
      case 'relation': return query.aggregates.some(agg => 'relationId' in agg && agg.relationId === id)
      case 'option': return query.sinceLast?.markerValue === id || query.filters.some(f => 'value' in f
        && (f.value === id || (Array.isArray(f.value) && f.value.some(value => value === id))))
    }
  }
  const widget = active.find(w => w.sectionId !== archivedSection && Object.values(w.bindings).flatMap(widgetInputs).some(binding => {
    if (binding.kind === 'query') {
      const { query } = binding
      // Прямые привязки и select остаются рабочими, сортировка по вычисляемому значению недоступна.
      if (kind === 'conversion' && query.orderBy.some(order =>
        query.select.some(item => item.key === order.key && item.field.fieldId === id))) return true
      return dependsOn(query)
    }
    return (kind === 'field' && binding.fieldId === id) || (kind === 'collection' && binding.collectionId === id)
  }))
  if (widget) await widgetDependency(widget, id, access, kind === 'field')
  if (kind === 'relation') return
  const activeGoals = await tx.select().from(goals).where(eq(goals.archived, false))
  const goal = activeGoals.find(g => g.sectionId !== archivedSection && dependsOn(goalRows(g.query)))
  if (goal) {
    access?.section(goal.sectionId)
    const reason = kind === 'field'
      ? `Столбец используется для цели «${goal.name}». Попросите в чате раздела убрать эту цель.`
      : `Сначала уберите цель «${goal.name}», которая использует эти данные.`
    throw new EngineError('DEPENDENCY', reason,
      { id, goalId: goal.id })
  }
  const computed = await computedDefinitions(tx)
  const dependent = computed.find(({ collectionId, definition }) => {
    if (scope?.has(collectionId) || !definition) return false
    if ('op' in definition) {
      const refs = formulaFields(definition)
      if (kind === 'field') return refs.some(ref => ref.fieldId === id || ref.via === id)
      return kind === 'collection' && localFields.some(f => refs.some(ref => f.id === ref.fieldId || f.id === ref.via))
    }
    if ((kind === 'field' || kind === 'conversion') && definition.zeroFieldId === id) return true
    return dependsOn(computedQuery(definition))
  })
  if (dependent) {
    await access?.collection(dependent.collectionId)
    await access?.computed(dependent.definition!)
    let reason = `Объект нужен для вычисляемого столбца «${dependent.name}».`
    if (kind === 'field') {
      const calculation = dependent.definition && 'op' in dependent.definition ? 'формулы' : 'свода'
      reason = `Столбец нужен для ${calculation} «${dependent.name}». Попросите в чате раздела изменить расчёт или убрать вычисляемый столбец в архив.`
    }
    throw new EngineError('DEPENDENCY', reason, {
      id, fieldId: dependent.id,
    })
  }
}
