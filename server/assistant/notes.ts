import { z } from 'zod'
import { ruleTitleSchema } from '../../shared/rules'
import type { ToolScope } from '../engine/agent-access'
import { changeNote, EngineError, listNotes, readNote, type ChangeContext } from '../engine'

type Context = ChangeContext & { scope: ToolScope }
const id = z.uuid().toLowerCase()
const offset = z.int().nonnegative().optional()

export const searchNotesSchema = z.strictObject({
  query: z.string().trim().min(1).max(200).optional(),
  sectionId: id.nullable().optional(),
  offset,
})

export function searchNotes(args: z.infer<typeof searchNotesSchema>, ctx: Context) {
  return listNotes({ pool: ctx.pool, scope: ctx.scope, ...args, limit: 12 })
}

export const readNoteSchema = z.strictObject({ id, offset })

export async function readNotePage({ id, offset = 0 }: z.infer<typeof readNoteSchema>, ctx: Context) {
  const note = await readNote({ ...ctx, id })
  // Даже экранированный фрагмент должен помещаться в результат инструмента.
  const chars = Array.from(note.text)
  const end = offset + 8000
  return { ...note, text: chars.slice(offset, end).join(''), ...(end < chars.length && { nextOffset: end }) }
}

export const saveNoteSchema = z.strictObject({
  id: id.optional(), expectedVersion: z.int().positive().optional(),
  sectionId: id.nullable().optional(), title: ruleTitleSchema.optional(),
  text: z.string().optional(), append: z.string().min(1).optional(),
  enabled: z.boolean().optional(), remove: z.literal(true).optional(),
})

export async function saveNote(args: z.infer<typeof saveNoteSchema>, ctx: Context) {
  const { append, ...input } = args
  if (append !== undefined) {
    if (!input.id || !input.expectedVersion || input.text !== undefined || input.remove) {
      throw new EngineError('VALIDATION', 'Для дополнения укажите id, expectedVersion и append без text и remove.', {}, 'append, неверное сочетание параметров')
    }
    input.text = append
  }
  if (!input.id) {
    if (input.sectionId === undefined) input.sectionId = ctx.scope.sectionId
    input.enabled ??= true
  }
  const saved = await changeNote(input, { ...ctx, append: append !== undefined })
  return { saved: true, ...saved }
}
