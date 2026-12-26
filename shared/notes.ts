import { z } from 'zod'
import { ruleTitleSchema, type RuleItem } from './rules'

export type NoteItem = Omit<RuleItem, 'ruleId'> & { id: string }
export type NotePreview = Omit<NoteItem, 'text'> & { preview: string }

const id = z.uuid().toLowerCase()
const expectedVersion = z.int().positive()
const text = z.string().refine(value => Array.from(value).length <= 100000, {
  message: 'Текст записи в памяти должен содержать не более 100 000 символов.',
})

export const createNoteSchema = z.strictObject({ sectionId: id.nullable(), title: ruleTitleSchema, text, enabled: z.boolean() })
export const updateNoteSchema = z.strictObject({
  id, expectedVersion, title: ruleTitleSchema.optional(), text: text.optional(), enabled: z.boolean().optional(),
}).refine(note => note.title !== undefined || note.text !== undefined || note.enabled !== undefined, {
  message: 'Укажите хотя бы одно изменение записи в памяти.',
})
export const removeNoteSchema = z.strictObject({ id, expectedVersion, remove: z.literal(true) })
export const noteWriteSchema = z.union([createNoteSchema, updateNoteSchema, removeNoteSchema])
