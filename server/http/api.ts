import { defineEventHandler, getHeader, getQuery, getRequestURL, setResponseHeader, setResponseStatus, type H3Event } from 'h3'
import type { Pool } from 'pg'
import { z } from 'zod'
import type { Chat } from '../assistant/chat'
import { openAITranscriber, type Transcriber } from '../assistant/transcription'
import { journalPage } from '../assistant/feed'
import { decideRuleSuggestion } from '../assistant/rule-suggestions'
import { listChats, updateChat } from '../assistant/threads'
import { authenticate, login, logout } from '../auth'
import { checkWriteQuota, purgeFiles } from '../accounts/quota'
import { beginRequest } from '../db/maintenance'
import { currentGeneration } from '../restore/backups'
import {
  applyPlan, changeEntries, changeNote, changeWidgets, describeCatalog, EngineError, findEntries, homeReader, listCharts, listNotes,
  findEntryLinks, savedEntryLinks, plannerCalendar, readEntry, readGoal, readNote, readNotebookTree, readOverview, removeChart,
  readReminders, respondToReminders, runQuery, saveChart, undoGroup, undoMessage, upcoming,
} from '../engine'
import { parse, type ErrorCode } from '../engine/errors'
import { readSidebar, renameSidebarGroup } from '../engine/sidebar'
import { messageSchema, planSchema } from '../../shared/commands'
import { removeChartSchema, saveChartSchema } from '../../shared/charts'
import { widgetPlanSchema } from '../../shared/widgets'
import { noteWriteSchema } from '../../shared/notes'
import { entryCommandsSchema, findEntriesSchema } from '../../shared/planner'
import type { DataChange } from '../../shared/live'
import { readJson } from './body'
import { logFailure } from '../log'
import { HttpError } from './errors'
import { eventStreams } from './events'
import { exportRoutes } from './export'
import { fileRoutes } from './files'
import { restoreRoutes } from './restore'
import { transcriptionRoute } from './transcription'

const mutation = messageSchema.extend({ source: messageSchema.shape.source.optional() })
const plan = mutation.extend({ commands: planSchema })
const widgets = mutation.extend({ commands: widgetPlanSchema })
const editEntries = z.strictObject({
  clientId: messageSchema.shape.clientId, editId: z.uuid().optional(), commands: entryCommandsSchema,
})
const entriesQuery = z.union([
  z.strictObject({ id: z.uuid() }),
  z.strictObject({
    ...findEntriesSchema.shape,
    folder: z.enum(['true', 'false']).transform(value => value === 'true').optional(),
    parentId: z.union([z.uuid(), z.literal('root').transform(() => null)]).optional(),
    offset: z.coerce.number().int().min(0).default(0), limit: z.coerce.number().int().min(1).max(200).default(50),
  }),
])
const editNote = z.strictObject({
  clientId: messageSchema.shape.clientId,
  editId: z.uuid().optional(),
  note: noteWriteSchema,
})
const notesQuery = z.union([
  z.strictObject({ id: z.uuid().toLowerCase() }),
  z.strictObject({
    sectionId: z.uuid().toLowerCase().optional(),
    q: z.string().trim().max(200).optional(),
    offset: z.coerce.number().int().min(0).optional(),
  }),
])
const undo = z.union([
  mutation.extend({ groupId: z.uuid() }),
  mutation.extend({ messageId: z.uuid().optional() }),
])
const save = saveChartSchema.extend(mutation.shape)
const remove = removeChartSchema.extend(mutation.shape)

export function route(event: H3Event) {
  return `${event.method} ${getRequestURL(event).pathname}`
}

const errorStatus: Partial<Record<ErrorCode, number>> = {
  NOT_FOUND: 404, CONFLICT: 409, DEPENDENCY: 409, BUSY: 503,
}

export function failure(event: H3Event, error: unknown) {
  if (error instanceof HttpError) {
    setResponseStatus(event, error.status)
    return { error: { code: error.code, message: error.message } }
  }
  if (error instanceof EngineError && error.code !== 'DATABASE') {
    setResponseStatus(event, errorStatus[error.code] ?? 400)
    return { error: { code: error.code, message: error.message, details: error.details } }
  }
  logFailure(route(event).replace(/[\da-f]{8}-[\da-f-]{27}/gi, ':id'), error)
  setResponseStatus(event, 500)
  return { error: { code: 'INTERNAL', message: 'Не удалось обработать запрос.' } }
}

const removals = new Set([
  'removeGoal', 'archiveSection', 'archiveCollection', 'archiveField', 'archiveOption',
  'archiveRelation', 'deleteRecord', 'delete', 'archiveQuick', 'remove',
])

export function createApi(pool: Pool, chat: Chat, timeZone: string, currency = 'RUB', transcriber?: Transcriber,
  validate?: (event: H3Event) => Promise<void>) {
  const streams = eventStreams(pool, chat, validate)
  let home = homeReader(pool, timeZone)
  const files = fileRoutes(pool)
  const transcribe = transcriptionRoute(pool, transcriber ?? openAITranscriber({}))
  const exports = exportRoutes(pool, timeZone, currency)
  let generation: string | undefined
  const restore = restoreRoutes({ pool, timeZone, currency }, exports.active, (id, windowId) => {
    generation = id
    home = homeReader(pool, timeZone)
    streams.restored(id, windowId)
  })

  const guard = defineEventHandler(async (event) => {
    setResponseHeader(event, 'Cache-Control', 'no-store')
    const path = route(event)
    if (path === 'GET /api/health' || path === 'POST /api/auth/login') return
    try {
      event.context.noteaiSession = await authenticate(pool, event)
    }
    catch (error) {
      return failure(event, error)
    }
  })

  async function mutate(path: string, input: unknown, windowId?: string) {
    const onCommit = (change: DataChange) => chat.notifyChange(change, windowId)
    const context = (request: z.infer<typeof mutation>, label: string) => ({
      pool, timeZone, onCommit, source: request.source ?? label, clientId: request.clientId,
      expectedSchemaVersion: request.expectedSchemaVersion,
    })
    switch (path) {
      case 'POST /api/planner/reminders':
        await checkWriteQuota(pool)
        return respondToReminders(input, { pool, timeZone, onCommit })
      case 'POST /api/planner/entries': {
        const request = parse(editEntries, input)
        if (!request.commands.every(c => removals.has(c.op))) await checkWriteQuota(pool)
        return changeEntries(request.commands, { ...context(request, 'Ежедневник'), editId: request.editId, windowId })
      }
      case 'POST /api/notes': {
        const request = parse(editNote, input)
        if (!('remove' in request.note)) await checkWriteQuota(pool)
        // source участвует в проверке повторного запроса.
        return changeNote(request.note, { ...context(request, 'Правка заметки'), editId: request.editId })
      }
      case 'POST /api/notes/suggestion': {
        if ((input as { decision?: string } | null)?.decision !== 'decline') await checkWriteQuota(pool)
        const result = await decideRuleSuggestion(pool, input)
        onCommit({ targets: ['memory', 'chats'] })
        return result
      }
      case 'POST /api/widgets': {
        const request = parse(widgets, input)
        if (!request.commands.every(c => removals.has(c.op))) await checkWriteQuota(pool)
        return changeWidgets(request.commands, context(request, 'Настройка обзора'))
      }
      case 'POST /api/plan': {
        const request = parse(plan, input)
        if (!request.commands.every(c => removals.has(c.op))) await checkWriteQuota(pool)
        return applyPlan(request.commands, context(request, 'Ручная правка'))
      }
      case 'POST /api/undo': {
        await checkWriteQuota(pool)
        const request = parse(undo, input)
        const ctx = context(request, 'Отмена изменений')
        return 'groupId' in request ? undoGroup(request.groupId, ctx) : undoMessage(request.messageId, ctx)
      }
      case 'POST /api/charts': {
        await checkWriteQuota(pool)
        const { clientId, source, expectedSchemaVersion, ...chart } = parse(save, input)
        return saveChart(chart, context({ clientId, source, expectedSchemaVersion }, 'Сохранение графика'))
      }
      case 'DELETE /api/charts': {
        const { clientId, source, expectedSchemaVersion, ...chart } = parse(remove, input)
        return removeChart(chart, context({ clientId, source, expectedSchemaVersion }, 'Удаление графика'))
      }
      default: throw new HttpError(404, 'NOT_FOUND', 'Маршрут не найден.')
    }
  }

  const handler = defineEventHandler(async (event) => {
    let release: (() => void) | undefined
    try {
      const path = route(event)
      if (path === 'GET /api/health') {
        const ok = chat.isReady()
        if (!ok) setResponseStatus(event, 503)
        return { ok }
      }
      if (!validate && path === 'POST /api/auth/login') return await login(pool, event, await readJson(event))
      const session = event.context.noteaiSession as Awaited<ReturnType<typeof authenticate>> | undefined
      if (!session) throw new HttpError(401, 'UNAUTHORIZED', 'Требуется вход.')
      const windowId = getHeader(event, 'X-NoteAI-Window')
      if (windowId && !z.uuid().safeParse(windowId).success) throw new HttpError(400, 'VALIDATION', 'Некорректный идентификатор окна.')
      if (!generation) {
        const latest = await currentGeneration(pool)
        generation ??= latest
      }
      const expected = getHeader(event, 'X-NoteAI-Generation')
      if (event.method !== 'GET' && (expected || windowId) && (expected ?? 'initial') !== generation) {
        setResponseHeader(event, 'X-NoteAI-Generation', generation)
        throw new HttpError(409, 'RESTORED', 'Данные заменены. Обновите страницу.')
      }
      if (path === 'GET /api/restore' || path.startsWith('POST /api/restore/')) {
        return await restore.handle(event, path, session.tokenHash, windowId)
      }
      if (path === 'POST /api/account/cleanup' && validate) {
        parse(z.strictObject({}), await readJson(event, 1))
        if (exports.active()) throw new HttpError(409, 'BUSY', 'Дождитесь окончания выгрузки архива.')
        await purgeFiles(pool)
        streams.accountChanged()
        return { ok: true }
      }
      if (event.method !== 'GET' && path !== 'POST /api/auth/logout') release = beginRequest(pool)
      if (path === 'POST /api/export') {
        parse(z.strictObject({}), await readJson(event, 1))
        return await exports.prepare(event, session.tokenHash)
      }
      if (path.startsWith('GET /api/export/')) {
        return await exports.download(event, session.tokenHash, path.slice('GET /api/export/'.length))
      }
      if (path === 'POST /api/files' || path === 'POST /api/files/resolve' || path.startsWith('GET /api/files/')) {
        return await files(event, path)
      }
      switch (path) {
        case 'GET /api/auth/session': return {
          expiresAt: session.expiresAt, timeZone, currency, generation, ...(session.tokenHash === null && { localAccess: true }),
          account: event.context.publicAccount,
        }
        case 'POST /api/auth/logout':
          await logout(pool, event, session.tokenHash)
          streams.disconnect(session.tokenHash)
          return { ok: true }
        case 'GET /api/sidebar': return await readSidebar(pool)
        case 'PATCH /api/sidebar': {
          await checkWriteQuota(pool)
          const result = await renameSidebarGroup(pool, await readJson(event))
          chat.notifyChange({ targets: ['sidebar'] }, windowId)
          return result
        }
        case 'GET /api/chats': return await listChats(pool, getQuery(event))
        case 'PATCH /api/chats': {
          const input = await readJson(event)
          if ((input as { archived?: boolean } | null)?.archived !== true) await checkWriteQuota(pool)
          const result = await updateChat(pool, input)
          chat.notifyChange({ targets: ['chats'] }, windowId)
          return result
        }
        case 'GET /api/messages': return await chat.list(getQuery(event))
        case 'GET /api/journal': return await journalPage(pool, getQuery(event), timeZone)
        case 'GET /api/planner/calendar': return await plannerCalendar(getQuery(event), { pool, timeZone })
        case 'GET /api/planner/reminders': return await readReminders({ pool, timeZone })
        case 'GET /api/planner/links': {
          const query = parse(z.union([
            z.strictObject({ sourceId: z.uuid(), version: z.coerce.number().int().positive() }),
            z.strictObject({ query: z.string().optional(), offset: z.coerce.number().optional() }),
          ]), getQuery(event))
          if ('sourceId' in query) return await savedEntryLinks(pool, query.sourceId, query.version)
          return await findEntryLinks(query, { pool })
        }
        case 'GET /api/planner/tree': return await readNotebookTree({ pool })
        case 'GET /api/planner/entries': {
          const query = parse(entriesQuery, getQuery(event))
          if ('id' in query) return await readEntry(query.id, { pool, timeZone })
          return await findEntries(query, { pool, timeZone })
        }
        case 'GET /api/notes': {
          const query = parse(notesQuery, getQuery(event))
          if ('id' in query) return await readNote({ pool, id: query.id })
          return await listNotes({ pool, sectionId: query.sectionId ?? null, query: query.q, offset: query.offset, limit: 50 })
        }
        case 'POST /api/transcriptions':
          await checkWriteQuota(pool)
          return await transcribe(event)
        case 'POST /api/photo-plans': {
          const input = await readJson(event)
          if ((input as { decision?: string } | null)?.decision !== 'decline') await checkWriteQuota(pool)
          return await chat.decidePhoto(input, windowId)
        }
        case 'POST /api/proposals/confirm': {
          await checkWriteQuota(pool)
          if (!chat.isReady()) throw new HttpError(503, 'BUSY', 'Очередь сообщений временно недоступна.')
          return await chat.confirm(await readJson(event))
        }
        case 'POST /api/messages': {
          const input = await readJson(event)
          await checkWriteQuota(pool)
          if (!chat.isReady()) throw new HttpError(503, 'BUSY', 'Очередь сообщений временно недоступна.')
          const message = await chat.send(input, windowId)
          setResponseStatus(event, message.status === 'processing' ? 202 : 200)
          return message
        }
        case 'GET /api/events': return await streams.connect(event, session.tokenHash, generation)
        case 'GET /api/home': return await home()
        case 'GET /api/catalog': return await describeCatalog({ pool })
        case 'POST /api/query': return await runQuery(await readJson(event), { pool, timeZone })
        case 'POST /api/goals/detail': return await readGoal(await readJson(event), { pool, timeZone })
        case 'POST /api/upcoming': return await upcoming(await readJson(event), { pool, timeZone })
        case 'GET /api/charts': return await listCharts({ pool })
        case 'GET /api/overview': {
          const sectionId = parse(z.uuid().optional(), getQuery(event).sectionId)
          return await readOverview({ pool, sectionId, timeZone })
        }
        case 'POST /api/planner/reminders':
        case 'POST /api/planner/entries':
        case 'POST /api/notes':
        case 'POST /api/notes/suggestion':
        case 'POST /api/widgets':
        case 'POST /api/plan':
        case 'POST /api/undo':
        case 'POST /api/charts':
        case 'DELETE /api/charts': {
          // Текст до 100 000 символов с учётом экранирования JSON.
          const longText = path === 'POST /api/notes' || path === 'POST /api/planner/entries'
          return await mutate(path, await readJson(event, longText ? 1280 : undefined), windowId)
        }
        default: throw new HttpError(404, 'NOT_FOUND', 'Маршрут не найден.')
      }
    }
    catch (error) {
      if (event.node.res.headersSent || event.node.res.destroyed) return
      return failure(event, error)
    }
    finally { release?.() }
  })
  function close() {
    streams.close()
    exports.close()
    restore.close()
  }
  return {
    guard, handler, disconnect: streams.disconnect, accountChanged: streams.accountChanged,
    busy: () => exports.active() || restore.active(), close,
  }
}
