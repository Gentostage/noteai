import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { RollupField } from '../../shared/commands'
import { eventSchema, type EventSpec } from '../../shared/events'
import { hiddenPreviewFields } from '../../shared/record-labels'
import { widgetInputs } from '../../shared/widgets'
import type { Tx } from '../db'
import { collections, fields, goals, widgets, type Field, type InferredEventRoles } from '../db/schema'
import { dependency, getCollection, getField, listFields, type CatalogLookup } from './catalog'
import { EngineError } from './errors'
import type { EventTable } from './obligation-query'
import type { ChatAccess } from './scope'

export function mapEventIds(spec: EventSpec, resolve: (id: string) => string) {
  return eventSchema(z.string().transform(resolve)).parse(spec)
}

const roleTypes: Record<keyof InferredEventRoles, ReadonlyArray<Field['type']>> = {
  dateFieldId: ['date', 'datetime'],
  valueFieldId: ['integer', 'decimal', 'money'],
  labelFieldId: ['text', 'link', 'choice'],
}

export async function inferEventRoles(tx: Tx, collection: typeof collections.$inferSelect, event: EventSpec, catalog?: Map<string, EventTable>) {
  const missing = (Object.keys(roleTypes) as (keyof InferredEventRoles)[]).filter(role => !event[role])
  if (event.parts || event.transfer || !missing.length) return
  const object = event.obligation?.objectFieldId
  if (!object && (collection.event || event.obligation)) return

  const active = catalog ? [...catalog.get(collection.id)!.fields.values()] : await listFields(tx, collection.id)
  const hidden = hiddenPreviewFields({ collections: [collection], fields: active })
  const available = active.filter(field => !field.computed && !hidden.has(field.id))
  const targetIds = event.labelFieldId ? [] : available.flatMap(field => field.targetCollectionId ?? [])
  // Ссылка даёт читаемую подпись только при настроенном названии целевой записи.
  const local = new Set<string>()
  if (targetIds.length && catalog) {
    for (const id of targetIds) {
      const target = catalog.get(id)?.meta
      if (target?.sectionId === collection.sectionId && target.titleFieldId) local.add(id)
    }
  }
  else if (targetIds.length) {
    const targets = await tx.select({ id: collections.id }).from(collections)
      .where(and(inArray(collections.id, targetIds), eq(collections.sectionId, collection.sectionId), eq(collections.archived, false),
        isNotNull(collections.titleFieldId)))
    for (const { id } of targets) local.add(id)
  }
  const candidates = available.filter(field => field.type !== 'link' || (field.targetCollectionId && local.has(field.targetCollectionId)))
  const inferred: InferredEventRoles = {}
  for (const role of missing) {
    const known = collection.event?.[role] ?? (role === 'labelFieldId' ? object : undefined)
    if (known) {
      inferred[role] = known
      continue
    }
    const matches = candidates.filter(field => roleTypes[role].includes(field.type))
    if (matches.length === 1) inferred[role] = matches[0]!.id
  }
  return Object.keys(inferred).length ? inferred : undefined
}

function invalid(message: string): never {
  throw new EngineError('VALIDATION', message)
}

export async function validateEventSpec(tx: Tx, collectionId: string, spec: EventSpec, access?: ChatAccess, catalog?: CatalogLookup) {
  const parent = catalog?.collection(collectionId) ?? await getCollection(tx, collectionId)
  const local = access?.publishedIn(parent.sectionId)
  async function field(id: string, role: string, owner = collectionId, computed = false) {
    await local?.field(id, role)
    const result = catalog?.field(id) ?? await getField(tx, id)
    if (result.collectionId !== owner || (!computed && result.computed)) {
      invalid(`Проверьте ${role}. Нужен ${computed ? '' : 'вводимый '}столбец соответствующей таблицы.`)
    }
    return result
  }
  async function target(id: string, role: string) {
    const link = await field(id, role)
    if (link.type !== 'link' || !link.targetCollectionId) invalid(`В ${role} нужна ссылка.`)
    await local?.collection(link.targetCollectionId, role)
    const other = catalog?.collection(link.targetCollectionId) ?? await getCollection(tx, link.targetCollectionId)
    if (other.sectionId !== parent.sectionId) invalid('Все участники события должны принадлежать одному разделу.')
    return other.id
  }
  const { dateFieldId, valueFieldId, transfer, parts, labelFieldId, obligation } = spec
  if (labelFieldId) {
    const label = await field(labelFieldId, 'labelFieldId')
    if (label.type === 'link') await target(label.id, 'labelFieldId')
    else if (!roleTypes.labelFieldId.includes(label.type)) invalid('Для названия события выберите текст, ссылку или вариант.')
  }
  if (obligation) {
    if (!dateFieldId || !valueFieldId) invalid('Для обязательства задайте срок и целевую величину.')
    await local?.field(obligation.linkFieldId, 'linkFieldId')
    if (obligation.objectFieldId) {
      await target(obligation.objectFieldId, 'objectFieldId')
      if (obligation.sourceFieldId) invalid('Для распределения из источника нужна прямая ссылка на срок. По общей ссылке записывайте действие один раз.')
    }
    else if (obligation.includePast !== undefined || obligation.start) invalid('Граница прошлых действий доступна только при общей ссылке на объект.')
    if (obligation.sourceFieldId) await local?.field(obligation.sourceFieldId, 'sourceFieldId')
    if (obligation.priorityFieldId) await local?.field(obligation.priorityFieldId, 'priorityFieldId')
    // Обе таблицы можно настраивать одним планом. Направление ссылки и
    // совместимость с исполнениями проверяются по итоговому каталогу.
  }
  if (!dateFieldId && !valueFieldId) invalid('Укажите дату действия или величину события.')
  if (dateFieldId && !roleTypes.dateFieldId.includes((await field(dateFieldId, 'dateFieldId')).type)) {
    invalid('Для даты действия выберите столбец даты или даты и времени.')
  }
  if (!valueFieldId) {
    if (transfer || parts) invalid('Укажите общую величину в valueFieldId.')
    return
  }
  const value = await field(valueFieldId, 'valueFieldId')
  if (!roleTypes.valueFieldId.includes(value.type)) invalid('Величина должна быть числом.')
  function compatible(f: Field, allowOtherUnit = false) {
    if (f.type !== value.type || f.id === value.id || (!allowOtherUnit && f.unit !== value.unit)) {
      invalid('Используйте разные числовые столбцы одного типа и согласованные единицы.')
    }
  }
  if (transfer) {
    const { fromFieldId, toFieldId, receivedFieldId, unitFieldId, lossFieldId } = transfer
    const owner = await target(fromFieldId, 'fromFieldId')
    if (fromFieldId === toFieldId || await target(toFieldId, 'toFieldId') !== owner) {
      invalid('Нужны две разные ссылки в одну таблицу.')
    }
    if (receivedFieldId) compatible(await field(receivedFieldId, 'receivedFieldId'), true)
    if (lossFieldId) {
      if (lossFieldId === receivedFieldId) invalid('Для потери и полученной величины нужны разные столбцы.')
      compatible(await field(lossFieldId, 'lossFieldId'))
    }
    if (unitFieldId && (await field(unitFieldId, 'unitFieldId', owner)).type !== 'text') {
      invalid('Единицу объекта задайте текстом в его таблице.')
    }
  }
  if (!parts) return
  if (new Set(parts.fieldIds).size !== parts.fieldIds.length) invalid('Одна и та же часть указана дважды.')
  for (const id of parts.fieldIds) compatible(await field(id, 'fieldIds'))
  if (parts.requiredWhenFieldId) {
    const condition = await field(parts.requiredWhenFieldId, 'requiredWhenFieldId')
    if (condition.type === 'link') await target(condition.id, 'requiredWhenFieldId')
    else if (condition.type !== 'boolean') invalid('Условие разбивки должно быть ссылкой или флажком.')
  }
  const estimate = parts.estimate
  if (!estimate) return
  if (!dateFieldId || parts.fieldIds.length !== 2 || value.type === 'integer') {
    invalid('Для оценки укажите дату и две десятичные части либо две суммы с валютой.')
  }
  const flag = await field(estimate.flagFieldId, 'flagFieldId')
  if (flag.type !== 'boolean') invalid('Оценку обозначает флажок.')
  const owner = await target(estimate.linkFieldId, 'linkFieldId')
  const base = await field(estimate.baseFieldId, 'baseFieldId', owner, true)
  compatible(base)
  const rate = await field(estimate.rateFieldId, 'rateFieldId', owner)
  if (!['integer', 'decimal'].includes(rate.type) || rate.id === base.id) {
    invalid('Коэффициент задайте отдельным числовым столбцом.')
  }
}

export async function checkEventField(tx: Tx, fieldId: string, conversion = false) {
  const rows = await tx.select({ event: collections.event }).from(collections)
    .where(and(eq(collections.archived, false), isNotNull(collections.event)))
  for (const row of rows) {
    const spec = row.event
    if (!spec) continue
    // Базу оценки читаем через executeQuery, остальные роли требуют физической колонки.
    const allowed = conversion && spec.parts?.estimate?.baseFieldId === fieldId ? 1 : 0
    let occurrences = 0
    mapEventIds(spec, (id) => {
      if (id === fieldId && ++occurrences > allowed) dependency('Столбец участвует в настройке событий. Сначала измените её.', id)
      return id
    })
  }
}

type QueryScope = Pick<RollupField, 'timeline' | 'movements' | 'sinceLast'>

export async function checkEventRemoval(tx: Tx, id: string, before: EventSpec, after: EventSpec | null) {
  const removingDate = before.dateFieldId && !after?.dateFieldId
  const removingDirection = before.transfer && (before.transfer.fromFieldId !== after?.transfer?.fromFieldId
    || before.valueFieldId !== after?.valueFieldId)
  const changingBasis = before.dateFieldId !== after?.dateFieldId || before.valueFieldId !== after?.valueFieldId
    || before.parts?.fieldIds.join('/') !== after?.parts?.fieldIds.join('/')
  if (!removingDate && !removingDirection && !changingBasis) return
  if (removingDate) {
    const [goal] = await tx.select({ name: goals.name }).from(goals).where(and(eq(goals.archived, false),
      sql`${goals.query}->>'collectionId' = ${id}`)).limit(1)
    if (goal) dependency(`Дата действия нужна для цели «${goal.name}». Сначала уберите цель.`, id)
  }
  function depends(scope: QueryScope) {
    return (removingDirection && scope.movements)
      || (removingDate && scope.timeline && scope.timeline !== 'all' && !scope.sinceLast)
  }
  const active = await tx.select().from(fields).where(and(eq(fields.archived, false), isNotNull(fields.computed)))
  for (const { computed, name } of active) {
    if (!computed || !('sourceCollectionId' in computed) || computed.sourceCollectionId !== id) continue
    const input = computed.fieldId
    const changesBaseline = computed.baseline && (before.dateFieldId !== after?.dateFieldId
      || (input === before.valueFieldId && before.valueFieldId !== after?.valueFieldId)
      || (input && before.parts?.fieldIds.includes(input) && !after?.parts?.fieldIds.includes(input)))
    if (depends(computed) || changesBaseline) {
      dependency(`Сначала измените свод «${name}».`, id)
    }
  }
  const views = await tx.select().from(widgets).where(eq(widgets.archived, false))
  for (const { bindings, title } of views) {
    if (Object.values(bindings).flatMap(widgetInputs)
      .some(input => input.kind === 'query' && input.query.collectionId === id && depends(input.query))) {
      dependency(`Сначала измените виджет «${title}».`, id)
    }
  }
}
