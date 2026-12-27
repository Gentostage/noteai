import { z } from 'zod'

export type EntryPeriod = {
  startDate: string | null
  endDate: string | null
  startAt: string | null
  endAt: string | null
}

export type EntryPreview = EntryPeriod & {
  id: string
  title: string
  preview: string
  parentId: string | null
  labelSectionId: string | null
  position: number
  done: boolean | null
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
export type EntryDetail = {
  entry: EntryItem
  path: { id: string, title: string }[]
  children: EntryPreview[]
}
export type EntryPage = { items: EntryPreview[], more: boolean }
export type EntryReceipt = { id: string, version: number }
export type EntryResult = { groupId: string, refs: Record<string, string>, entries: EntryReceipt[] }

const uuid = z.uuid().toLowerCase()
const ref = z.string().regex(/^[\p{L}][\p{L}\p{N}_-]{0,62}$/u)
const entryId = z.union([uuid, z.string().startsWith('$').refine(id => ref.safeParse(id.slice(1)).success)])
const target = { id: entryId, expectedVersion: z.int().positive().optional() }
const day = z.iso.date()
const maxDayShift = (Date.parse('9999-12-31') - Date.parse('0001-01-01')) / 86_400_000
const time = z.union([
  z.iso.datetime({ local: true, offset: true }),
  z.iso.datetime({ local: true, offset: true, precision: -1 }),
])
const content = {
  title: z.string().trim().max(300).optional(),
  body: z.string().refine(value => Array.from(value).length <= 100000, {
    message: 'Текст записи должен содержать не более 100 000 символов.',
  }).optional(),
  labelSectionId: uuid.nullable().optional(),
  done: z.boolean().nullable().optional(),
  startDate: day.nullable().optional(), endDate: day.nullable().optional(),
  startAt: time.nullable().optional(), endAt: time.nullable().optional(),
  durationMinutes: z.int().positive().optional(),
  checkedLines: z.array(z.int().nonnegative()).max(50000).nullable().optional(),
}

export const entryCommandSchema = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.literal('create'), ref: ref.optional(), parentId: entryId.nullable().optional(),
    quick: z.boolean().optional(), ...content,
  }),
  z.strictObject({
    op: z.literal('update'), ...target, ...content, append: z.string().min(1).optional(),
    extendMinutes: z.int().positive().optional(),
    shiftDays: z.int().min(-maxDayShift).max(maxDayShift).optional(),
    shiftMinutes: z.int().optional(),
  }),
  z.strictObject({
    op: z.literal('move'), ...target, parentId: entryId.nullable(), beforeId: entryId.nullable().optional(),
    labelSectionId: uuid.nullable().optional(),
  }),
  z.strictObject({ op: z.literal('mark'), ...target, done: z.boolean() }),
  z.strictObject({ op: z.literal('delete'), ...target }),
  z.strictObject({ op: z.literal('keep'), ...target }),
  z.strictObject({ op: z.literal('restore'), ...target }),
])
export const entryCommandsSchema = z.array(entryCommandSchema).min(1).max(100)
export type EntryCommand = z.infer<typeof entryCommandSchema>

export type EntryExtension = {
  label: string
  command: Extract<EntryCommand, { op: 'update' }>
}

export const findEntriesSchema = z.strictObject({
  query: z.string().trim().max(300).optional(),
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
