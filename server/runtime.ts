import { setTimeout as delay } from 'node:timers/promises'
import { Pool } from 'pg'
import { createChat } from './assistant/chat'
import { openAIProvider } from './assistant/openai'
import { openAITranscriber } from './assistant/transcription'
import { assertLocalAccessHost } from './auth/local-access'
import { createApi } from './http/api'
import { clearExpiredEntries } from './engine/entry-life'
import { indexLegacyLinks } from './engine/entry-links'
import { availableBackups } from './restore/backups'

function createRuntime() {
  assertLocalAccessHost()
  const connectionString = process.env.DATABASE_URL
  if (!connectionString) throw new Error('В окружении сервера не задан DATABASE_URL.')
  const pool = new Pool({ connectionString, connectionTimeoutMillis: 2000, lock_timeout: 2000 })
  pool.on('error', () => console.error('NoteAI: потеряно соединение с БД.'))
  const timeZone = process.env.NOTEAI_TIME_ZONE || 'Europe/Moscow'
  const currency = process.env.NOTEAI_CURRENCY?.trim().toUpperCase() || 'RUB'
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error('В NOTEAI_CURRENCY нужен трёхбуквенный код валюты.')
  const effort = process.env.OPENAI_REASONING_EFFORT
  const credentials = { apiKey: process.env.OPENAI_API_KEY, proxyUrl: process.env.AI_PROXY_URL }
  const provider = openAIProvider({
    ...credentials, model: process.env.OPENAI_MODEL,
    effort: effort === 'low' || effort === 'none' ? effort : undefined,
  })
  const chat = createChat({ pool, provider, timeZone, currency })
  const transcriber = openAITranscriber({ ...credentials, model: process.env.OPENAI_TRANSCRIBE_MODEL })
  const api = createApi(pool, chat, timeZone, currency, transcriber)
  const shutdown = new AbortController()
  let startup: Promise<void> | undefined
  let closing: Promise<void> | undefined
  let cleanup: ReturnType<typeof setInterval> | undefined

  async function expireQuickNotes() {
    try { await availableBackups(pool) }
    catch {
      if (!shutdown.signal.aborted) console.error('NoteAI: очистку копий повторим позже.')
    }
    try {
      if (await clearExpiredEntries({ pool, timeZone })) chat.notifyChange({ targets: ['planner'] })
    }
    catch {
      if (!shutdown.signal.aborted) console.error('NoteAI: очистку архива быстрых заметок повторим позже.')
    }
  }

  async function startQueue() {
    let logged = false
    while (!shutdown.signal.aborted) {
      try {
        await indexLegacyLinks(pool)
        await chat.start()
        if (!shutdown.signal.aborted) {
          void expireQuickNotes()
          cleanup = setInterval(expireQuickNotes, 60 * 60 * 1000)
          cleanup.unref()
        }
        return
      }
      catch {
        if (shutdown.signal.aborted) return
        if (!logged) {
          console.error('NoteAI: очередь сообщений недоступна. Повторяем запуск.')
          logged = true
        }
        try { await delay(1000, undefined, { signal: shutdown.signal }) }
        catch { return }
      }
    }
  }

  function beginShutdown() {
    if (shutdown.signal.aborted) return
    shutdown.abort()
    clearInterval(cleanup)
    api.close()
    chat.stop()
  }

  async function close() {
    beginShutdown()
    await startup
    try { await chat.close() }
    finally { await pool.end() }
  }

  return {
    api,
    start: () => startup ??= startQueue(),
    beginShutdown,
    close: () => closing ??= close(),
  }
}

let runtime: ReturnType<typeof createRuntime> | undefined
export function getRuntime() {
  return runtime ??= createRuntime()
}
