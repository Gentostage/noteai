import { defineEventHandler, getHeader, getRequestURL, setResponseHeader, setResponseStatus, type H3Event } from 'h3'
import type { Pool } from 'pg'
import { z } from 'zod'
import type { DataChange } from '../../shared/live'
import type { Identity } from '../accounts/auth'
import { checkWriteQuota, purgeFiles } from '../accounts/quota'
import type { Chat } from '../assistant/chat'
import type { Transcriber } from '../assistant/transcription'
import { beginRequest } from '../db/maintenance'
import { EngineError, homeReader } from '../engine'
import { parse, type ErrorCode } from '../engine/errors'
import { logFailure } from '../log'
import { currentGeneration } from '../restore/backups'
import { agentRoutes } from './agents'
import { readJson } from './body'
import { chatRoutes } from './chat'
import { HttpError } from './errors'
import { eventStreams } from './events'
import { exportRoutes } from './export'
import { fileRoutes } from './files'
import { formulaRoutes } from './formulas'
import { noteRoutes } from './notes'
import { plannerRoutes } from './planner'
import { restoreRoutes } from './restore'
import { workspaceRoutes } from './workspace'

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

type Session = Pick<Identity, 'tokenHash' | 'expiresAt'>

export type ApiRequest = {
  event: H3Event
  windowId?: string
  onCommit: (change: DataChange) => void
}

export type ApiContext = {
  pool: Pool
  timeZone: string
  checkQuota: (commands?: readonly { op: string }[]) => Promise<void>
}

export function createApi(pool: Pool, chat: Chat, timeZone: string, currency: string, transcriber: Transcriber,
  validate: (event: H3Event) => Promise<void>) {
  const context: ApiContext = {
    pool, timeZone,
    checkQuota: commands => checkWriteQuota(pool, commands),
  }
  const streams = eventStreams(chat, validate)
  let home = homeReader(pool, timeZone)
  const files = fileRoutes(pool)
  const conversation = chatRoutes(context, chat, transcriber)
  const exports = exportRoutes(pool, timeZone, currency)
  let generation: string | undefined
  const restore = restoreRoutes({ pool, timeZone, currency }, exports.active, (id, windowId) => {
    generation = id
    home = homeReader(pool, timeZone)
    streams.restored(id, windowId)
  })
  const formulas = formulaRoutes(context, currency)
  const notes = noteRoutes(context)
  const planner = plannerRoutes(context)
  const workspace = workspaceRoutes(context)
  const agents = agentRoutes(context)

  function dispatch(path: string, session: Session, generation: string, request: ApiRequest) {
    const { event, windowId } = request
    switch (path) {
      case 'GET /api/auth/session': return {
        expiresAt: session.expiresAt, timeZone, currency, generation, ...(session.tokenHash === null && { localAccess: true }),
        account: event.context.publicAccount,
      }
      case 'GET /api/events': return streams.connect(event, session.tokenHash, generation)
      case 'GET /api/agents/calls': return agents.calls(event)
      case 'GET /api/agents/call': return agents.detail(event)
      case 'GET /api/agents/issues': return agents.issues(event)
      case 'POST /api/account/cleanup': return cleanup(event)
      case 'POST /api/export': return prepareExport(event, session.tokenHash)
      case 'GET /api/restore':
      case 'POST /api/restore/preview':
      case 'POST /api/restore/cancel':
      case 'POST /api/restore/apply':
      case 'POST /api/restore/undo': return restore.handle(event, path, session.tokenHash, windowId)
      case 'POST /api/files':
      case 'POST /api/files/resolve': return files(event, path)

      case 'GET /api/chats': return conversation.chats(event)
      case 'PATCH /api/chats': return conversation.edit(request)
      case 'GET /api/messages': return conversation.messages(event)
      case 'POST /api/messages': return conversation.send(request)
      case 'GET /api/journal': return conversation.journal(event)
      case 'POST /api/transcriptions': return conversation.transcription(request)
      case 'POST /api/photo-plans': return conversation.decidePhoto(request)
      case 'POST /api/proposals/confirm': return conversation.confirm(request)

      case 'GET /api/boards': return planner.boards(event)
      case 'POST /api/planner/tasks': return planner.tasks(event)
      case 'GET /api/planner/tags': return planner.tags()
      case 'GET /api/planner/calendar': return planner.calendar(event)
      case 'GET /api/planner/entries': return planner.entries(event)
      case 'POST /api/planner/entries': return planner.edit(request)
      case 'GET /api/planner/links': return planner.links(event)
      case 'GET /api/planner/reminders': return planner.reminders()
      case 'POST /api/planner/reminders': return planner.respond(request)
      case 'GET /api/planner/tree': return planner.tree()
      case 'GET /api/planner/notes': return planner.notes(event)
      case 'GET /api/planner/versions': return planner.versions(event)
      case 'GET /api/planner/version': return planner.version(event)

      case 'GET /api/notes': return notes.read(event)
      case 'POST /api/notes': return notes.edit(request)
      case 'POST /api/notes/suggestion': return notes.decideSuggestion(request)

      case 'GET /api/home': return home()
      case 'GET /api/sidebar': return workspace.sidebar()
      case 'PATCH /api/sidebar': return workspace.renameGroup(request)
      case 'GET /api/catalog': return workspace.catalog()
      case 'POST /api/fields/archive-check': return workspace.fieldArchive(event)
      case 'POST /api/formulas/records': return formulas.records(event)
      case 'POST /api/formulas/preview': return formulas.preview(event)
      case 'POST /api/query': return workspace.query(event)
      case 'POST /api/columns/preview': return workspace.columnPreview(event)
      case 'POST /api/records/selection': return workspace.recordSelection(event)
      case 'POST /api/records/batch': return workspace.editRecords(request)
      case 'POST /api/record-parts': return workspace.recordParts(event)
      case 'POST /api/search': return workspace.search(event)
      case 'POST /api/goals/detail': return workspace.goalDetail(event)
      case 'POST /api/upcoming': return workspace.upcoming(event)
      case 'GET /api/overview': return workspace.overview(event)
      case 'POST /api/widgets/preview': return workspace.preview(event)
      case 'POST /api/widgets': return workspace.editWidgets(request)
      case 'POST /api/plan': return workspace.editData(request)
      case 'POST /api/undo': return workspace.undoChanges(request)
      case 'GET /api/charts': return workspace.charts()
      case 'POST /api/charts': return workspace.saveChartConfig(request)
      case 'DELETE /api/charts': return workspace.removeChartConfig(request)

      default:
        if (path.startsWith('GET /api/export/')) return exports.download(event, session.tokenHash, path.slice('GET /api/export/'.length))
        if (path.startsWith('GET /api/files/')) return files(event, path)
        if (path.startsWith('POST /api/restore/')) return restore.handle(event, path, session.tokenHash, windowId)
        throw new HttpError(404, 'NOT_FOUND', 'Маршрут не найден.')
    }
  }

  async function cleanup(event: H3Event) {
    parse(z.strictObject({}), await readJson(event, 1))
    if (exports.active()) throw new HttpError(409, 'BUSY', 'Дождитесь окончания выгрузки архива.')
    await purgeFiles(pool)
    streams.accountChanged()
    return { ok: true }
  }

  async function prepareExport(event: H3Event, tokenHash: Session['tokenHash']) {
    parse(z.strictObject({}), await readJson(event, 1))
    return exports.prepare(event, tokenHash)
  }

  const handler = defineEventHandler(async (event) => {
    let release: (() => void) | undefined
    try {
      const session = event.context.noteaiSession as Session | undefined
      if (!session) throw new HttpError(401, 'UNAUTHORIZED', 'Требуется вход.')
      const path = route(event)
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
      if (event.method !== 'GET' && path !== 'POST /api/account/cleanup' && !path.startsWith('POST /api/restore/')) {
        release = beginRequest(pool)
      }
      return await dispatch(path, session, generation, {
        event, windowId, onCommit: change => chat.notifyChange(change, windowId),
      })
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
    handler, disconnect: streams.disconnect, accountChanged: streams.accountChanged,
    busy: () => exports.active() || restore.active(), close,
  }
}
