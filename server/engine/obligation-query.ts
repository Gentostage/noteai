import { and, eq, inArray, sql } from 'drizzle-orm'
import type { EventSpec } from '../../shared/events'
import type { Tx } from '../db'
import { collections, fields, sections, type Field } from '../db/schema'
import { EngineError } from './errors'
import { column, currencyColumn, table } from './names'
import { throughNow, type QueryCalendar } from './query/events'

type Dated = EventSpec & { dateFieldId: string, valueFieldId: string }
export type Schedule = {
  sectionId: string
  collectionId: string
  event: Dated & { obligation: NonNullable<EventSpec['obligation']> }
  date: Field
  value: Field
  link: Field
  priority?: Field
  label?: Field
  actionEvent: Dated
  actionDate: Field
  actionValue: Field
  actionLabel?: Field
  source?: Field
  origin?: { event: EventSpec, value: Field, received?: Field }
}
export type EventTable = { meta: typeof collections.$inferSelect, fields: Map<string, Field> }

export async function eventCatalog(tx: Tx, section?: string | string[]) {
  const active = await tx.select({ meta: collections, field: fields }).from(collections)
    .innerJoin(sections, eq(sections.id, collections.sectionId))
    .leftJoin(fields, and(eq(fields.collectionId, collections.id), eq(fields.archived, false)))
    .where(and(eq(collections.archived, false), eq(sections.archived, false),
      section ? inArray(collections.sectionId, Array.isArray(section) ? section : [section]) : undefined))
  const catalog = new Map<string, EventTable>()
  for (const { meta, field } of active) {
    const entry = catalog.get(meta.id) ?? { meta, fields: new Map<string, Field>() }
    if (field) entry.fields.set(field.id, field)
    catalog.set(meta.id, entry)
  }
  return catalog
}

function invalid(message: string): never {
  throw new EngineError('VALIDATION', message)
}

function required(table: EventTable, id?: string): Field {
  const field = id && table.fields.get(id)
  if (!field || field.computed) invalid('Для обязательства и исполнения нужны доступные вводимые столбцы соответствующих таблиц.')
  return field
}

function sameMeasure(a: Field, b: Field) {
  return a.type === b.type && a.unit === b.unit
}

export function schedulesFrom(catalog: Map<string, EventTable>) {
  const byField = new Map<string, EventTable>()
  for (const item of catalog.values()) for (const id of item.fields.keys()) byField.set(id, item)
  const schedules: Schedule[] = []
  for (const parent of catalog.values()) {
    const { id, sectionId, event } = parent.meta
    if (!event?.obligation) continue
    const { linkFieldId, sourceFieldId, priorityFieldId } = event.obligation
    const actions = byField.get(linkFieldId)
    if (!event.dateFieldId || !event.valueFieldId || !actions || actions.meta.sectionId !== sectionId
      || actions.meta.event?.obligation || !actions.meta.event?.dateFieldId || !actions.meta.event.valueFieldId) {
      invalid('Укажите срок и норму. Исполнения должны быть в другой таблице этого раздела со своей датой действия и величиной.')
    }
    const link = required(actions, linkFieldId)
    if (link.type !== 'link' || link.targetCollectionId !== id) {
      invalid('В linkFieldId нужна ссылка из таблицы исполнений на обязательства.')
    }
    const actionEvent = actions.meta.event as Dated
    const value = required(parent, event.valueFieldId)
    const actionValue = required(actions, actionEvent.valueFieldId)
    if (!sameMeasure(value, actionValue)) invalid('Норма и величина исполнения должны совпадать по типу и единице.')
    const priority = priorityFieldId ? required(parent, priorityFieldId) : undefined
    if (priority && priority.type !== 'integer') invalid('Для приоритета выберите целое число.')
    const schedule: Schedule = {
      sectionId, collectionId: id, event: event as Schedule['event'], date: required(parent, event.dateFieldId), value,
      link, priority, label: event.labelFieldId ? required(parent, event.labelFieldId) : undefined,
      actionEvent, actionDate: required(actions, actionEvent.dateFieldId), actionValue,
      actionLabel: actionEvent.labelFieldId ? required(actions, actionEvent.labelFieldId) : undefined,
    }
    if (sourceFieldId) {
      const field = required(actions, sourceFieldId)
      const origin = field.targetCollectionId && catalog.get(field.targetCollectionId)
      if (field.type !== 'link' || field.id === link.id || !origin || origin.meta.sectionId !== sectionId
        || !origin.meta.event?.valueFieldId || origin.meta.event.obligation) {
        invalid('В sourceFieldId нужна отдельная ссылка из исполнений на исходные события со своей величиной в этом разделе.')
      }
      const total = required(origin, origin.meta.event.valueFieldId)
      const other = origin.meta.event.transfer?.receivedFieldId
      const received = other ? required(origin, other) : undefined
      if (!sameMeasure(total, value) && !(received && sameMeasure(received, value))) {
        invalid('Величина источника и норма должны совпадать по типу и единице.')
      }
      schedule.source = field
      schedule.origin = { event: origin.meta.event, value: total, received }
    }
    const directions = [actionEvent.transfer?.fromFieldId, actionEvent.transfer?.toFieldId]
    if (directions.includes(link.id) || (sourceFieldId && directions.includes(sourceFieldId))) {
      invalid('Для обязательства и источника нужны отдельные ссылки, отличные от направлений перемещения.')
    }
    schedules.push(schedule)
  }
  return schedules
}

export async function loadSchedules(tx: Tx, section?: string | string[]) {
  return schedulesFrom(await eventCatalog(tx, section))
}

export function commonLabel({ label, actionLabel }: Schedule) {
  return label?.type === 'link' && label.targetCollectionId === actionLabel?.targetCollectionId ? actionLabel : undefined
}

// На один срок одна строка независимо от числа частичных исполнений.
// Величина, уже отведённая на будущее, остаётся в «осталось» до даты действия.
export function progressRows(schedule: Schedule, calendar: QueryCalendar) {
  const { collectionId, date, value, priority, link, actionDate, actionValue, label } = schedule
  const created = sql`a.${column(actionDate.id)} <= ${throughNow(actionDate.type, calendar)}`
  const amount = sql`abs(a.${column(actionValue.id)}::numeric)`
  const total = sql`p.${column(value.id)}::numeric`
  const done = sql`coalesce(sum(${amount}) FILTER (WHERE ${created}), 0)`
  const reserved = sql`coalesce(sum(${amount}) FILTER (WHERE NOT (${created})), 0)`
  return sql`SELECT p.id, p.${column(date.id)} AS due,
      ${priority ? sql`p.${column(priority.id)}` : sql`NULL::integer`} AS priority,
      ${label?.type === 'link' ? sql`p.${column(label.id)}` : sql`NULL::uuid`} AS subject,
      ${value.type === 'money' ? sql`p.${currencyColumn(value.id)}` : sql`NULL::text`} AS currency,
      ${total} AS total, ${done} AS done, ${reserved} AS reserved,
      ${total} - ${done} AS remaining, ${total} - ${done} - ${reserved} AS available
    FROM ${table(collectionId)} p
    LEFT JOIN ${table(link.collectionId)} a ON a.${column(link.id)} = p.id AND NOT a.deleted
    WHERE NOT p.deleted GROUP BY p.id`
}
