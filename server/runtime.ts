import { setTimeout as delay } from 'node:timers/promises'
import { defineEventHandler, setResponseStatus, type H3Event } from 'h3'
import { registryConfig } from './accounts/model'
import { openRegistry } from './accounts/registry'
import { assertLocalAccessHost } from './auth/local-access'
import { usersApi } from './http/accounts'
import { route } from './http/api'
import { logFailure } from './log'

function createRuntime() {
  assertLocalAccessHost()
  const config = registryConfig()
  const currency = process.env.NOTEAI_CURRENCY?.trim().toUpperCase() || 'RUB'
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error('В NOTEAI_CURRENCY нужен трёхбуквенный код валюты.')
  const effort = process.env.OPENAI_REASONING_EFFORT
  const shutdown = new AbortController()
  let startup: Promise<void> | undefined
  let closing: Promise<void> | undefined
  let owner: ReturnType<typeof usersApi> | undefined
  let dispose: (() => Promise<void>) | undefined

  async function connect() {
    const registry = await openRegistry(config)
    try {
      // На реестр один процесс. Без этой блокировки два экземпляра могли бы
      // параллельно допустить запросы к общему ключу и принимать загрузки.
      const connection = await registry.pool.connect()
      let lost = false
      connection.on('error', () => {
        lost = true
        if (!shutdown.signal.aborted && owner === server) {
          server.beginShutdown()
          owner = undefined
          const previous = dispose
          dispose = undefined
          startup = (async () => {
            await previous?.().catch(() => {})
            await start()
          })()
        }
      })
      const server = usersApi(registry, {
        currency, trustedProxy: process.env.NOTEAI_TRUSTED_PROXY, secret: process.env.NOTEAI_SECRET,
        apiKey: process.env.OPENAI_API_KEY, proxyUrl: process.env.AI_PROXY_URL,
        model: process.env.OPENAI_MODEL, transcriptionModel: process.env.OPENAI_TRANSCRIBE_MODEL,
        effort: effort === 'low' || effort === 'none' ? effort : undefined,
      })
      try {
        const { rows } = await connection.query("select pg_try_advisory_lock(hashtext('noteai.runtime')) as owned")
        if (!rows[0].owned) throw new Error()
        await server.start()
        if (lost || shutdown.signal.aborted) throw new Error()
        owner = server
        dispose = async () => {
          try { await server.close() }
          finally {
            connection.release(true)
            await registry.close()
          }
        }
      }
      catch (error) {
        try { await server.close() }
        finally { connection.release(true) }
        throw error
      }
    }
    catch (error) {
      await registry.close()
      throw error
    }
  }

  async function start() {
    let logged = false
    while (!shutdown.signal.aborted) {
      try {
        await connect()
        return
      }
      catch (error) {
        if (shutdown.signal.aborted) return
        if (!logged) {
          logFailure('запуск', error)
          console.error('NoteAI: проверьте реестр, права PostgreSQL, миграции и блокировку сервера. Повторяем запуск.')
          logged = true
        }
        try { await delay(1000, undefined, { signal: shutdown.signal }) }
        catch { return }
      }
    }
  }

  function beginShutdown() {
    shutdown.abort()
    owner?.beginShutdown()
  }

  async function close() {
    beginShutdown()
    await startup
    await dispose?.()
  }

  function unavailable(event: H3Event) {
    setResponseStatus(event, 503)
    return route(event) === 'GET /api/health'
      ? { ok: false }
      : { error: { code: 'BUSY', message: 'Сервер запускается. Повторите через несколько секунд.' } }
  }

  return {
    api: {
      guard: defineEventHandler(event => owner && !shutdown.signal.aborted ? owner.guard(event) : unavailable(event)),
      handler: defineEventHandler(event => owner && !shutdown.signal.aborted ? owner.handler(event) : unavailable(event)),
    },
    start: () => startup ??= start(),
    beginShutdown,
    close: () => closing ??= close(),
  }
}

let runtime: ReturnType<typeof createRuntime> | undefined
export function getRuntime() {
  return runtime ??= createRuntime()
}
