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

const fieldPaths = {
  labelFieldId: 'labelFieldId',
  dateFieldId: 'dateFieldId',
  valueFieldId: 'valueFieldId',
  objectFieldId: 'obligation.objectFieldId',
  fromFieldId: 'transfer.fromFieldId',
  toFieldId: 'transfer.toFieldId',
  receivedFieldId: 'transfer.receivedFieldId',
  lossFieldId: 'transfer.lossFieldId',
  unitFieldId: 'transfer.unitFieldId',
  fieldIds: 'parts.fieldIds[]',
  requiredWhenFieldId: 'parts.requiredWhenFieldId',
  flagFieldId: 'parts.estimate.flagFieldId',
  linkFieldId: 'parts.estimate.linkFieldId',
  baseFieldId: 'parts.estimate.baseFieldId',
  rateFieldId: 'parts.estimate.rateFieldId',
} as const
type EventRole = keyof typeof fieldPaths

function invalid(message: string, path: string | null, rule: string): never {
  const location = path ? `commands[].event.${path}` : 'commands[].event'
  throw new EngineError('VALIDATION', message, {}, `${location}, ${rule}`)
}

export async function validateEventSpec(tx: Tx, collectionId: string, spec: EventSpec, access?: ChatAccess, catalog?: CatalogLookup) {
  const parent = catalog?.collection(collectionId) ?? await getCollection(tx, collectionId)
  const local = access?.publishedIn(parent.sectionId)
  async function field(id: string, role: EventRole, owner = collectionId, computed = false) {
    await local?.field(id, role)
    const result = catalog?.field(id) ?? await getField(tx, id)
    if (result.collectionId !== owner || (!computed && result.computed)) {
      invalid(`Проверьте ${role}. Нужен ${computed ? '' : 'вводимый '}столбец соответствующей таблицы.`,
        fieldPaths[role], computed ? 'нужен столбец нужной таблицы' : 'нужен вводимый столбец нужной таблицы')
    }
    return result
  }
  async function target(id: string, role: EventRole) {
    const link = await field(id, role)
    if (link.type !== 'link' || !link.targetCollectionId) invalid(`В ${role} нужна ссылка.`, fieldPaths[role], 'нужна ссылка')
    await local?.collection(link.targetCollectionId, role)
    const other = catalog?.collection(link.targetCollectionId) ?? await getCollection(tx, link.targetCollectionId)
    if (other.sectionId !== parent.sectionId) {
      invalid('Все участники события должны принадлежать одному разделу.', fieldPaths[role], 'ссылка должна вести в тот же раздел')
    }
    return other.id
  }
  const { dateFieldId, valueFieldId, transfer, parts, labelFieldId, obligation } = spec
  if (labelFieldId) {
    const label = await field(labelFieldId, 'labelFieldId')
    if (label.type === 'link') await target(label.id, 'labelFieldId')
    else if (!roleTypes.labelFieldId.includes(label.type)) {
      invalid('Для названия события выберите текст, ссылку или вариант.', 'labelFieldId', 'нужен текст, ссылка или вариант')
    }
  }
  if (obligation) {
    if (!dateFieldId || !valueFieldId) {
      invalid('Для обязательства задайте срок и целевую величину.', 'obligation', 'нужны срок и целевая величина')
    }
    await local?.field(obligation.linkFieldId, 'linkFieldId')
    if (obligation.objectFieldId) {
      await target(obligation.objectFieldId, 'objectFieldId')
      if (obligation.sourceFieldId) {
        invalid('Для распределения из источника нужна прямая ссылка на срок. По общей ссылке записывайте действие один раз.',
          'obligation.sourceFieldId', 'нужна прямая ссылка на срок')
      }
    }
    else if (obligation.includePast !== undefined || obligation.start) {
      invalid('Граница прошлых действий доступна только при общей ссылке на объект.',
        obligation.includePast !== undefined ? 'obligation.includePast' : 'obligation.start', 'нужна общая ссылка на объект')
    }
    if (obligation.sourceFieldId) await local?.field(obligation.sourceFieldId, 'sourceFieldId')
    if (obligation.priorityFieldId) await local?.field(obligation.priorityFieldId, 'priorityFieldId')
    // Обе таблицы можно настраивать одним планом. Направление ссылки и
    // совместимость с исполнениями проверяются по итоговому каталогу.
  }
  if (!dateFieldId && !valueFieldId) {
    invalid('Укажите дату действия или величину события.', null, 'нужна дата действия или величина события')
  }
  if (dateFieldId && !roleTypes.dateFieldId.includes((await field(dateFieldId, 'dateFieldId')).type)) {
    invalid('Для даты действия выберите столбец даты или даты и времени.', 'dateFieldId', 'нужна дата или дата и время')
  }
  if (!valueFieldId) {
    if (transfer || parts) invalid('Укажите общую величину в valueFieldId.', 'valueFieldId', 'нужна общая величина')
    return
  }
  const value = await field(valueFieldId, 'valueFieldId')
  if (!roleTypes.valueFieldId.includes(value.type)) invalid('Величина должна быть числом.', 'valueFieldId', 'нужен числовой столбец')
  function compatible(f: Field, role: EventRole, allowOtherUnit = false) {
    if (f.type !== value.type || f.id === value.id || (!allowOtherUnit && f.unit !== value.unit)) {
      invalid('Используйте разные числовые столбцы одного типа и согласованные единицы.',
        fieldPaths[role], 'нужен другой совместимый числовой столбец')
    }
  }
  if (transfer) {
    const { fromFieldId, toFieldId, receivedFieldId, unitFieldId, lossFieldId } = transfer
    const owner = await target(fromFieldId, 'fromFieldId')
    if (fromFieldId === toFieldId || await target(toFieldId, 'toFieldId') !== owner) {
      invalid('Нужны две разные ссылки в одну таблицу.', 'transfer.toFieldId', 'нужна другая ссылка в ту же таблицу')
    }
    if (receivedFieldId) compatible(await field(receivedFieldId, 'receivedFieldId'), 'receivedFieldId', true)
    if (lossFieldId) {
      if (lossFieldId === receivedFieldId) {
        invalid('Для потери и полученной величины нужны разные столбцы.', 'transfer.lossFieldId', 'совпадает с полученной величиной')
      }
      compatible(await field(lossFieldId, 'lossFieldId'), 'lossFieldId')
    }
    if (unitFieldId && (await field(unitFieldId, 'unitFieldId', owner)).type !== 'text') {
      invalid('Единицу объекта задайте текстом в его таблице.', 'transfer.unitFieldId', 'нужен текстовый столбец')
    }
  }
  if (!parts) return
  if (new Set(parts.fieldIds).size !== parts.fieldIds.length) {
    invalid('Одна и та же часть указана дважды.', 'parts.fieldIds', 'часть указана дважды')
  }
  for (const id of parts.fieldIds) compatible(await field(id, 'fieldIds'), 'fieldIds')
  if (parts.requiredWhenFieldId) {
    const condition = await field(parts.requiredWhenFieldId, 'requiredWhenFieldId')
    if (condition.type === 'link') await target(condition.id, 'requiredWhenFieldId')
    else if (condition.type !== 'boolean') {
      invalid('Условие разбивки должно быть ссылкой или флажком.', 'parts.requiredWhenFieldId', 'нужна ссылка или флажок')
    }
  }
  const estimate = parts.estimate
  if (!estimate) return
  if (!dateFieldId || parts.fieldIds.length !== 2 || value.type === 'integer') {
    invalid('Для оценки укажите дату и две десятичные части либо две суммы с валютой.',
      'parts.estimate', 'нужны дата и две десятичные или денежные части')
  }
  const flag = await field(estimate.flagFieldId, 'flagFieldId')
  if (flag.type !== 'boolean') invalid('Оценку обозначает флажок.', 'parts.estimate.flagFieldId', 'нужен флажок')
  const owner = await target(estimate.linkFieldId, 'linkFieldId')
  const base = await field(estimate.baseFieldId, 'baseFieldId', owner, true)
  compatible(base, 'baseFieldId')
  const rate = await field(estimate.rateFieldId, 'rateFieldId', owner)
  if (!['integer', 'decimal'].includes(rate.type) || rate.id === base.id) {
    invalid('Коэффициент задайте отдельным числовым столбцом.', 'parts.estimate.rateFieldId', 'нужен отдельный числовой столбец')
  }
}

export async function checkEventField(tx: Tx, fieldId: string, conversion = false, archive?: {
  detachLabelOf?: string, access?: ChatAccess,
}) {
  const rows = await tx.select({ id: collections.id, name: collections.name, sectionId: collections.sectionId, event: collections.event })
    .from(collections)
    .where(and(eq(collections.archived, false), isNotNull(collections.event)))
  for (const { id, name, sectionId, event } of rows) {
    if (!event) continue
    // Базу оценки читаем через executeQuery, остальные роли требуют физической колонки.
    const { dateFieldId, valueFieldId, labelFieldId, obligation, transfer, parts } = event
    const estimate = parts?.estimate
    const roles: [string, Array<string | undefined>][] = [
      ['даты события', [dateFieldId]],
      ['величины события', [valueFieldId]],
      ['учёта перемещений', transfer ? Object.values(transfer) : []],
      ['разбивки величины на части', [...(parts?.fieldIds ?? []), parts?.requiredWhenFieldId,
        estimate?.flagFieldId, estimate?.linkFieldId, conversion ? undefined : estimate?.baseFieldId, estimate?.rateFieldId]],
      ['учёта сроков и исполнений', [obligation?.linkFieldId, obligation?.objectFieldId, obligation?.sourceFieldId, obligation?.priorityFieldId]],
      ['подписи события', [archive?.detachLabelOf !== id ? labelFieldId : undefined]],
    ]
    const [role] = roles.find(([, ids]) => ids.includes(fieldId)) ?? []
    if (role) {
      archive?.access?.section(sectionId)
      const owner = archive ? ` в таблице «${name}»` : ''
      dependency(`Столбец нужен для ${role}${owner}. Попросите в чате раздела выбрать для этого другой столбец.`, fieldId)
    }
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
