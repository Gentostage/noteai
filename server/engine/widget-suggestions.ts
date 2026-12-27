import { createHash } from 'node:crypto'
import { and, eq, inArray } from 'drizzle-orm'
import { hiddenPreviewFields } from '../../shared/record-labels'
import { querySchema, type Query } from '../../shared/query'
import { widgetDefinitionSchema, type WidgetBinding, type WidgetBlock, type WidgetMeta } from '../../shared/widgets'
import type { Tx } from '../db'
import { collections, fields, type Field } from '../db/schema'
import { parse } from './errors'
import { executeQuery } from './query'
import type { QueryCalendar } from './query/events'
import { ChatAccess, isScopeViolation } from './scope'
import { builtIn } from './widget-layout'

type Calendar = QueryCalendar
type Table = typeof collections.$inferSelect & { fields: Field[] }

// Версия 0 существует только на чтении. Смена структуры даёт другой ID,
// чтобы старая кнопка редактирования не затронула новую подборку.
function suggestionId(spec: object) {
  const hex = createHash('sha256').update(JSON.stringify(spec)).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

function dateOf(t: Table) {
  return t.fields.find(f => f.id === t.event?.dateFieldId)
    ?? t.fields.find(f => f.type === 'date' || f.type === 'datetime')
}

function latest(t: Table, labelFieldId?: string): Query {
  const date = dateOf(t)
  const title = t.fields.find(f => f.id === t.titleFieldId) ?? t.fields.find(f => f.type === 'text')
    ?? t.fields.find(f => f.id === labelFieldId)
    ?? t.fields.find(f => f.type === 'link' || f.type === 'choice')
  const measure = t.fields.find(f => f.id === t.event?.valueFieldId) ?? t.fields.find(f => f.type === 'money')
    ?? t.fields.find(f => f.type === 'integer' || f.type === 'decimal')
  const visible = [...new Set([title, date, measure, ...t.fields].filter((f): f is Field => !!f))].slice(0, 3)
  const select = visible.map(({ id }, i) => ({ key: 'column' + i, field: { fieldId: id } }))
  const sort = select.find(s => s.field.fieldId === date?.id)
  return querySchema.parse({
    collectionId: t.id, select, limit: 5,
    ...(t.event?.dateFieldId && { timeline: 'current' }),
    orderBy: sort ? [{ key: sort.key, direction: 'desc' }, { key: 'createdAt', direction: 'desc' }] : [],
  })
}

async function sources(tx: Tx, sectionId: string, access: ChatAccess, page: Calendar['page']) {
  const local = page?.catalog.collections.filter(c => c.sectionId === sectionId) ?? await tx.select().from(collections)
    .where(and(eq(collections.sectionId, sectionId), eq(collections.archived, false))).orderBy(collections.position)
  const ids = local.map(t => t.id)
  const candidates = page?.catalog.fields.filter(f => ids.includes(f.collectionId)) ?? await tx.select().from(fields)
    .where(and(inArray(fields.collectionId, ids), eq(fields.archived, false))).orderBy(fields.position)
  const hidden = hiddenPreviewFields({ collections: local, fields: candidates })
  const visible: Field[] = []
  for (const field of candidates) {
    if (hidden.has(field.id)) continue
    if (field.targetCollectionId && !ids.includes(field.targetCollectionId)) continue
    if (field.computed) {
      try { await access.computed(field.computed) }
      catch (error) {
        if (isScopeViolation(error)) continue
        throw error
      }
    }
    visible.push(field)
  }
  return local.map(t => ({ ...t, fields: visible.filter(f => f.collectionId === t.id) }))
}

export async function suggestWidgets(tx: Tx, sectionId: string, calendar: Calendar, scope?: ChatAccess) {
  const access = scope?.publishedIn(sectionId) ?? new ChatAccess(tx, '', sectionId)
  if (calendar.page) access.preload(calendar.page.catalog)
  const tables = await sources(tx, sectionId, access, calendar.page)
  const items: WidgetMeta[] = []
  function add(spec: Pick<WidgetMeta, 'title' | 'root' | 'style' | 'bindings'>) {
    const position = items.length + 1
    const { title, ...definition } = spec
    items.push({
      ...parse(widgetDefinitionSchema, definition), title, id: suggestionId({ sectionId, spec }),
      sectionId, position, pinned: false, version: 0, automatic: true,
    })
  }
  function list(title: string, query: Query) {
    add({ title, ...builtIn('list'), bindings: { data: { kind: 'query', query } } })
  }

  // Свод с отметкой уже задаёт связанную запись, величину, признак и дату.
  for (const table of tables) {
    const total = table.fields.find(f => f.computed && 'aggregate' in f.computed && f.computed.aggregate === 'sum' && f.computed.sinceLast)
    const rollup = total?.computed
    if (!total || !rollup || !('aggregate' in rollup) || rollup.aggregate !== 'sum' || !rollup.sinceLast || !rollup.fieldId) continue
    const source = tables.find(t => t.id === rollup.sourceCollectionId)
    if (!source) continue
    const { markerFieldId, markerValue } = rollup.sinceLast
    const marker = source.fields.find(f => f.id === markerFieldId)
    const value = source.fields.find(f => f.id === (source.event?.valueFieldId ?? rollup.fieldId))
    if (!value || !marker || !['link', 'choice'].includes(marker.type)) continue
    const dateFieldId = source.event?.dateFieldId ?? rollup.sinceLast.dateFieldId
    const owners = await executeQuery(tx, querySchema.parse({ collectionId: table.id, limit: 1000,
      orderBy: [{ key: 'createdAt', direction: 'asc' }] }), calendar, access)
    const names = table.fields.find(f => f.id === table.titleFieldId) ?? table.fields.find(f => f.type === 'text')
    for (const [i, owner] of owners.rows.entries()) {
      if (typeof owner.id !== 'string') continue
      const record = { kind: 'record', collectionId: table.id, recordId: owner.id } as const
      const bindings: Record<string, WidgetBinding> = { value: { ...record, fieldId: total.id } }
      if (names) bindings.name = { ...record, fieldId: names.id }
      const layout = builtIn('card', Object.keys(bindings))
      layout.style.background = (['blue', 'ink', 'green', 'plum'] as const)[i % 4]!
      add({ ...layout, title: total.name, bindings })
    }
    list(`Уменьшения за месяц · ${marker.name}`, querySchema.parse({
      collectionId: source.id,
      excludeMarked: true,
      ...(source.event?.dateFieldId && { timeline: 'current' }),
      groupBy: [{ key: 'category', field: { fieldId: markerFieldId } }],
      filters: [
        { op: 'inDateRange', field: { fieldId: dateFieldId }, value: { kind: 'thisMonth' } },
        { op: 'lt', field: { fieldId: value.id }, value: value.type === 'integer' ? 0 : '0' },
        { op: 'ne', field: { fieldId: markerFieldId }, value: markerValue },
      ],
      aggregates: [{ key: 'amount', field: { fieldId: value.id }, op: 'sum' }],
      orderBy: [{ key: 'amount', direction: 'asc' }], limit: 5,
    }))
    list(`Последние записи · ${source.name}`, latest(source, markerFieldId))
    return items
  }

  // У разности с количеством справа есть готовые источники для прогресса.
  for (const table of tables) {
    const remaining = table.fields.find(f => f.computed && 'op' in f.computed && f.computed.op === 'subtract')
    const formula = remaining?.computed
    if (!remaining || !formula || !('op' in formula) || formula.op !== 'subtract') continue
    const { left, right } = formula
    if (left.op !== 'field' || left.via || right.op !== 'field' || right.via) continue
    const used = table.fields.find(f => f.id === right.fieldId)?.computed
    if (!used || !('aggregate' in used) || used.aggregate !== 'count') continue
    const source = tables.find(t => t.id === used.sourceCollectionId)
    if (!source) continue
    const title = table.fields.find(f => f.id === table.titleFieldId) ?? table.fields.find(f => f.type === 'text')
    const select = Object.entries({ value: remaining.id, used: right.fieldId, limit: left.fieldId, name: title?.id })
      .flatMap(([key, fieldId]) => fieldId ? [{ key, field: { fieldId } }] : [])
    const query = querySchema.parse({ collectionId: table.id, select, limit: 1 })
    const bindings = Object.fromEntries(select.map(({ key }) => [key, { kind: 'query' as const, key, query }]))
    const layout = builtIn('card', Object.keys(bindings))
    layout.style.background = 'green'
    const dots: WidgetBlock = { id: 'used', kind: 'dots', slot: 'used', limit: 'limit' }
    if ('children' in layout.root) layout.root.children.push(dots)
    add({ title: remaining.name, bindings, ...layout })
    list(source.name, latest(source))
    return items
  }

  const score = (table: Table) => (dateOf(table) ? 5 : 0) + Math.min(table.fields.length, 4)
  const first = tables.toSorted((a, b) => score(b) - score(a))[0]
  if (!first) return items
  add({
    title: first.name, ...builtIn('number'),
    bindings: { value: { kind: 'query', query: querySchema.parse({
      collectionId: first.id, aggregates: [{ key: 'count', op: 'count' }],
      ...(first.event?.dateFieldId && { timeline: 'current' }),
    }) } },
  })
  if (first.fields.length) list('Последние записи', latest(first))
  return items
}
