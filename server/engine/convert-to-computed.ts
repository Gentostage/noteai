import { isDeepStrictEqual } from 'node:util'
import { eq, sql } from 'drizzle-orm'
import type { FormulaNode } from '../../shared/formula'
import type { FieldValue } from '../../shared/fields'
import type { CellValue } from '../../shared/model'
import { querySchema } from '../../shared/query'
import type { Tx } from '../db'
import { fields, type Change, type Field } from '../db/schema'
import { checkInsideDependency, checkVersion, dependency, getCollection, getField } from './catalog'
import { EngineError } from './errors'
import { column, currencyColumn, table } from './names'
import { executeQuery, validateComputedField } from './query'
import { queryCalendar } from './query/filters'
import { checkQueryDependencies } from './query-dependencies'
import { checkEventField } from './event-dependencies'
import { writeRecord } from './records'
import type { ChatAccess } from './scope'

type Original = { id: string, value: string | null, currency: string | null, entered: string, instant: string }

// Время изменения именно этого значения. Правка соседнего столбца не переносит
// отметку на другую дату. Для пересылки важен момент исходной фразы.
export async function originalValues(tx: Tx, field: Field, timeZone: string, dateOnly: boolean) {
  const value = column(field.id)
  const currency = field.type === 'money' ? currencyColumn(field.id) : sql`null`
  const instant = sql`coalesce(history.entered, source.updated_at)`
  const entered = dateOnly ? sql`(${instant} at time zone ${timeZone})::date::text` : sql`to_json(${instant})`
  const { rows } = await tx.execute<Original>(sql`
    select source.id, trim_scale(${value})::text as value, ${currency} as currency,
      ${entered} as entered, to_json(${instant}) as instant
    from ${table(field.collectionId)} source
    left join (
      select distinct on (j.after->>'id') (j.after->>'id')::uuid as id,
        coalesce(original.created_at, m.created_at, g.created_at) as entered
      from app.journal j join app.change_groups g on j.group_id = g.id
      left join app.messages m on m.id = g.message_id
      left join app.proposal_deliveries d on d.message_id = m.id
      left join app.messages proposal on proposal.id = d.proposal_id
      left join app.messages original on original.id = proposal.reply_to
      where j.kind = 'record' and j.parent_id = ${field.collectionId}
        and g.undo_of is null and not exists (select 1 from app.change_groups u where u.undo_of = g.id)
        and j.after->'values'->${field.id}::text is distinct from j.before->'values'->${field.id}::text
      order by j.after->>'id', g.position desc, j.position desc
    ) history on history.id = source.id
    where not source.deleted
  `)
  return rows
}

export function numericValue(type: Field['type'], value: string | null, currency: string | null): FieldValue {
  if (value === null) return null
  if (currency !== null) return { amount: value, currency }
  // В исходном столбце PostgreSQL уже ограничил целое значением int32.
  return type === 'integer' ? Number(value) : value
}

// При замене не теряем целочисленный тип. Если исходные данные изменятся
// позднее, ошибка останется в одной ячейке и строку всё ещё можно исправить.
export function checkIntegerResult(value: CellValue | undefined) {
  if (value && typeof value === 'object' && 'error' in value && value.error === 'INVALID_INTEGER') {
    throw new EngineError('CONSTRAINT', 'Результат вычисления выходит за диапазон целого числа или содержит дробную часть.')
  }
}

export async function verifyValues(tx: Tx, field: Field, originals: Original[], timeZone: string, now: Date) {
  const calendar = queryCalendar(timeZone, now)
  for (let i = 0; i < originals.length; i += 1000) {
    const page = originals.slice(i, i + 1000)
    const { rows } = await executeQuery(tx, querySchema.parse({
      collectionId: field.collectionId, recordIds: page.map(row => row.id), limit: page.length,
      select: [{ key: 'value', field: { fieldId: field.id } }],
    }), calendar)
    const byId = new Map(rows.map(row => [row.id, row.value]))
    for (const { id, value, currency } of page) {
      checkIntegerResult(byId.get(id))
      if (isDeepStrictEqual(byId.get(id), numericValue(field.type, value, currency))) continue
      throw new EngineError('CONFLICT', `Значение «${field.name}» изменилось бы. Проверьте даты отметок и связанные записи.`, { recordId: id })
    }
  }
}

export async function setCalculation(tx: Tx, before: Field, computed: Field['computed'], aggregates: Field['aggregates']): Promise<Change> {
  if (computed && !before.computed) {
    if (before.inside) dependency('Сначала снимите настройку строк внутри записи с этого столбца.', before.id)
    await checkInsideDependency(tx, before)
  }
  const [after] = await tx.update(fields).set({ computed, aggregates, version: before.version + 1 })
    .where(eq(fields.id, before.id)).returning()
  return { kind: 'field', parentId: null, before, after: after! }
}

export async function seedMarkers(tx: Tx, id: string, computed: FormulaNode, timeZone: string, access?: ChatAccess, now = new Date()) {
  await checkEventField(tx, id)
  const field = await getField(tx, id)
  const collection = await getCollection(tx, field.collectionId)
  if (collection.titleFieldId === id) dependency('Сначала выберите другой столбец для названия записи.', id)
  const result = await validateComputedField(tx, collection.id, computed, access)
  // Своды по integer возвращают numeric, чтобы PostgreSQL мог считать суммы без переполнения.
  const matchingType = result.type === field.type || (field.type === 'integer' && result.type === 'decimal')
  if (field.computed || !matchingType || result.unit !== field.unit) {
    throw new EngineError('VALIDATION', 'Нужен вводимый столбец с теми же типом и единицей, что у результата.', {},
      'commands[].fieldId, несовместим с результатом формулы')
  }
  if ((computed.op !== 'add' && computed.op !== 'subtract') || computed.left.op !== 'field' || computed.left.via
    || computed.right.op !== 'field' || computed.right.via) {
    throw new EngineError('VALIDATION', 'Начальные отметки можно перенести только для суммы или разности двух сводов этой таблицы.', {},
      'commands[].seedMarkers, нужна сумма или разность сводов')
  }
  const left = (await getField(tx, computed.left.fieldId)).computed
  const right = (await getField(tx, computed.right.fieldId)).computed
  if (!left || !('aggregate' in left) || left.aggregate !== 'sum' || !left.fieldId
    || !right || !('aggregate' in right) || right.aggregate !== 'sum' || !right.fieldId
    || left.fieldId === right.fieldId || left.sourceCollectionId !== right.sourceCollectionId
    || left.linkFieldId !== right.linkFieldId || left.sinceLast?.partitionFieldId !== left.linkFieldId
    || left.sinceLast.markerFieldId === left.linkFieldId || !left.sinceLast.orderWithinDate
    || !isDeepStrictEqual(left.sinceLast, right.sinceLast)) {
    throw new EngineError('VALIDATION', 'Нужны два свода sum по одной ссылке с одинаковым sinceLast и orderWithinDate: true. Левый суммирует отметки, правый — изменения.', {},
      'commands[].seedMarkers, несовместимые своды')
  }
  const { dateFieldId, markerFieldId, markerValue } = left.sinceLast
  for (const fieldId of [left.fieldId, right.fieldId]) {
    const source = await getField(tx, fieldId)
    if (source.type !== field.type || source.unit !== field.unit) {
      throw new EngineError('VALIDATION', 'Столбцы отметок и изменений должны совпадать с исходным по типу и единице.', {},
        'commands[].seedMarkers, несовместимый тип или единица')
    }
  }
  await checkQueryDependencies(tx, 'conversion', id, undefined, access)
  const dates = await getField(tx, dateFieldId)
  const originals = await originalValues(tx, field, timeZone, dates.type === 'date')
  const changes: Change[] = []
  const { event } = await getCollection(tx, left.sourceCollectionId)
  // Начальная отметка сама по себе ничего не распределяет.
  const neutral = event?.parts && event.valueFieldId
    && (event.parts.fieldIds.includes(right.fieldId) || right.fieldId === event.valueFieldId)
    ? [event.valueFieldId, ...event.parts.fieldIds] : [right.fieldId]
  for (const { id: owner, value, currency, entered, instant } of originals) {
    if (value === null) continue
    changes.push(await writeRecord(tx, {
      collectionId: left.sourceCollectionId, recordedAt: instant,
      values: {
        [left.linkFieldId]: owner, [dateFieldId]: entered, [markerFieldId]: markerValue,
        ...Object.fromEntries(neutral.map(key => [key, numericValue(field.type, '0', currency)])),
        [left.fieldId]: numericValue(field.type, value, currency),
      },
    }, undefined, access))
  }
  const { after } = await setCalculation(tx, field, computed, [])
  await verifyValues(tx, field, originals, timeZone, now)
  return { changes, field: after as Field }
}

export async function restoreInput(tx: Tx, original: Field, timeZone: string, expectedVersion?: number, now = new Date()) {
  const current = await getField(tx, original.id)
  checkVersion(current, expectedVersion)
  await verifyValues(tx, current, await originalValues(tx, current, timeZone, true), timeZone, now)
  return setCalculation(tx, current, null, original.aggregates)
}
