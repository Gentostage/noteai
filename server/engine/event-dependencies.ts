import { isDeepStrictEqual } from 'node:util'
import { and, eq, isNotNull } from 'drizzle-orm'
import type { RollupField } from '../../shared/commands'
import type { EventSpec } from '../../shared/events'
import { widgetInputs } from '../../shared/widgets'
import type { Tx } from '../db'
import { collections, fields, goals, widgets } from '../db/schema'
import { dependency } from './catalog'
import type { ChatAccess } from './scope'

export function eventFieldRole(event: EventSpec, fieldId: string, computed = false, detachLabel = false) {
  // Базу оценки читаем через executeQuery, остальные роли требуют физической колонки.
  const { dateFieldId, valueFieldId, labelFieldId, obligation, transfer, parts } = event
  const estimate = parts?.estimate
  const roles: [string, Array<string | undefined>][] = [
    ['даты события', [dateFieldId]],
    ['величины события', [valueFieldId]],
    ['учёта перемещений', transfer ? Object.values(transfer) : []],
    ['разбивки величины на части', [...(parts?.fieldIds ?? []), parts?.requiredWhenFieldId,
      estimate?.flagFieldId, estimate?.linkFieldId, computed ? undefined : estimate?.baseFieldId, estimate?.rateFieldId]],
    ['учёта сроков и исполнений', [obligation?.linkFieldId, obligation?.objectFieldId, obligation?.sourceFieldId, obligation?.priorityFieldId]],
    ['подписи события', [detachLabel ? undefined : labelFieldId]],
  ]
  const [role] = roles.find(([, ids]) => ids.includes(fieldId)) ?? []
  return role
}

export async function checkEventField(tx: Tx, fieldId: string, conversion = false, archive?: {
  detachLabelOf?: string, access?: ChatAccess,
}) {
  const rows = await tx.select({ id: collections.id, name: collections.name, sectionId: collections.sectionId, event: collections.event })
    .from(collections)
    .where(and(eq(collections.archived, false), isNotNull(collections.event)))
  for (const { id, name, sectionId, event } of rows) {
    if (!event) continue
    const role = eventFieldRole(event, fieldId, conversion, archive?.detachLabelOf === id)
    if (role) {
      archive?.access?.section(sectionId)
      const owner = archive ? ` в таблице «${name}»` : ''
      dependency(`Столбец нужен для ${role}${owner}. Попросите в чате раздела выбрать для этого другой столбец.`, fieldId)
    }
  }
}

type QueryScope = Pick<RollupField, 'timeline' | 'movements' | 'sinceLast'>

export async function checkEventRemoval(tx: Tx, id: string, before: EventSpec, after: EventSpec | null, access?: ChatAccess) {
  const changingDate = before.dateFieldId !== after?.dateFieldId
  const removingDate = before.dateFieldId && !after?.dateFieldId
  const removingDirection = before.transfer && (before.transfer.fromFieldId !== after?.transfer?.fromFieldId
    || before.valueFieldId !== after?.valueFieldId)
  const changingGoalDirection = before.transfer && (removingDirection || !isDeepStrictEqual(before.transfer, after?.transfer))
  const changingBasis = changingDate || before.valueFieldId !== after?.valueFieldId
    || before.parts?.fieldIds.join('/') !== after?.parts?.fieldIds.join('/')
  if ((before.dateFieldId && changingDate) || changingGoalDirection) {
    const activeGoals = await tx.select({ name: goals.name, sectionId: goals.sectionId, query: goals.query })
      .from(goals).where(eq(goals.archived, false))
    for (const { name, sectionId, query } of activeGoals) {
      if (!('kind' in query)) {
        if (removingDate && query.collectionId === id) {
          access?.section(sectionId)
          dependency(`Дата действия нужна для цели «${name}». Сначала уберите цель.`, id)
        }
        continue
      }
      const inputs = widgetInputs(query.binding)
        .flatMap(input => input.kind === 'query' && input.query.collectionId === id ? [input.query] : [])
      if (before.dateFieldId && changingDate && inputs.some(input => input.timeline !== 'all')) {
        access?.section(sectionId)
        dependency(`Дата действия нужна для цели «${name}». Сначала измените формулу цели.`, id)
      }
      if (changingGoalDirection && inputs.some(input => input.movements)) {
        access?.section(sectionId)
        dependency(`Перемещения нужны для цели «${name}». Сначала измените формулу цели.`, id)
      }
    }
  }
  if (!removingDirection && !changingBasis) return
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
      const owner = computed.technicalFor && active.find(f => f.id === computed.technicalFor)
      dependency(owner ? `Сначала измените расчёт «${owner.name}».` : `Сначала измените свод «${name}».`, id)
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
