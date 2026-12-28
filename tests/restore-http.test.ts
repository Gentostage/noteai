import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readdir } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { createApp, toNodeListener } from 'h3'
import type { Pool } from 'pg'
import { expect, it, vi } from 'vitest'
import { createChat } from '../server/assistant/chat'
import { setPassword } from '../server/auth'
import { applyPlan } from '../server/engine'
import { createApi } from '../server/http/api'
import * as copies from '../server/restore/backups'
import { capture, context, privateStore, settings } from './restore-fixture'
import { withTemporaryDatabase } from './temp-db'

const root = privateStore()
const browser = { 'Content-Type': 'application/json', 'X-NoteAI': '1' }
const windowId = randomUUID()
const wait = () => Promise.withResolvers<undefined>()

async function appForTest(pool: Pool) {
  vi.stubEnv('NOTEAI_LOCAL_ACCESS', '0')
  const password = randomUUID()
  const started = wait()
  const proceed = wait()
  const chat = createChat({ ...settings(pool), provider: { start: () => ({ async step() {
    started.resolve(undefined)
    await proceed.promise
    return { calls: [], reply: { kind: 'answer', text: 'Продолжаю.' } }
  } }) } })
  await setPassword(pool, password)
  await chat.start()
  const api = createApi(pool, chat, settings(pool).timeZone, settings(pool).currency)
  const server = createServer(toNodeListener(createApp().use(api.guard).use(api.handler)))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('Нет тестового порта.')
  const base = `http://127.0.0.1:${addr.port}/api`
  async function login() {
    const response = await fetch(base + '/auth/login', { method: 'POST', headers: browser, body: JSON.stringify({ password }) })
    await response.json()
    return response.headers.get('set-cookie')!.split(';')[0]!
  }
  const cookie = await login()
  function get(path: string) { return fetch(base + path, { headers: { cookie } }) }
  function post(path: string, value: unknown, generation = 'initial', auth = cookie) {
    const headers = { ...browser, 'X-NoteAI-Window': windowId, 'X-NoteAI-Generation': generation, cookie: auth }
    return fetch(base + path, { method: 'POST', headers, body: JSON.stringify(value) })
  }
  function preview(bytes: Buffer) {
    const headers = { ...browser, 'Content-Type': 'application/zip', cookie }
    return fetch(base + '/restore/preview', { method: 'POST', headers, body: new Uint8Array(bytes) })
  }
  async function close() {
    proceed.resolve(undefined)
    api.close()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await chat.close()
  }
  return { base, cookie, login, get, post, preview, close, chat, started, proceed }
}

it('требует вход, привязывает проверенный ZIP к сессии, удаляет его по отмене и при обрыве', () =>
  withTemporaryDatabase(async (pool) => {
    const api = await appForTest(pool)
    try {
      const { base, preview, post, cookie } = api
      for (const action of ['', '/preview', '/cancel', '/apply', '/undo']) {
        const response = await fetch(base + '/restore' + action, { method: action ? 'POST' : 'GET' })
        expect(response.status).toBe(401)
      }
      const { bytes } = await capture(pool)
      const foreign = await api.login()
      const valid = await preview(bytes)
      expect(valid.status).toBe(200)
      const { id } = await valid.json()
      expect((await post('/restore/apply', { id }, 'initial', foreign)).status).toBe(410)
      expect((await post('/restore/apply', { id, archive: 'другое' })).status).toBe(400)
      expect((await post('/restore/cancel', { id })).status).toBe(200)
      expect((await post('/restore/apply', { id })).status).toBe(410)
      expect(await readdir(root())).toEqual([])
      const partial = request(base + '/restore/preview', {
        method: 'POST', headers: { cookie, 'Content-Type': 'application/zip', 'X-NoteAI': '1' },
      })
      partial.on('error', () => {})
      partial.write(bytes.subarray(0, 60))
      await vi.waitFor(async () => expect((await readdir(root())).length).toBe(1))
      partial.destroy()
      await vi.waitFor(async () => expect(await readdir(root())).toEqual([]))
    }
    finally { await api.close() }
  }))

it('не прерывает чат и отвергает параллельную замену, отправку и правку. Смена данных видна окнам и после переподключения', () =>
  withTemporaryDatabase(async (pool) => {
    const api = await appForTest(pool)
    const release = wait()
    try {
      const { get, post, preview, chat, started, proceed } = api
      const { bytes } = await capture(pool)
      const plan = { commands: [{ op: 'createSection', name: 'Проект' }], clientId: randomUUID() }
      await applyPlan(plan.commands, context(pool))
      expect((await (await get('/home')).json()).catalog.sections).toHaveLength(1)
      const response = await preview(bytes)
      const selection = await response.json()
      expect(selection.counts).toEqual({ tables: 0, records: 0, links: 0, notes: 0, tasks: 0, files: 0, chats: 0 })
      const id = { id: selection.id }
      const first = await chat.send({ clientId: randomUUID(), text: 'Дождись ответа.' })
      await started.promise
      const busy = await post('/restore/apply', id)
      expect(await busy.json()).toMatchObject({ error: { code: 'BUSY', message: expect.stringContaining('чате') } })
      proceed.resolve(undefined)
      await chat.idle()
      expect((await chat.list({ chatId: first.chatId })).items.at(-1)).toMatchObject({ text: 'Продолжаю.', status: 'done' })
      const events = (await get('/events')).body!.pipeThrough(new TextDecoderStream()).getReader()
      expect((await events.read()).value).toContain('event: ready')
      const holding = wait()
      const backup = copies.writeBackup
      vi.spyOn(copies, 'writeBackup').mockImplementationOnce(async (...args) => {
        holding.resolve(undefined)
        await release.promise
        return backup(...args)
      })
      const replacing = post('/restore/apply', id)
      await holding.promise
      expect((await post('/restore/apply', id)).status).toBe(503)
      expect((await post('/messages', { clientId: randomUUID(), text: 'Проба' })).status).toBe(503)
      expect((await post('/plan', plan)).status).toBe(503)
      await expect(applyPlan(plan.commands, context(pool))).rejects.toMatchObject({ code: 'BUSY' })
      await expect(chat.send({ text: 'Ещё', clientId: randomUUID() })).rejects.toMatchObject({ code: 'BUSY' })
      release.resolve(undefined)
      const result = await (await replacing).json()
      expect(result.backup.id).toBe(result.generation)
      const event = (await events.read()).value
      expect(event).toContain('event: restored')
      expect(event).toContain(result.generation)
      expect(event).not.toContain('Проект')
      await events.cancel()
      const reopened = (await get('/events')).body!.pipeThrough(new TextDecoderStream()).getReader()
      expect((await reopened.read()).value).toContain(result.generation)
      await reopened.cancel()
      expect((await (await get('/home')).json()).catalog.sections).toHaveLength(0)
      expect((await (await get('/auth/session')).json()).generation).toBe(result.generation)
      expect(await (await get('/restore')).json()).toEqual({ backups: [result.backup] })
      expect(await (await post('/plan', plan)).json()).toMatchObject({ error: { code: 'RESTORED' } })
      expect((await post('/restore/apply', id, result.generation)).status).toBe(410)
      expect((await post('/restore/undo', { id: result.backup.id }, result.generation)).status).toBe(200)
      expect((await (await get('/home')).json()).catalog.sections).toHaveLength(1)
      expect((await chat.list({ chatId: first.chatId })).items.at(-1)?.text).toBe('Продолжаю.')
    }
    finally {
      release.resolve(undefined)
      await api.close()
    }
  }))
