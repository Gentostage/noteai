import { defineEventHandler, getQuery, getRequestURL, setResponseHeader, setResponseStatus, type H3Event } from 'h3'
import type { Pool } from 'pg'
import { z } from 'zod'
import type { Chat } from '../assistant/chat'
import { journalPage } from '../assistant/feed'
import { decideRuleSuggestion } from '../assistant/rule-suggestions'
import { listChats, updateChat } from '../assistant/threads'
import { authenticate, login, logout } from '../auth'
import {
  applyPlan, changeNote, changeWidgets, describeCatalog, EngineError, homeReader, listCharts, listNotes, readNote, readOverview, removeChart,
  runQuery, saveChart, undoGroup, undoMessage, upcoming,
} from '../engine'
import { parse, type ErrorCode } from '../engine/errors'
import { messageSchema, planSchema } from '../../shared/commands'
import { removeChartSchema, saveChartSchema } from '../../shared/charts'
import { widgetPlanSchema } from '../../shared/widgets'
import { noteWriteSchema } from '../../shared/notes'
import { readJson } from './body'
import { HttpError } from './errors'
import { eventStreams } from './events'

const mutation = messageSchema.extend({ source: messageSchema.shape.source.optional() })
const plan = mutation.extend({ commands: planSchema })
const widgets = mutation.extend({ commands: widgetPlanSchema })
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

function route(event: H3Event) {
  return `${event.method} ${getRequestURL(event).pathname}`
}

const errorStatus: Partial<Record<ErrorCode, number>> = {
  NOT_FOUND: 404, CONFLICT: 409, DEPENDENCY: 409, BUSY: 503,
}

function failure(event: H3Event, error: unknown) {
  if (error instanceof HttpError) {
    setResponseStatus(event, error.status)
    return { error: { code: error.code, message: error.message } }
  }
  if (error instanceof EngineError && error.code !== 'DATABASE') {
    setResponseStatus(event, errorStatus[error.code] ?? 400)
    return { error: { code: error.code, message: error.message, details: error.details } }
  }
  setResponseStatus(event, 500)
  return { error: { code: 'INTERNAL', message: 'Не удалось обработать запрос.' } }
}

export function createApi(pool: Pool, chat: Chat, timeZone: string, currency = 'RUB') {
  const streams = eventStreams(pool, chat)
  const home = homeReader(pool, timeZone)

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

  async function mutate(path: string, input: unknown) {
    const context = (request: z.infer<typeof mutation>, label: string) => ({
      pool, timeZone, source: request.source ?? label, clientId: request.clientId,
      expectedSchemaVersion: request.expectedSchemaVersion,
    })
    switch (path) {
      case 'POST /api/notes': {
        const request = parse(editNote, input)
        // source участвует в проверке повторного запроса.
        return changeNote(request.note, { ...context(request, 'Правка заметки'), editId: request.editId })
      }
      case 'POST /api/notes/suggestion': return decideRuleSuggestion(pool, input)
      case 'POST /api/widgets': {
        const request = parse(widgets, input)
        return changeWidgets(request.commands, context(request, 'Настройка обзора'))
      }
      case 'POST /api/plan': {
        const request = parse(plan, input)
        return applyPlan(request.commands, context(request, 'Ручная правка'))
      }
      case 'POST /api/undo': {
        const request = parse(undo, input)
        const ctx = context(request, 'Отмена изменений')
        return 'groupId' in request ? undoGroup(request.groupId, ctx) : undoMessage(request.messageId, ctx)
      }
      case 'POST /api/charts': {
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
    try {
      const path = route(event)
      if (path === 'GET /api/health') {
        const ok = chat.isReady()
        if (!ok) setResponseStatus(event, 503)
        return { ok }
      }
      if (path === 'POST /api/auth/login') return await login(pool, event, await readJson(event))
      const session = event.context.noteaiSession as Awaited<ReturnType<typeof authenticate>> | undefined
      if (!session) throw new HttpError(401, 'UNAUTHORIZED', 'Требуется вход.')
      switch (path) {
        case 'GET /api/auth/session': return {
          expiresAt: session.expiresAt, timeZone, currency, ...(session.tokenHash === null && { localAccess: true }),
        }
        case 'POST /api/auth/logout':
          await logout(pool, event, session.tokenHash)
          streams.disconnect(session.tokenHash)
          return { ok: true }
        case 'GET /api/chats': return await listChats(pool, getQuery(event))
        case 'PATCH /api/chats': {
          const result = await updateChat(pool, await readJson(event))
          chat.notifyChange()
          return result
        }
        case 'GET /api/messages': return await chat.list(getQuery(event))
        case 'GET /api/journal': return await journalPage(pool, getQuery(event), timeZone)
        case 'GET /api/notes': {
          const query = parse(notesQuery, getQuery(event))
          if ('id' in query) return await readNote({ pool, id: query.id })
          return await listNotes({ pool, sectionId: query.sectionId ?? null, query: query.q, offset: query.offset, limit: 50 })
        }
        case 'POST /api/proposals/confirm': {
          if (!chat.isReady()) throw new HttpError(503, 'BUSY', 'Очередь сообщений временно недоступна.')
          return await chat.confirm(await readJson(event))
        }
        case 'POST /api/messages': {
          const input = await readJson(event)
          if (!chat.isReady()) throw new HttpError(503, 'BUSY', 'Очередь сообщений временно недоступна.')
          const message = await chat.send(input)
          setResponseStatus(event, message.status === 'processing' ? 202 : 200)
          return message
        }
        case 'GET /api/events': return await streams.connect(event, session.tokenHash)
        case 'GET /api/home': return await home()
        case 'GET /api/catalog': return await describeCatalog({ pool })
        case 'POST /api/query': return await runQuery(await readJson(event), { pool, timeZone })
        case 'POST /api/upcoming': return await upcoming(await readJson(event), { pool, timeZone })
        case 'GET /api/charts': return await listCharts({ pool })
        case 'GET /api/overview': {
          const sectionId = parse(z.uuid().optional(), getQuery(event).sectionId)
          return await readOverview({ pool, sectionId, timeZone })
        }
        case 'POST /api/notes':
        case 'POST /api/notes/suggestion':
        case 'POST /api/widgets':
        case 'POST /api/plan':
        case 'POST /api/undo':
        case 'POST /api/charts':
        case 'DELETE /api/charts': {
          // Запись в памяти в JSON может занимать несколько байтов на один символ.
          const result = await mutate(path, await readJson(event, path === 'POST /api/notes' ? 1280 : undefined))
          chat.notifyChange()
          return result
        }
        default: throw new HttpError(404, 'NOT_FOUND', 'Маршрут не найден.')
      }
    }
    catch (error) {
      return failure(event, error)
    }
  })
  return { guard, handler, disconnect: streams.disconnect, close: streams.close }
}
