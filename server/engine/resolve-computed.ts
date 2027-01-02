import type { RollupField } from '../../shared/commands'
import { getCollection, getField } from './catalog'
import type { CommandContext } from './commands'

type Context = Pick<CommandContext, 'tx' | 'resolve' | 'access'>

export async function resolveFilters({ tx, resolve, access }: Context, input: RollupField['filters']) {
  const filters: RollupField['filters'] = []
  for (const filter of input) {
    const field = {
      fieldId: resolve(filter.field.fieldId),
      via: filter.field.via && resolve(filter.field.via),
    }
    // Знак $ в обычной текстовой строке не обозначает ссылку на команду.
    if (filter.op === 'in' || filter.op === 'eq' || filter.op === 'ne') {
      await access?.entity('field', field.fieldId)
      const { type } = await getField(tx, field.fieldId)
      if (type === 'link' || type === 'choice') {
        const resolveValue = <T>(value: T) => typeof value === 'string' ? resolve(value) : value
        filters.push(filter.op === 'in'
          ? { ...filter, field, value: filter.value.map(resolveValue) }
          : { ...filter, field, value: resolveValue(filter.value) })
        continue
      }
    }
    filters.push({ ...filter, field })
  }
  return filters
}

export async function resolveComputed(context: Context, input: RollupField, infer = true): Promise<RollupField> {
  const { tx, resolve, access } = context
  const { sinceLast } = input
  const filters = await resolveFilters(context, input.filters)
  const sourceCollectionId = resolve(input.sourceCollectionId)
  await access?.collection(sourceCollectionId, 'sourceCollectionId')
  const event = infer ? (await getCollection(tx, sourceCollectionId)).event : undefined
  const linkFieldId = resolve(input.linkFieldId)
  const fieldId = input.fieldId && resolve(input.fieldId)
  const both = event?.transfer?.fromFieldId === linkFieldId && event.valueFieldId === fieldId && input.aggregate === 'sum'
  return {
    sourceCollectionId, linkFieldId, fieldId,
    timeline: input.timeline ?? (event?.dateFieldId ? 'current' : undefined),
    movements: input.movements ?? (both || undefined),
    aggregate: input.aggregate,
    magnitude: input.magnitude,
    zeroFieldId: input.zeroFieldId && resolve(input.zeroFieldId),
    excludeMarked: input.excludeMarked,
    filters,
    sinceLast: sinceLast && {
      ...sinceLast,
      dateFieldId: resolve(sinceLast.dateFieldId),
      partitionFieldId: resolve(sinceLast.partitionFieldId),
      markerFieldId: resolve(sinceLast.markerFieldId),
      markerValue: typeof sinceLast.markerValue === 'string' ? resolve(sinceLast.markerValue) : sinceLast.markerValue,
    },
  }
}
