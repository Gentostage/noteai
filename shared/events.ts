import { z } from 'zod'
import { decimalSchema } from './fields'

export const timelineSchema = z.enum(['current', 'all', 'future'])

// В плане ID допускают локальные ссылки. В каталоге остаются только разрешённые UUID.
export function eventSchema(id: z.ZodType<string>) {
  return z.strictObject({
    dateFieldId: id.optional(),
    valueFieldId: id.optional(),
    labelFieldId: id.optional(),
    obligation: z.strictObject({
      linkFieldId: id,
      objectFieldId: id.optional(),
      includePast: z.boolean().optional(),
      // Задаёт сервер. Повторная настройка той же пары сохраняет исходную границу.
      start: z.strictObject({ at: z.iso.datetime(), recordedAt: z.iso.datetime({ offset: true }) }).optional(),
      priorityFieldId: id.optional(),
      sourceFieldId: id.optional(),
      direction: z.enum(['negative', 'positive']).optional(),
    }).optional(),
    transfer: z.strictObject({
      fromFieldId: id,
      toFieldId: id,
      receivedFieldId: id.optional(),
      unitFieldId: id.optional(),
      lossFieldId: id.optional(),
    }).optional(),
    parts: z.strictObject({
      fieldIds: z.array(id).min(2).max(32),
      requiredWhenFieldId: id.optional(),
      estimate: z.strictObject({
        flagFieldId: id,
        linkFieldId: id,
        baseFieldId: id,
        rateFieldId: id,
        divisor: decimalSchema.refine(s => /^\d/.test(s) && /[1-9]/.test(s), 'Делитель должен быть положительным'),
        scale: z.int().min(0).max(12),
      }).optional(),
    }).optional(),
  })
}

export type EventSpec = z.infer<ReturnType<typeof eventSchema>>
export type TimeBoundary = { serverNow?: string, nextChangeAt?: string }
