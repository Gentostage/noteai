import { randomUUID } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { request } from 'node:http'
import { expect, it, vi } from 'vitest'
import { applyPlan } from '../server/engine'
import * as copies from '../server/restore/backups'
import { capture, context, restoreSettings } from './restore-fixture'
import { type AdminHttp, cookie as sessionCookie, withAdminHttp } from './users-http'

const browser = { 'Content-Type': 'application/json', 'X-NoteAI': '1' }
const windowId = randomUUID()
const wait = () => Promise.withResolvers<undefined>()

function requests(admin: AdminHttp) {
  const base = admin.origin + '/api'
  const { cookie } = admin
  function get(path: string) { return fetch(base + path, { headers: { cookie } }) }
  function post(path: string, value: unknown, generation = 'initial', auth = cookie) {
    const headers = { ...browser, 'X-NoteAI-Window': windowId, 'X-NoteAI-Account': admin.accountId,
      'X-NoteAI-Generation': generation, cookie: auth }
    return fetch(base + path, { method: 'POST', headers, body: JSON.stringify(value) })
  }
  function preview(bytes: Buffer) {
    const headers = { ...browser, 'Content-Type': 'application/zip', cookie }
    return fetch(base + '/restore/preview', { method: 'POST', headers, body: new Uint8Array(bytes) })
  }
  return { base, get, post, preview }
}

it('требует вход, привязывает проверенный ZIP к сессии, удаляет его по отмене и при обрыве', () =>
  withAdminHttp(async admin => {
    const { pool, filesDir, cookie } = admin
    const { base, preview, post } = requests(admin)
    for (const action of ['', '/preview', '/cancel', '/apply', '/undo']) {
      const response = await fetch(base + '/restore' + action, { method: action ? 'POST' : 'GET', headers: browser })
      expect(response.status).toBe(401)
    }
    const { bytes } = await capture(pool)
    const foreign = sessionCookie(await admin.login())
    const valid = await preview(bytes)
    expect(valid.status).toBe(200)
    const { id } = await valid.json()
    expect((await post('/restore/apply', { id }, 'initial', foreign)).status).toBe(410)
    expect((await post('/restore/apply', { id, archive: 'другое' })).status).toBe(400)
    expect((await post('/restore/cancel', { id })).status).toBe(200)
    expect((await post('/restore/apply', { id })).status).toBe(410)
    expect(await readdir(filesDir)).toEqual([])
    const partial = request(base + '/restore/preview', {
      method: 'POST', headers: { cookie, 'Content-Type': 'application/zip', 'X-NoteAI': '1' },
    })
    partial.on('error', () => {})
    partial.write(bytes.subarray(0, 60))
    await vi.waitFor(async () => expect((await readdir(filesDir)).length).toBe(1))
    partial.destroy()
    await vi.waitFor(async () => expect(await readdir(filesDir)).toEqual([]))
  }, restoreSettings))

it('не прерывает чат и отвергает параллельную замену, отправку и правку. Смена данных видна окнам и после переподключения', async () => {
  const started = wait()
  const proceed = wait()
  const release = wait()
  await withAdminHttp(async admin => {
    const { pool, chat } = admin
    const { get, post, preview } = requests(admin)
    try {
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
      proceed.resolve(undefined)
      vi.restoreAllMocks()
    }
  }, {
    ...restoreSettings,
    provider: () => ({ start: () => ({ async step() {
      started.resolve(undefined)
      await proceed.promise
      return { calls: [], reply: { kind: 'answer', text: 'Продолжаю.' } }
    } }) }),
  })
})
