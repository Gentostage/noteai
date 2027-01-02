import { and, eq } from 'drizzle-orm'
import { boardColors, type BoardColor } from '../../shared/boards'
import type { Tx } from '../db'
import { options, type Change, type Field } from '../db/schema'
import { EngineError } from './errors'

export async function createOption(tx: Tx, field: Field, name: string, requestedColor?: BoardColor): Promise<Change> {
  if (field.type !== 'choice') {
    throw new EngineError('VALIDATION', 'Варианты доступны только для поля выбора.', {}, 'commands[].fieldId, нужно поле выбора')
  }
  const active = requestedColor ? [] : await tx.select({ color: options.color }).from(options)
    .where(and(eq(options.fieldId, field.id), eq(options.archived, false)))
  const used = new Set(active.map(option => option.color))
  const color = requestedColor ?? boardColors.find(color => !used.has(color)) ?? boardColors[0]
  const [option] = await tx.insert(options).values({ fieldId: field.id, name, color }).returning()
  return { kind: 'option', parentId: null, before: null, after: option! }
}
