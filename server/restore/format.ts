import { z } from 'zod'
import { boardColors, maxCardTags } from '../../shared/boards'
import { dataChatTargetKinds, maxChatTargetLabel, maxChatTargets, replyKinds } from '../../shared/chat'
import { helpTargetSlug, maxHelpTargetSlug } from '../../shared/help'
import { insideSchema, planSchema } from '../../shared/commands'
import { aggregateSchema, decimalSchema, fieldTypeSchema } from '../../shared/fields'
import { maxFileSize } from '../../shared/files'
import { goalPeriodSchema } from '../../shared/goal-period'
import { entryAreas, maxEntryRelations } from '../../shared/planner'
import { tableConditionsSchema } from '../../shared/query'
import { recordFileIdsSchema } from '../../shared/record-files'
import { tableColumnSchema } from '../../shared/table-columns'
import { reminderSchema } from '../../shared/reminders'
import { ruleTextSchema } from '../../shared/rules'
import { widgetSizes } from '../../shared/widgets'
import { EngineError } from '../engine/errors'
import { safeName } from '../files'

const id = z.uuid().lowercase()
const version = z.int32().positive().lt(2147483647)
const position = z.int32().lt(2147483647)
const name = z.string().min(1).max(200).refine(s => !!s.trim())
const instant = z.iso.datetime({ offset: true })
// Первый формат записывал время напоминаний текстом PostgreSQL.
const databaseInstant = z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{1,6})?[+-]\d{2}(?::\d{2})?$/)
const reminderInstant = z.union([instant, databaseInstant])
const date = z.iso.date().nullable()
const path = z.string().nullable()
const flag = z.boolean()
const currency = z.string().regex(/^[A-Z]{3}$/)
const digest = z.string().regex(/^[0-9a-f]{64}$/)
const createdBy = z.enum(['ai', 'user'])
const object = z.record(z.string(), z.unknown())
const named = { id, name, version, position, archived: flag }
const timestamps = { createdAt: instant, updatedAt: instant }
const sectionId = id.nullable()
const text = z.string()
const area = z.enum(entryAreas)
const related = id.array().max(maxEntryRelations).refine(ids => new Set(ids).size === ids.length)
const entryTags = id.array().max(maxCardTags).refine(ids => new Set(ids).size === ids.length)
const dueDate = z.iso.date().refine(value => !value.startsWith('0000-')).nullable()
const boardColor = z.enum(boardColors)

export const latestFormatVersion = 8

export const header = z.strictObject({
  formatVersion: z.literal([1, 2, 3, 4, 5, 6, 7, latestFormatVersion]), exportedAt: instant,
  timeZone: z.string().max(100), currency, schemaVersion: z.int32().nonnegative().lt(2147483647),
})

const attachment = z.strictObject({
  id, name: z.string().refine(value => safeName(value, 1) === value), type: text, createdAt: instant,
  width: z.int32().positive().nullable(), height: z.int32().positive().nullable(),
  size: z.int32().min(0).max(maxFileSize), sha256: digest, path,
})

const pending = z.strictObject({
  schemaVersion: z.int32().nonnegative(), fingerprint: digest,
  commands: planSchema.refine(commands => commands.every(c => ['createRecord', 'updateRecord', 'deleteRecord'].includes(c.op))),
})

const chatTargetLabel = z.string().min(1).max(maxChatTargetLabel)
const chatTargets = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.enum(dataChatTargetKinds), id, label: chatTargetLabel, open: flag.optional() }),
  z.strictObject({ kind: z.literal('help'), id: z.string().max(maxHelpTargetSlug).regex(helpTargetSlug), label: chatTargetLabel, open: z.literal(false).optional() }),
  z.strictObject({ kind: z.literal('roadmap'), id: z.literal('roadmap'), label: chatTargetLabel, open: z.literal(false).optional() }),
]).array().max(maxChatTargets).refine(targets => targets.filter(target => target.open).length <= 1)

// Схемы описывают публичный формат. Вложенные формулы, запросы и роли проверяет
// движок, когда уже доступны все объекты, в том числе ссылки вперёд.
export const rows = {
  sidebarGroups: z.strictObject({ id: z.enum(['tables', 'boards', 'notes']), name: name.max(80), version }),
  sections: z.strictObject({ ...named, builtin: area.nullable(), hiddenOnHome: flag, path }),
  collections: z.strictObject({
    ...named, sectionId: id, titleFieldId: id.nullable(), excludeFromTotalsFieldId: id.nullable(), event: object.nullable(), path,
    columns: tableColumnSchema.extend({ fieldId: id }).array().nullish(),
  }),
  fields: z.strictObject({
    ...named, collectionId: id, type: fieldTypeSchema, unit: text.nullable(), aggregates: aggregateSchema.array(),
    computed: object.nullable(), targetCollectionId: id.nullable(), required: flag.optional(), inside: insideSchema(id).nullable().optional(),
  }).refine(f => (f.type === 'link') === (f.targetCollectionId !== null)),
  options: z.strictObject({ ...named, fieldId: id, color: boardColor.optional() }),
  tableFilters: z.strictObject({ ...named, collectionId: id, filter: tableConditionsSchema, groupBy: id.nullable() }),
  tags: z.strictObject({ id, name: name.refine(value => Array.from(value).length <= 40), color: boardColor, version, archived: flag }),
  relations: z.strictObject({ ...named, sourceCollectionId: id, targetCollectionId: id }),
  records: z.strictObject({ collectionId: id, id, version, ...timestamps, values: object, fileIds: recordFileIdsSchema.optional() }),
  computed: z.strictObject({ collectionId: id, id, values: object }),
  edges: z.strictObject({ relationId: id, id, version, sourceId: id, targetId: id }),
  goals: z.strictObject({
    id, sectionId: id, name, position, version, query: object, period: goalPeriodSchema, direction: z.enum(['atLeast', 'atMost']),
    currency: currency.nullable(), unit: text.nullable(),
  }),
  goalTargets: z.strictObject({ goalId: id, from: z.iso.date(), amount: decimalSchema }),
  widgets: z.strictObject({
    id, sectionId: id, title: text, root: object, style: object, bindings: object, pinned: flag,
    position, homePosition: position.nullable(), homeSize: z.enum(widgetSizes).nullable().optional(), version,
  }),
  dismissedOverviews: z.strictObject({ sectionId: id }),
  widgetTemplates: z.strictObject({ id, sectionId: id, name, root: object, style: object, version }),
  memory: z.strictObject({ id, sectionId, title: text.max(100), text: text.max(200000), enabled: flag, createdBy, position, version })
    .refine(r => r.enabled ? ruleTextSchema.safeParse(r.text).success : [...r.text].length <= 100000),
  entries: z.strictObject({
    id, area, folder: flag, pinned: flag.optional(), template: flag.optional(), editedAt: instant.optional(), related: related.optional(),
    tags: entryTags.optional(), important: flag.optional(), dueDate: dueDate.optional(), shelvedAt: instant.nullable().optional(),
    color: boardColor.nullable().optional(),
    parentId: id.nullable(), position, title: text, body: text, labelSectionId: sectionId,
    done: flag.nullable(), doneAt: instant.nullable(), startDate: date, endDate: date, startAt: instant.nullable(),
    endAt: instant.nullable(), reminder: reminderSchema.nullish(), reminderSetAt: instant.nullish(), reminderVersion: version.optional(),
    expiresAt: instant.nullable(), checkedLines: z.int32().nonnegative().array().nullable(), version, createdBy, ...timestamps, path,
  }).refine(entry => !(entry.pinned || entry.template) || (entry.area === 'notes' && !entry.folder))
    .refine(entry => entry.area !== 'boards' || (!!entry.title.trim() && (entry.folder || entry.related !== undefined)))
    .refine(entry => !(entry.related?.length || entry.dueDate || entry.shelvedAt) || (entry.area === 'boards' && !entry.folder))
    .refine(entry => !entry.tags?.length || ((entry.area === 'boards' || entry.area === 'notes') && !entry.folder)
      || (entry.area === 'planner' && entry.expiresAt === null))
    .refine(entry => !entry.important || (entry.area === 'planner' && entry.expiresAt === null))
    .refine(entry => !entry.color || (entry.area === 'boards' && entry.folder && entry.parentId !== null)),
  reminders: z.strictObject({ entryId: id, handledAt: reminderInstant, snoozedUntil: reminderInstant.nullable() }),
  entryLinks: z.strictObject({ sourceId: id, at: z.int32().nonnegative(), targetId: id.nullable(), headingAt: z.int32().min(1).max(298).nullish() }),
  files: attachment,
  missingFiles: z.strictObject({ id, name: text }),
  chats: z.strictObject({ id, sectionId, title: text, archived: flag, ...timestamps }),
  messages: z.strictObject({
    id, chatId: id, openSectionId: sectionId, openMain: flag, needsNewChat: flag.optional(), position: position.positive(),
    transitions: z.strictObject({ sectionId, draft: text }).array(), role: z.enum(['user', 'assistant']), text,
    status: z.enum(['processing', 'done', 'error']), resultKind: z.enum(replyKinds).nullable(), replyTo: id.nullable(),
    createdAt: instant, startedAt: instant.nullable(), completedAt: instant.nullable(), targets: chatTargets.optional(),
  }).refine(message => !message.targets?.length || (message.role === 'assistant' && message.status === 'done')),
  messageFiles: z.strictObject({ messageId: id, fileId: id, position: z.int32().min(0).max(4) }),
  photoPlans: z.strictObject({
    id: id.optional(), messageId: id, sourceId: id, status: z.enum(['pending', 'accepted', 'declined', 'replaced', 'stale']),
    details: z.strictObject({ label: text, value: text.optional() }).array(), pending: pending.nullish(),
  }),
  ruleSuggestions: z.strictObject({
    messageId: id, title: text.max(100), text: ruleTextSchema, sectionId, enabled: flag,
    status: z.enum(['pending', 'accepted', 'declined']),
  }),
  forwardedMessages: z.strictObject({ proposalId: id, sectionId: id, messageId: id.nullable(), error: text.nullish() }),
}
export type Kind = keyof typeof rows
export type Header = z.infer<typeof header>
export type Attachment = z.infer<typeof attachment>

export function invalid(message = 'Неверный формат noteai.json. Выберите полный архив NoteAI.'): never {
  throw new EngineError('VALIDATION', message)
}
