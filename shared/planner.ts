import { z } from 'zod'
import { entryBatchSchema } from './planner-tasks'
import { boardColors, maxCardTags, type BoardTag } from './boards'
import type { FileInfo } from './files'
import { reminderSchema, type Reminder } from './reminders'

export const entryAreas = ['planner', 'notes', 'boards'] as const
export type EntryArea = typeof entryAreas[number]
const area = z.enum(entryAreas).optional()
export const maxEntryRelations = 100

export type EntryPeriod = {
  startDate: string | null
  endDate: string | null
  startAt: string | null
  endAt: string | null
}

export type CardDetails = { tags: string[], dueDate: string | null, shelved: boolean }
export type EntryPreview = EntryPeriod & Partial<CardDetails> & {
  id: string
  area: EntryArea
  folder: boolean
  important?: boolean
  pinned?: boolean
  template?: boolean
  updatedAt: string
  title: string
  preview: string
  parentId: string | null
  labelSectionId: string | null
  position: number
  done: boolean | null
  reminder?: Reminder | null
  expiresAt: string | null
  checkedLines?: number[] | null
  lineCount?: number
  version: number
  childCount: number
  taskCount: number
  doneCount: number
}
export type EntryItem = EntryPreview & {
  body: string
  checkedLines: number[] | null
  doneAt: string | null
  createdBy: 'user' | 'ai'
}
export type EntryBinding = { at: number, targetId: string, headingAt?: number }
export type EntryLink = { at: number, targetId: string | null, headingAt?: number, title: string | null, area: EntryArea | null }
export type EntrySuggestion = { id: string, title: string, path: string[], area: EntryArea, task?: boolean }
export type EntrySuggestions = { items: EntrySuggestion[], more: boolean, headingAt?: number }
export type LinkHeadings = { title: string, headings: string[] }
export type LinkPreview = { title: string, text: string, missing?: boolean }
export type EntryRelation = { id: string, title: string, area: EntryArea }
export type EntryBacklink = EntryRelation & { excerpt: string, boardId?: string, boardTitle?: string }
export type EntryDetail = {
  entry: EntryItem
  files: FileInfo[]
  path: { id: string, title: string }[]
  children: EntryPreview[]
  links: EntryLink[]
  backlinks: EntryBacklink[]
  related?: EntryRelation[]
}
export type EntryPage = { items: EntryPreview[], more: boolean }
export type NotebookTree = { items: Pick<EntryPreview, 'id' | 'title' | 'folder' | 'parentId' | 'version' | 'pinned'>[] }
export type NoteTemplates = { items: { id: string, title: string, version: number }[], more: boolean }
export type NotebookTag = Pick<BoardTag, 'id' | 'name' | 'color'>
export type NotebookPageItem = {
  tags?: string[]
  id: string
  title: string
  folderName: string | null
  version: number
  editedAt: string
  pinned: boolean
}
export type NotebookPage = { tags: NotebookTag[], pinned: NotebookPageItem[], recent: NotebookPageItem[], more: boolean }
export type NotebookVersion = { version: number, at: string, chat: boolean }
export type NotebookVersions = { items: NotebookVersion[], more: boolean, entryVersion: number }
export type NotebookVersionDetail = {
  version: number
  title: string
  body: string
  previous: { title: string, body: string } | null
}
type EntryReceipt = { id: string, version: number }
export type EntryResult = { groupId: string, refs: Record<string, string>, entries: EntryReceipt[] }

const uuid = z.uuid().toLowerCase()
const ref = z.string().regex(/^[\p{L}][\p{L}\p{N}_-]{0,62}$/u)
const entryId = z.union([uuid, z.string().startsWith('$').refine(id => ref.safeParse(id.slice(1)).success)])
const target = { id: entryId, expectedVersion: z.int().positive().optional() }
const day = z.iso.date()
export const tagName = z.string().trim().min(1).refine(name => Array.from(name).length <= 40, 'Название тега должно содержать не более 40 символов.')
const tagList = z.array(z.union([tagName, z.strictObject({ id: uuid })])).min(1).max(maxCardTags)
const maxDayShift = (Date.parse('9999-12-31') - Date.parse('0001-01-01')) / 86_400_000
const time = z.union([
  z.iso.datetime({ local: true, offset: true }),
  z.iso.datetime({ local: true, offset: true, precision: -1 }),
])
const content = {
  important: z.boolean().optional(),
  color: z.enum(boardColors).nullable().optional(),
  addTags: tagList.optional(),
  removeTags: tagList.optional(),
  dueDate: day.refine(date => !date.startsWith('0000-'), 'Укажите дату нашей эры.').nullable().optional(),
  links: z.array(z.strictObject({ at: z.int().nonnegative(), targetId: entryId, headingAt: z.int().min(1).max(298).optional() })).max(20000).optional(),
  relate: z.array(entryId).max(maxEntryRelations).optional(),
  unrelate: z.array(entryId).max(maxEntryRelations).optional(),
  title: z.string().trim().max(300).optional(),
  body: z.string().refine(value => Array.from(value).length <= 100000, {
    message: 'Текст записи должен содержать не более 100 000 символов.',
  }).optional(),
  labelSectionId: uuid.nullable().optional(),
  done: z.boolean().nullable().optional(),
  reminder: reminderSchema.nullable().optional(),
  startDate: day.nullable().optional(), endDate: day.nullable().optional(),
  startAt: time.nullable().optional(), endAt: time.nullable().optional(),
  durationMinutes: z.int().positive().optional(),
  checkedLines: z.array(z.int().nonnegative()).max(50000).nullable().optional(),
}

const entryCommandSchema = z.discriminatedUnion('op', [
  entryBatchSchema,
  z.strictObject({
    op: z.literal('create'), area, ref: ref.optional(), parentId: entryId.nullable().optional(),
    quick: z.boolean().optional(), folder: z.boolean().optional(), ...content,
  }),
  z.strictObject({
    op: z.literal('update'), ...target, ...content, append: z.string().min(1).optional(),
    replace: z.strictObject({ from: z.string().min(1), to: z.string() }).optional(),
    linkTo: entryId.optional(),
    extendMinutes: z.int().positive().optional(),
    shiftDays: z.int().min(-maxDayShift).max(maxDayShift).optional(),
    shiftMinutes: z.int().optional(),
  }),
  z.strictObject({
    op: z.literal('move'), ...target, area, parentId: entryId.nullable(), beforeId: entryId.nullable().optional(),
    labelSectionId: uuid.nullable().optional(),
  }),
  z.strictObject({ op: z.literal('mark'), ...target, done: z.boolean() }),
  z.strictObject({ op: z.literal('pin'), id: entryId, expectedVersion: z.int().positive(), pinned: z.boolean() }),
  z.strictObject({
    op: z.literal('updateTag'), id: uuid, expectedVersion: z.int().positive(),
    name: tagName.optional(), color: z.enum(boardColors).optional(),
  }),
  z.strictObject({
    op: z.literal('deleteTag'), id: uuid, expectedVersion: z.int().positive(),
    expectedCardCount: z.int().nonnegative(), expectedTaskCount: z.int().nonnegative(), expectedNoteCount: z.int().nonnegative().optional(),
  }),
  z.strictObject({ op: z.literal('shelve'), ...target, shelved: z.boolean() }),
  z.strictObject({ op: z.literal('copy'), ...target, ref: ref.optional() }),
  z.strictObject({ op: z.literal('moveToBoard'), ...target, boardId: entryId }),
  z.strictObject({ op: z.literal('sortColumn'), id: entryId, expectedVersion: z.int().positive(), by: z.enum(['title', 'dueDate']) }),
  z.strictObject({ op: z.literal('shelveColumn'), id: entryId, expectedVersion: z.int().positive(), expectedCardCount: z.int().positive() }),
  z.strictObject({ op: z.literal('delete'), ...target, expectedCardCount: z.int().nonnegative().optional() }),
  z.strictObject({ op: z.literal('keep'), ...target, area }),
  z.strictObject({ op: z.literal('archiveQuick'), ...target }),
  z.strictObject({ op: z.literal('restore'), ...target }),
])
export const entryCommandsSchema = z.array(entryCommandSchema).min(1).max(100)
export type EntryCommand = z.infer<typeof entryCommandSchema>

const noteTarget = { id: uuid, expectedVersion: z.int().positive() }
const notebookCommand = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('update'), ...noteTarget, restoreVersion: z.int().positive().max(2147483647) }),
  z.strictObject({ op: z.literal('setTemplate'), ...noteTarget, template: z.boolean() }),
  z.strictObject({ op: z.literal('extractNote'), ...noteTarget, from: z.int().nonnegative(), to: z.int().positive() }),
  z.strictObject({ op: z.literal('mergeNotes'), ...noteTarget, targetId: uuid, targetVersion: z.int().positive() }),
  z.strictObject({
    op: z.literal('applyTemplate'), ...noteTarget, parentId: uuid.nullable().optional(), title: z.string().max(300).optional(),
    at: z.int().nonnegative().optional(), to: z.int().nonnegative().optional(),
    noteId: uuid.optional(), noteVersion: z.int().positive().optional(),
  }).refine(c => c.to === undefined || (c.at !== undefined && c.to >= c.at))
    .refine(c => c.noteId
      ? !!c.noteVersion && c.title === undefined && c.parentId === undefined
      : c.noteVersion === undefined && !c.at),
])
export type NotebookCommand = z.infer<typeof notebookCommand>
const singleNotebookCommand = z.tuple([notebookCommand])

export function isNoteAction(command: { op: unknown }): command is Exclude<NotebookCommand, { op: 'update' }> {
  const { op } = command
  return op === 'setTemplate' || op === 'applyTemplate' || op === 'extractNote' || op === 'mergeNotes'
}

export function manualEntryCommandsSchema(input: unknown): z.ZodType<EntryCommand[] | [NotebookCommand]> {
  const first: unknown = Array.isArray(input) ? input[0] : undefined
  return first && typeof first === 'object' && ('restoreVersion' in first || ('op' in first && isNoteAction(first)))
    ? singleNotebookCommand : entryCommandsSchema
}

export type EntryExtension = {
  label: string
  command: Extract<EntryCommand, { op: 'update' }>
}

export const findEntriesSchema = z.strictObject({
  area,
  folder: z.boolean().optional(),
  query: z.string().trim().max(300).optional(),
  tag: tagName.optional(),
  from: day.optional(), to: day.optional(),
  labelSectionId: uuid.nullable().optional(),
  parentId: uuid.nullable().optional(),
  state: z.enum(['open', 'done', 'note']).optional(),
  list: z.enum(['all', 'tree', 'quick', 'archive']).default('all'),
  offset: z.int().nonnegative().default(0), limit: z.int().min(1).max(200).default(50),
}).refine(value => !value.from || !value.to || value.from <= value.to, { message: 'Конец периода раньше начала.' })
export type EntryFilter = z.input<typeof findEntriesSchema>

export function entryLines(body: string) {
  return body.split(/\r\n?|\n/).map(line => line.trim()).filter(Boolean)
}

export function entryCheckedLines(previousBody: string, lines: string[], checkedLines: number[]) {
  const previous = entryLines(previousBody)
  const marked = new Set(checkedLines)
  // Галочка остаётся, если строка в той же позиции сохранила свой текст.
  return lines.flatMap((line, index) => line === previous[index] && marked.has(index) ? [index] : [])
}

export function entryTitle(entry: Pick<EntryPreview, 'title' | 'preview'>) {
  return entry.title || entry.preview.split(/\r?\n/).find(line => line.trim())?.trim() || 'Без названия'
}
