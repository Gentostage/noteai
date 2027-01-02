import { getQuery, type H3Event } from 'h3'
import { z } from 'zod'
import { messageSchema } from '../../shared/commands'
import { findEntriesSchema, manualEntryCommandsSchema } from '../../shared/planner'
import {
  changeEntries, findEntries, findEntryLinks, plannerCalendar, plannerTasks, readBoard, readBoards, readTags, readEntry, readNotebookPage, readNotebookTree, readReminders,
  readNotebookVersion, readNotebookVersions, respondToReminders, savedEntryLinks,
} from '../engine'
import { parse } from '../engine/errors'
import { readLinkContent } from '../engine/entry-link-preview'
import { readNoteTemplates } from '../engine/note-template'
import type { ApiContext, ApiRequest } from './api'
import { readJson } from './body'

const editEntries = z.strictObject({
  clientId: messageSchema.shape.clientId, editId: z.uuid().optional(),
})
const boardsQuery = z.strictObject({ id: z.uuid().optional() })
const notesQuery = z.union([
  z.strictObject({ tag: z.uuid().optional(), limit: z.coerce.number().int().min(1).lt(2147483647).default(30) }),
  z.strictObject({ templates: z.literal('1'), offset: z.coerce.number().int().nonnegative().max(2147483647).default(0) }),
])
const versionNumber = z.coerce.number().int().positive().max(2147483647)
const versionId = z.uuid().toLowerCase()
const versionsQuery = z.strictObject({
  id: versionId, before: versionNumber.optional(), limit: z.coerce.number().int().min(1).max(200).default(30),
})
const versionQuery = z.strictObject({ id: versionId, version: versionNumber })
const entriesQuery = z.union([
  z.strictObject({ id: z.uuid() }),
  z.strictObject({
    ...findEntriesSchema.shape,
    folder: z.enum(['true', 'false']).transform(value => value === 'true').optional(),
    parentId: z.union([z.uuid(), z.literal('root').transform(() => null)]).optional(),
    offset: z.coerce.number().int().min(0).default(0), limit: z.coerce.number().int().min(1).max(200).default(50),
  }),
])

export function plannerRoutes({ pool, timeZone, checkQuota }: ApiContext) {
  function entries(event: H3Event) {
    const query = parse(entriesQuery, getQuery(event))
    if ('id' in query) return readEntry(query.id, { pool, timeZone })
    return findEntries(query, { pool, timeZone })
  }

  function links(event: H3Event) {
    const query = parse(z.union([
      z.strictObject({ sourceId: z.uuid(), version: z.coerce.number().int().positive() }),
      z.strictObject({ id: z.uuid() }),
      z.strictObject({ id: z.uuid(), preview: z.literal('1'), heading: z.string().min(1).max(298).optional() }),
      z.strictObject({ query: z.string().optional(), offset: z.coerce.number().optional(), resolve: z.literal('1').optional() }),
    ]), getQuery(event))
    if ('sourceId' in query) return savedEntryLinks(pool, query.sourceId, query.version)
    if ('id' in query) return readLinkContent(query, { pool })
    const { resolve, ...filter } = query
    return findEntryLinks(filter, { pool, resolve: !!resolve })
  }

  function versions(event: H3Event) {
    const { id, before, limit } = parse(versionsQuery, getQuery(event))
    return readNotebookVersions(id, before, limit, { pool })
  }

  function version(event: H3Event) {
    const query = parse(versionQuery, getQuery(event))
    return readNotebookVersion(query.id, query.version, { pool })
  }

  async function edit({ event, windowId, onCommit }: ApiRequest) {
    // Текст до 100 000 символов с учётом экранирования JSON.
    const input = await readJson(event, 1280)
    const rawCommands = input && typeof input === 'object' && 'commands' in input ? input.commands : undefined
    const { clientId, editId, commands } = parse(editEntries.extend({ commands: manualEntryCommandsSchema(rawCommands) }), input)
    await checkQuota(commands)
    return changeEntries(commands, { pool, timeZone, onCommit, source: 'Ежедневник', clientId, editId, windowId })
  }

  async function respond({ event, onCommit }: ApiRequest) {
    const input = await readJson(event)
    await checkQuota()
    return respondToReminders(input, { pool, timeZone, onCommit })
  }

  return {
    entries, links, edit, respond, version, versions,
    boards: (event: H3Event) => {
      const { id } = parse(boardsQuery, getQuery(event))
      return id ? readBoard(id, { pool }) : readBoards({ pool })
    },
    tasks: async (event: H3Event) => plannerTasks(await readJson(event), { pool, timeZone }),
    tags: () => readTags(pool),
    calendar: (event: H3Event) => plannerCalendar(getQuery(event), { pool, timeZone }),
    reminders: () => readReminders({ pool, timeZone }),
    tree: () => readNotebookTree({ pool }),
    notes: (event: H3Event) => {
      const query = parse(notesQuery, getQuery(event))
      if ('templates' in query) return readNoteTemplates(pool, query.offset)
      return readNotebookPage(query.limit, { pool }, query.tag)
    },
  }
}
