import type { H3Event } from 'h3'
import type { Pool } from 'pg'
import type { DataChange } from '../../shared/live'
import { createChat } from '../assistant/chat'
import { openAIProvider } from '../assistant/openai'
import type { ModelProvider } from '../assistant/provider'
import { openAITranscriber, type Transcriber } from '../assistant/transcription'
import { maintenanceActive } from '../db/maintenance'
import { clearExpiredEntries } from '../engine/entry-life'
import { indexLegacyLinks } from '../engine/entry-links'
import { readReminders } from '../engine/reminders'
import { createApi } from '../http/api'
import { HttpError } from '../http/errors'
import { logFailure } from '../log'
import { purgeAgentCalls } from '../mcp/calls'
import { createPushScheduler } from '../push/scheduler'
import type { PushFetch } from '../push/transport'
import { availableBackups } from '../restore/backups'
import { openPool } from './databases'
import { accountFiles, type Account } from './model'
import { bindStorage, storageUsage } from './quota'
import type { Registry } from './registry'
import { requestAccess } from './spend'

export type ServerOptions = {
  currency: string
  trustedProxy?: string
  secret?: string
  apiKey?: string
  proxyUrl?: string
  model?: string
  transcriptionModel?: string
  effort?: 'low' | 'none'
  provider?: (id: string) => ModelProvider
  transcriber?: (id: string) => Transcriber
  pushFetch?: PushFetch
}

// Один выделенный слот PostgreSQL на владельца очереди и ещё четыре на
// обычные запросы. У журнала MCP одно своё соединение по мере надобности.
// Отдельно до шести подключений реестра и одно для обхода баз.
const maxInstances = 12
const poolSize = 5
const idleMs = 5 * 60_000
const busy = () => new HttpError(503, 'BUSY', 'Сервер сейчас занят. Повторите через несколько секунд.')

function requestSlots(available: number) {
  const queue: (() => void)[] = []
  return async <T>(run: () => Promise<T>, signal: AbortSignal) => {
    if (signal.aborted) return
    if (available) available--
    else {
      // При отзыве доступа не ждём, пока закончатся ходы других пользователей.
      const acquired = await new Promise<boolean>((resolve) => {
        function cancel() {
          queue.splice(queue.indexOf(next), 1)
          resolve(false)
        }
        function next() {
          signal.removeEventListener('abort', cancel)
          resolve(true)
        }
        queue.push(next)
        signal.addEventListener('abort', cancel, { once: true })
      })
      if (!acquired) return
    }
    try { return await run() }
    finally {
      const next = queue.shift()
      if (next) next()
      else available++
    }
  }
}

function boundPool(registry: Registry, user: Account, max: number) {
  const pool = openPool(registry.connection(user), max)
  bindStorage(pool, accountFiles(registry.config, user), registry.pool, user.id)
  return pool
}

export type AgentAccount = {
  pool: Pool
  logPool: Pool
  timeZone: string
  onCommit: (change: DataChange) => void
  runTool: ReturnType<typeof requestSlots>
}

function openInstance(registry: Registry, user: Account, options: ServerOptions, runTurnSlot: ReturnType<typeof requestSlots>,
  push: ReturnType<typeof createPushScheduler>) {
  const { id, time_zone: timeZone } = user
  const access = requestAccess(registry.pool, id, options)
  const common = { requestAccess: access, proxyUrl: options.proxyUrl }
  const provider = options.provider?.(id) ?? openAIProvider({
    ...common, model: options.model, effort: options.effort,
    onHttpError: status => console.warn('NoteAI', { place: 'ответ модели', status }),
  })
  const transcriber = options.transcriber?.(id) ?? openAITranscriber({ ...common, model: options.transcriptionModel })
  const pool = boundPool(registry, user, poolSize)
  const chat = createChat({ pool, provider, timeZone, currency: options.currency, runTurnSlot, hasPush: () => push.hasDevice(id) })
  chat.subscribe(event => {
    if (event.type === 'data_changed' && event.change.targets.some(t => t === 'planner' || t === 'reminders')) push.changed(id)
  })
  const api = createApi(pool, chat, timeZone, options.currency, transcriber, event => event.context.revalidateSession())
  const requests = new Map<H3Event, Promise<unknown>>()
  // Два вызова на всю базу, даже если у неё несколько ключей. Два обычных
  // соединения остаются доступны чату и окнам пользователя.
  const agents = new Set<Promise<unknown>>()
  const runTool = requestSlots(2)
  // Отказ нужно записать и когда оба места заняты, не забирая соединение у чата.
  const logPool = openPool(registry.connection(user), 1)
  let started = false
  const ready = indexLegacyLinks(pool).then(() => chat.start()).then(() => { started = true })
  let closing: Promise<void> | undefined
  let lastUse = Date.now()

  function serve(event: H3Event) {
    if (closing || !chat.isReady()) throw busy()
    const result = Promise.resolve(api.handler(event)).finally(() => {
      requests.delete(event)
      lastUse = Date.now()
    })
    requests.set(event, result)
    return result
  }

  function serveAgent<T>(run: (account: AgentAccount) => Promise<T>) {
    if (closing || !chat.isReady()) throw busy()
    const result = run({ pool, logPool, timeZone, runTool, onCommit: change => chat.notifyChange(change) }).finally(() => {
      agents.delete(result)
      lastUse = Date.now()
    })
    agents.add(result)
    return result
  }

  function disconnect(token?: string | null, except = false) {
    api.disconnect(token, except)
    for (const event of requests.keys()) {
      if (token !== undefined && (token === event.context.noteaiSession.tokenHash) === except) continue
      // Обрываем в том числе долгую загрузку или выгрузку отозванной сессии.
      if (!event.node.res.writableEnded) event.node.res.destroy()
    }
  }

  function close(revoke: boolean) {
    if (closing) return closing
    chat.pause()
    api.close()
    if (revoke) {
      disconnect()
      chat.stop()
    }
    closing = (async () => {
      await ready.catch(() => {})
      try {
        await Promise.allSettled([...requests.values(), ...agents])
        if (!revoke) await chat.idle().catch(() => {})
        await chat.close()
      }
      finally { await Promise.all([pool.end(), logPool.end()]) }
    })()
    return closing
  }

  return {
    id, pool, timeZone, ready, chat, api, serve, serveAgent, disconnect, close,
    lost: () => started && !closing && !chat.isReady(),
    closing: () => closing, lastUse: () => lastUse,
    idle: () => !requests.size && !agents.size && !chat.busy() && !api.busy(),
  }
}
type Instance = ReturnType<typeof openInstance>

export function userInstances(registry: Registry, options: ServerOptions) {
  const slots = requestSlots(3)
  const servers = new Map<string, Instance>()
  const retry = new Set<string>()
  let ending = false
  let maintenance = Promise.resolve()
  // Короткое чтение через имеющийся слот обхода. Для спящего аккаунта не открываем очередь чата.
  const push = createPushScheduler(registry.pool, options,
    (user, since) => inspect(user, pool => readReminders({ pool, timeZone: user.time_zone, since })),
    (id) => {
      const current = servers.get(id)
      return !!current && maintenanceActive(current.pool)
    })

  async function retire(server: Instance, revoke: boolean) {
    try { await server.close(revoke) }
    finally {
      if (servers.get(server.id) === server) servers.delete(server.id)
    }
  }

  async function acquire(user: Account): Promise<Instance> {
    if (ending) throw busy()
    let server = servers.get(user.id)
    if (server?.closing()) {
      await server.closing()
      throw busy()
    }
    if (!server) {
      if (servers.size >= maxInstances) {
        const idle = [...servers.values()].filter(s => s.idle() && s.chat.isReady())
          .sort((a, b) => a.lastUse() - b.lastUse())[0]
        if (!idle) throw busy()
        await retire(idle, false)
        return acquire(user)
      }
      server = openInstance(registry, user, options, slots, push)
      servers.set(user.id, server)
    }
    try { await server.ready }
    catch (error) {
      if (!ending) logFailure('открытие базы аккаунта', error)
      if (!ending && !server.closing()) retry.add(user.id)
      await retire(server, false)
      throw busy()
    }
    if (ending || server.closing()) throw busy()
    if (!server.chat.isReady()) {
      retry.add(user.id)
      await retire(server, false)
      throw busy()
    }
    retry.delete(user.id)
    return server
  }

  // Закрытый экземпляр не нужен для чтения размера и проверки очереди.
  // Все такие проверки разделяют один слот независимо от числа пользователей.
  function inspect<T>(user: Account, fn: (pool: Pool) => Promise<T>) {
    const run = maintenance.then(async () => {
      if (ending) throw busy()
      const pool = boundPool(registry, user, 1)
      try { return await fn(pool) }
      finally { await pool.end() }
    })
    maintenance = run.then(() => {}, () => {})
    return run
  }

  async function checkUser(user: Account, initial: boolean) {
    if (ending) return
    const pending = await inspect(user, async (pool) => {
      if (initial) {
        const { rowCount } = await pool.query("select 1 from app.messages where status='processing' limit 1")
        if (rowCount) return true
      }
      await availableBackups(pool)
      await purgeAgentCalls(pool)
      if (await clearExpiredEntries({ pool, timeZone: user.time_zone })) {
        servers.get(user.id)?.chat.notifyChange({ targets: ['planner'] })
      }
      return false
    })
    if (pending) await acquire(user)
  }

  async function sweep(initial: boolean) {
    const { rows } = await registry.pool.query<Account>(
      "select * from accounts where status='ready' and enabled and (admin or password_hash is not null)")
    for (const user of rows) {
      if (ending) return
      try { await checkUser(user, initial) }
      catch (error) {
        if (initial) retry.add(user.id)
        if (!ending) logFailure('проверка базы аккаунта', error)
      }
    }
    await registry.pool.query(`delete from sessions where expires_at <= now();
      delete from push_subscriptions where expires_at <= now();
      delete from push_deliveries where due_at < now() - interval '1 day';
      delete from login_attempts where window_start <= now() - interval '15 minutes'`)
  }

  let refreshing = false
  async function refresh() {
    if (refreshing || ending) return
    refreshing = true
    try {
      for (const server of servers.values()) {
        if (ending) return
        if (server.lost()) {
          retry.add(server.id)
          await retire(server, false).catch(warn)
        }
        else if (!server.closing() && server.idle() && Date.now() - server.lastUse() > idleMs) await retire(server, false)
      }
      for (const id of [...retry]) {
        if (ending) return
        const { rows: [user] } = await registry.pool.query<Account>(
          "select * from accounts where id=$1 and enabled and status='ready' and (admin or password_hash is not null)", [id])
        if (user) await acquire(user).catch(() => {})
        else retry.delete(id)
      }
    }
    finally { refreshing = false }
  }

  const warn = () => { if (!ending) console.error('NoteAI: не удалось проверить активные базы.') }
  const reap = setInterval(() => { void refresh().catch(warn) }, 1000)
  const clean = setInterval(() => { void sweep(false).catch(warn) }, 3600_000)
  reap.unref()
  clean.unref()
  function beginShutdown() {
    ending = true
    void push.stop()
    clearInterval(reap)
    clearInterval(clean)
    for (const server of servers.values()) void retire(server, false).catch(warn)
  }
  return {
    push,
    async start() {
      await push.start()
      await sweep(true)
    },
    ready: () => !ending && !retry.size,
    get: (id: string) => servers.get(id),
    async serve(user: Account, event: H3Event) {
      const server = await acquire(user)
      await event.context.revalidateSession()
      return server.serve(event)
    },
    async serveAgent<T>(user: Account, run: (account: AgentAccount) => Promise<T>) {
      const server = await acquire(user)
      return server.serveAgent(run)
    },
    usage(user: Account) {
      const current = servers.get(user.id)
      return current?.chat.isReady() ? storageUsage(current.pool) : inspect(user, storageUsage)
    },
    async stop(id: string, revoke = true) {
      push.changed(id)
      retry.delete(id)
      const server = servers.get(id)
      if (server) await retire(server, revoke)
    },
    beginShutdown,
    async close() {
      beginShutdown()
      await push.stop()
      await Promise.allSettled([...servers.values()].map(server => server.close(false)))
      await maintenance
    },
  }
}
export type UserInstances = ReturnType<typeof userInstances>
