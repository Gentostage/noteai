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

async function widgetUsingRecord(tx: Tx, active: Widget[], collectionId: string, recordId: string) {
  const users = active.map(widget => ({
    widget,
    references: Object.values(widget.bindings)
      .filter(binding => binding.kind === 'formula')
      .flatMap(binding => widgetRecordReferences(widgetInputs(binding)))
      .filter(ref => ref.recordId === recordId),
  }))
  const targets = await widgetLinkTargets(tx, users.flatMap(user => user.references))
  return users.find(({ references }) => references.some(ref => widgetRecordTable(ref, targets) === collectionId))?.widget
}

export async function checkQueryDependencies(
  tx: Tx, target: CatalogKind | 'conversion' | { recordCollectionId: string }, id: string,
  scope?: Set<string>, access?: ChatAccess, archivedSection?: string,
) {
  // При архивировании раздела его обзор уходит из навигации вместе с ним.
  const kind = typeof target === 'string' ? target : 'record'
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
      case 'record': return query.sinceLast?.markerValue === id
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
  })) ?? (typeof target === 'object' ? await widgetUsingRecord(tx, active, target.recordCollectionId, id.toLowerCase()) : undefined)
  if (widget) {
    await access?.widget(widget)
    const graph = widget.root.kind === 'chart'
    throw new EngineError('DEPENDENCY', `Объект используется ${graph ? 'графиком' : 'виджетом'} «${widget.title}».`,
      { id, widgetId: widget.id, ...(graph && { chartId: widget.id }) })
  }
  if (kind === 'relation') return
  if (kind !== 'record') {
    const activeGoals = await tx.select().from(goals).where(eq(goals.archived, false))
    const goal = activeGoals.find(g => g.sectionId !== archivedSection && dependsOn(goalRows(g.query)))
    if (goal) {
      access?.section(goal.sectionId)
      throw new EngineError('DEPENDENCY', `Сначала уберите цель «${goal.name}», которая использует эти данные.`,
        { id, goalId: goal.id })
    }
  }
  const computed = await tx.select({
    id: fields.id, name: fields.name, collectionId: fields.collectionId, definition: fields.computed,
  }).from(fields).where(and(eq(fields.archived, false), isNotNull(fields.computed)))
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
    throw new EngineError('DEPENDENCY', `Объект нужен для вычисляемого столбца «${dependent.name}».`, {
      id, fieldId: dependent.id,
    })
  }
}
