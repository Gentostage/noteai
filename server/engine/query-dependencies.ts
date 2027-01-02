import { and, eq, isNotNull } from 'drizzle-orm'
import { formulaFields } from '../../shared/formula'
import { widgetInputs, type WidgetInput } from '../../shared/widgets'
import type { Tx } from '../db'
import { fields, goals, options, widgets, type Widget } from '../db/schema'
import type { CatalogKind } from './catalog'
import { EngineError } from './errors'
import { computedQuery, goalRows, queryFieldIds, type RowQuery } from './query/computed'
import type { ChatAccess } from './scope'
import { widgetLinkTargets, widgetRecordReferences, widgetRecordTable } from './widget-records'

async function widgetDependency(widget: Widget, id: string, access?: ChatAccess, archivingField = false): Promise<never> {
  await access?.widget(widget)
  const graph = widget.root.kind === 'chart'
  const reason = archivingField
    ? `Столбец используется в ${graph ? 'графике' : 'карточке'} «${widget.title}». Уберите ${graph ? 'график' : 'карточку'} через меню в обзоре раздела.`
    : `Объект используется ${graph ? 'графиком' : 'виджетом'} «${widget.title}».`
  throw new EngineError('DEPENDENCY', reason,
    { id, widgetId: widget.id, ...(graph && { chartId: widget.id }) })
}

function goalDependency(goal: typeof goals.$inferSelect, id: string, access?: ChatAccess, archivingField = false): never {
  access?.section(goal.sectionId)
  const reason = archivingField
    ? `Столбец используется для цели «${goal.name}». Попросите в чате раздела убрать эту цель.`
    : `Сначала уберите цель «${goal.name}», которая использует эти данные.`
  throw new EngineError('DEPENDENCY', reason, { id, goalId: goal.id })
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
  const activeGoals = await tx.select().from(goals).where(eq(goals.archived, false))
  const users = [
    ...active.map(widget => ({
      widget,
      references: Object.values(widget.bindings)
        .filter(binding => binding.kind === 'formula')
        .flatMap(binding => widgetRecordReferences(widgetInputs(binding))),
    })),
    ...activeGoals.map(goal => ({
      goal,
      references: widgetRecordReferences('kind' in goal.query
        ? widgetInputs(goal.query.binding)
        : [{ kind: 'query', query: goalRows(goal.query) }]),
    })),
  ].map(user => ({ ...user, references: user.references.filter(ref => ids.has(ref.recordId)) }))
  const targets = await widgetLinkTargets(tx, users.flatMap(user => user.references))
  for (const user of users) {
    const ref = user.references.find(item => widgetRecordTable(item, targets) === collectionId)
    if (!ref) continue
    if ('widget' in user) await widgetDependency(user.widget, ref.recordId, access)
    else goalDependency(user.goal, ref.recordId, access)
  }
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
  function inputDependsOn(binding: WidgetInput) {
    if (binding.kind === 'query') {
      const { query } = binding
      // Прямые привязки и select остаются рабочими, сортировка по вычисляемому значению недоступна.
      if (kind === 'conversion' && query.orderBy.some(order =>
        query.select.some(item => item.key === order.key && item.field.fieldId === id))) return true
      return dependsOn(query)
    }
    return (kind === 'field' && binding.fieldId === id) || (kind === 'collection' && binding.collectionId === id)
  }
  const widget = active.find(w => w.sectionId !== archivedSection
    && Object.values(w.bindings).flatMap(widgetInputs).some(inputDependsOn))
  if (widget) await widgetDependency(widget, id, access, kind === 'field')
  const activeGoals = await tx.select().from(goals).where(eq(goals.archived, false))
  const [option] = kind === 'option' ? await tx.select({ fieldId: options.fieldId }).from(options).where(eq(options.id, id)) : []
  const goal = activeGoals.find(g => {
    if (g.sectionId === archivedSection) return false
    if (!('kind' in g.query)) return kind !== 'relation' && dependsOn(goalRows(g.query))
    const inputs = widgetInputs(g.query.binding)
    return kind === 'option'
      ? widgetRecordReferences(inputs).some(ref => ref.recordId === id && 'fieldId' in ref && ref.fieldId === option?.fieldId)
      : inputs.some(inputDependsOn)
  })
  if (goal) goalDependency(goal, id, access, kind === 'field')
  if (kind === 'relation') return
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
    const source = dependent.definition
    const owner = source && 'technicalFor' in source && source.technicalFor
    const visible = (owner && computed.find(field => field.id === owner)) || dependent
    let reason = `Объект нужен для вычисляемого столбца «${visible.name}».`
    if (kind === 'field') {
      const calculation = visible.definition && 'op' in visible.definition ? 'формулы' : 'свода'
      reason = `Столбец нужен для ${calculation} «${visible.name}». Попросите в чате раздела изменить расчёт или убрать вычисляемый столбец в архив.`
    }
    throw new EngineError('DEPENDENCY', reason, {
      id, fieldId: visible.id,
    })
  }
}
