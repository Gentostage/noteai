import { and, eq, inArray, sql, type SQL } from 'drizzle-orm'
import type { EventSpec } from '../../shared/events'
import type { Tx } from '../db'
import { collections, fields, sections, type Field } from '../db/schema'
import { EngineError } from './errors'
import { excludeMarkers } from './event-preview'
import { column, currencyColumn, table } from './names'
import { movementSides, throughNow, type QueryCalendar } from './query/events'
import { baseAlias } from './query/source'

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
  shared?: { object: Field, ordinary?: SQL, directLinks: string[], movement?: ReturnType<typeof sharedMovement> }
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

function invalid(message: string, rule: string, field?: keyof Schedule['event']['obligation']): never {
  const path = field ? `event.obligation.${field}` : 'event.obligation'
  throw new EngineError('VALIDATION', message, {}, `${path}, ${rule}`)
}

function required(table: EventTable, id?: string): Field {
  const field = id && table.fields.get(id)
  if (!field || field.computed) {
    invalid('Для обязательства и исполнения нужны доступные вводимые столбцы соответствующих таблиц.', 'нужны вводимые столбцы')
  }
  return field
}

function sameMeasure(a: Field, b: Field) {
  return a.type === b.type && a.unit === b.unit
}

// По объекту оба значения только читаются как numeric. В отличие от явного
// распределения из источника, записывать часть нормы в целый столбец не нужно.
export function compatibleNorm(a: Field, b: Field) {
  return a.unit === b.unit && (a.type === 'money') === (b.type === 'money')
}

// Проверяем участника по ID, не размножая его, даже если на один и тот же
// объект ведут две ссылки. Допускается и обратная ссылка объекта на участника.
function relatedSide(points: EventTable, objects: EventTable, subject: SQL) {
  const owner = sql`side.owner_id`
  if (points.meta.id === objects.meta.id) return sql`${owner} = ${subject}`
  function linked(source: EventTable, target: EventTable, id: SQL, other: SQL) {
    const links = [...source.fields.values()].filter(f => f.type === 'link' && f.targetCollectionId === target.meta.id)
    if (!links.length) return
    const oneOf = sql.join(links.map(f => sql`p.${column(f.id)}`), sql`, `)
    return sql`EXISTS (SELECT 1 FROM ${table(source.meta.id)} p
      WHERE p.id = ${id} AND NOT p.deleted AND ${other} IN (${oneOf}))`
  }
  const paths = [linked(points, objects, owner, subject), linked(objects, points, subject, owner)]
    .filter((path): path is SQL => !!path)
  return paths.length ? sql.join(paths, sql` OR `) : sql`FALSE`
}

function sharedMovement(
  transfer: NonNullable<EventSpec['transfer']>, schedule: Schedule, actions: EventTable, catalog: Map<string, EventTable>,
) {
  const { actionValue, link, sectionId, event } = schedule
  const ownerId = required(actions, transfer.fromFieldId).targetCollectionId!
  const points = catalog.get(ownerId)
  const objects = catalog.get(link.targetCollectionId!)
  if (points?.meta.sectionId !== sectionId || objects?.meta.sectionId !== sectionId) {
    invalid('Обе стороны перемещения и объект срока должны быть в одном разделе.', 'разные разделы')
  }
  const receivedUnit = transfer.receivedFieldId ? required(actions, transfer.receivedFieldId).unit : actionValue.unit
  const { joins, rows } = movementSides(transfer, actionValue, receivedUnit, ownerId)
  const transferred = sql`${baseAlias}.${column(transfer.toFieldId)} IS NOT NULL`
  let subject = sql`${baseAlias}.${column(link.id)}`
  // Если сами участники являются объектами сроков, направление указывает
  // участника. Для строки без перемещения сохраняем исходную ссылку.
  const { direction } = event.obligation
  if (direction && (link.id === transfer.fromFieldId || link.id === transfer.toFieldId)) {
    const side = direction === 'positive' ? transfer.toFieldId : transfer.fromFieldId
    subject = sql`CASE WHEN ${transferred} THEN ${baseAlias}.${column(side)} ELSE ${subject} END`
  }
  const matches = relatedSide(points, objects, subject)
  // Ровно одна сторона. При нуле или двух совпадениях не выбираем по знаку:
  // проверка плана вернёт ошибку до записи, старые данные останутся читаемыми.
  const join = sql`${joins} LEFT JOIN LATERAL (
    SELECT min(side.amount)::numeric AS amount, min(side.unit) AS unit
    FROM (${rows}) AS side WHERE NOT (${transferred}) OR (${matches})
    HAVING count(*) = 1
  ) selected ON TRUE`
  return { subject, join, transferred }
}

export function schedulesFrom(catalog: Map<string, EventTable>) {
  const byField = new Map<string, EventTable>()
  for (const item of catalog.values()) for (const id of item.fields.keys()) byField.set(id, item)
  const schedules: Schedule[] = []
  const ordinary = excludeMarkers(catalog)
  for (const parent of catalog.values()) {
    const { id, sectionId, event } = parent.meta
    if (!event?.obligation) continue
    const { linkFieldId, objectFieldId, sourceFieldId, priorityFieldId } = event.obligation
    const actions = byField.get(linkFieldId)
    if (!event.dateFieldId || !event.valueFieldId || !actions || actions.meta.sectionId !== sectionId
      || actions.meta.event?.obligation || !actions.meta.event?.dateFieldId || !actions.meta.event.valueFieldId) {
      invalid('Укажите срок и норму. Исполнения должны быть в другой таблице этого раздела со своей датой действия и величиной.',
        'нужна дата и величина в обеих таблицах раздела')
    }
    const link = required(actions, linkFieldId)
    const object = objectFieldId ? required(parent, objectFieldId) : undefined
    if (object) {
      if (object.type !== 'link' || link.type !== 'link' || !object.targetCollectionId ||
        catalog.get(object.targetCollectionId)?.meta.sectionId !== sectionId || object.targetCollectionId !== link.targetCollectionId) {
        invalid('Срок и исполнение должны ссылаться на одну таблицу объектов в этом разделе.',
          'нужна общая таблица объектов', 'objectFieldId')
      }
      if (schedules.some(s => s.shared && s.link.id === link.id)) {
        invalid('По этой ссылке уже учитываются другие сроки. Используйте одну таблицу сроков для одной ссылки.',
          'уже используются другие сроки', 'linkFieldId')
      }
    }
    else if (link.type !== 'link' || link.targetCollectionId !== id) {
      invalid('В linkFieldId нужна ссылка из таблицы исполнений на обязательства.', 'нужна ссылка на обязательства', 'linkFieldId')
    }
    const actionEvent = actions.meta.event as Dated
    const value = required(parent, event.valueFieldId)
    const actionValue = required(actions, actionEvent.valueFieldId)
    if (!(object ? compatibleNorm(value, actionValue) : sameMeasure(value, actionValue))) {
      invalid('Норма и величина исполнения должны совпадать по типу и единице.', 'несовместимые типы или единицы')
    }
    const priority = priorityFieldId ? required(parent, priorityFieldId) : undefined
    if (priority && priority.type !== 'integer') invalid('Для приоритета выберите целое число.', 'нужно целое число', 'priorityFieldId')
    const schedule: Schedule = {
      sectionId, collectionId: id, event: event as Schedule['event'], date: required(parent, event.dateFieldId), value,
      link, priority, label: event.labelFieldId ? required(parent, event.labelFieldId) : undefined,
      actionEvent, actionDate: required(actions, actionEvent.dateFieldId), actionValue,
      actionLabel: actionEvent.labelFieldId ? required(actions, actionEvent.labelFieldId) : undefined,
    }
    if (object) schedule.shared = {
      object, ordinary: ordinary.get(actions.meta.id), directLinks: [],
      movement: actionEvent.transfer && sharedMovement(actionEvent.transfer, schedule, actions, catalog),
    }
    if (sourceFieldId) {
      const field = required(actions, sourceFieldId)
      const origin = field.targetCollectionId && catalog.get(field.targetCollectionId)
      if (field.type !== 'link' || field.id === link.id || !origin || origin.meta.sectionId !== sectionId
        || !origin.meta.event?.valueFieldId || origin.meta.event.obligation) {
        invalid('В sourceFieldId нужна отдельная ссылка из исполнений на исходные события со своей величиной в этом разделе.',
          'нужна ссылка на исходные события', 'sourceFieldId')
      }
      const total = required(origin, origin.meta.event.valueFieldId)
      const other = origin.meta.event.transfer?.receivedFieldId
      const received = other ? required(origin, other) : undefined
      if (!sameMeasure(total, value) && !(received && sameMeasure(received, value))) {
        invalid('Величина источника и норма должны совпадать по типу и единице.', 'несовместимые типы или единицы', 'sourceFieldId')
      }
      schedule.source = field
      schedule.origin = { event: origin.meta.event, value: total, received }
    }
    const directions = [actionEvent.transfer?.fromFieldId, actionEvent.transfer?.toFieldId]
    if ((!object && directions.includes(link.id)) || (sourceFieldId && directions.includes(sourceFieldId))) {
      invalid('Для обязательства и источника нужны отдельные ссылки, отличные от направлений перемещения.',
        'ссылка занята направлением перемещения', !object && directions.includes(link.id) ? 'linkFieldId' : 'sourceFieldId')
    }
    schedules.push(schedule)
  }
  for (const schedule of schedules) {
    if (schedule.shared) schedule.shared.directLinks = schedules
      .filter(s => !s.shared && s.link.collectionId === schedule.link.collectionId).map(s => s.link.id)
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
  if (schedule.shared) return sharedProgress(schedule, calendar, schedule.shared.object)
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

// Единый отбор для выполненного, резерва, проверки сторон и подтверждения.
function sharedRows(schedule: Schedule, calendar: QueryCalendar, object: Field) {
  const { date, priority, value, collectionId, actionDate, actionValue, link, shared } = schedule
  const { start, direction } = schedule.event.obligation
  const movement = shared?.movement
  const amount = movement ? sql`selected.amount` : sql`${baseAlias}.${column(actionValue.id)}::numeric`
  const unit = movement ? sql`selected.unit` : actionValue.type === 'money'
    ? sql`${baseAlias}.${currencyColumn(actionValue.id)}` : sql`${actionValue.unit}::text`
  const instant = sql`${baseAlias}.${column(actionDate.id)}`
  const subject = movement?.subject ?? sql`${baseAlias}.${column(link.id)}`
  const filters = [
    sql`NOT ${baseAlias}.deleted`, sql`${subject} IS NOT NULL`, sql`${instant} IS NOT NULL`,
  ]
  if (start) {
    const boundary = throughNow(actionDate.type, { ...calendar, now: start.at })
    filters.push(sql`(${instant} > ${boundary} OR (${instant} = ${boundary}
      AND ${baseAlias}.created_at >= ${start.recordedAt}::timestamptz))`)
  }
  if (shared?.ordinary) filters.push(shared.ordinary)
  for (const id of shared!.directLinks) filters.push(sql`${baseAlias}.${column(id)} IS NULL`)
  const sign = direction === 'positive' ? sql`amount > 0` : direction === 'negative' ? sql`amount < 0` : sql`amount <> 0`
  return sql`WITH dues AS (
      SELECT id, ${column(date.id)} AS due, ${priority ? column(priority.id) : sql`NULL::integer`} AS priority,
        ${column(object.id)} AS subject, ${value.type === 'money' ? currencyColumn(value.id) : sql`NULL::text`} AS currency,
        ${column(value.id)}::numeric AS total FROM ${table(collectionId)} WHERE NOT deleted
    ), candidates AS (
      SELECT ${baseAlias}.id, ${subject} AS subject, ${instant} AS instant, ${baseAlias}.created_at,
        ${unit} AS unit, ${amount} AS amount, ${movement?.transferred ?? sql`false`} AS transferred,
        ${instant} <= ${throughNow(actionDate.type, calendar)} AS actual
      FROM ${table(link.collectionId)} AS ${baseAlias} ${movement?.join ?? sql``}
      WHERE ${sql.join(filters, sql` AND `)}
    ), actions AS (
      SELECT id, subject, instant, created_at, actual, abs(amount) AS quantity,
        ${value.type === 'money' ? sql`unit` : sql`NULL::text`} AS currency
      FROM candidates WHERE ${sign}
      ${value.type === 'money' ? sql`` : sql`AND (NOT transferred OR unit IS NOT DISTINCT FROM ${value.unit}::text)`}
    )`
}

export function ambiguousTransfers(schedule: Schedule, calendar: QueryCalendar) {
  return sql`${sharedRows(schedule, calendar, schedule.shared!.object)}
    SELECT id FROM candidates c WHERE transferred AND amount IS NULL
      AND EXISTS (SELECT 1 FROM dues d WHERE d.subject = c.subject) LIMIT 1`
}

// Каждому сроку соответствует интервал накопленной нормы. Исполнения занимают
// начало общей шкалы, будущие действия резервируют только свободное продолжение.
function sharedProgress(schedule: Schedule, calendar: QueryCalendar, object: Field) {
  return sql`${sharedRows(schedule, calendar, object)}, amounts AS (
      SELECT subject, currency, sum(quantity) FILTER (WHERE actual) AS done, sum(quantity) AS covered
      FROM actions GROUP BY subject, currency
    ), ranges AS (
      SELECT *, coalesce(sum(total) OVER (PARTITION BY subject, currency
        ORDER BY due, priority NULLS LAST, id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS preceding
      FROM dues
    ), portions AS (
      SELECT r.*, least(r.total, greatest(0, a.done - r.preceding)) AS done,
        least(r.total, greatest(0, a.covered - r.preceding)) AS covered
      FROM ranges r LEFT JOIN amounts a ON a.subject = r.subject AND a.currency IS NOT DISTINCT FROM r.currency
    )
    SELECT id, due, priority, subject, currency, total, done, covered - done AS reserved,
      total - done AS remaining, total - covered AS available FROM portions`
}

// Убираем из «Ближайшего» только будущие действия, действительно попавшие в резерв.
// Одна и та же ссылка бывает и у строк без соответствующего срока.
export function reservedActions(schedule: Schedule, calendar: QueryCalendar) {
  return sql`${sharedRows(schedule, calendar, schedule.shared!.object)}, capacity AS (
      SELECT subject, currency, sum(total) AS volume FROM dues GROUP BY subject, currency
    ), ordered AS (
      SELECT *, sum(quantity) OVER (PARTITION BY subject, currency ORDER BY instant, created_at, id) - quantity AS preceding
      FROM actions
    )
    SELECT a.id, a.subject FROM ordered a JOIN capacity d ON d.subject = a.subject AND d.currency IS NOT DISTINCT FROM a.currency
    WHERE NOT a.actual AND a.preceding < d.volume`
}

export function reservedActionIds(schedule: Schedule, calendar: QueryCalendar) {
  return sql`SELECT id FROM (${reservedActions(schedule, calendar)}) reserved`
}
