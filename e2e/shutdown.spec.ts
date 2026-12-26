import { randomUUID } from 'node:crypto'
import { Agent, fetch } from 'undici'
import { expect, test } from '@playwright/test'
import { and, eq } from 'drizzle-orm'
import type { Pool } from 'pg'
import { acceptancePhrases } from '../scripts/scenarios'
import { setPassword } from '../server/auth'
import { db } from '../server/db'
import { changeGroups, messages, modelRequests } from '../server/db/schema'
import { describeCatalog, runQuery } from '../server/engine'
import { reconnectPhrase } from '../tests/fixtures/sport'
import { withTemporaryDatabase } from '../tests/temp-db'
import { parallelPhrase, parallelReply } from './chat-scenario'
import { startServer } from './server'

const json = { 'content-type': 'application/json' }

async function prepare(pool: Pool) {
  const password = randomUUID()
  await setPassword(pool, password)
  const databaseUrl = pool.options.connectionString
  if (!databaseUrl) throw new Error('Временная БД создана без строки подключения')
  return {
    databaseUrl,
    async login(origin: string) {
      const response = await fetch(origin + '/api/auth/login', {
        method: 'POST', headers: { ...json, 'x-noteai': '1' },
        body: JSON.stringify({ password, mode: 'bearer' }),
      })
      expect(response.status).toBe(200)
      const { token } = await response.json() as { token: string }
      return { authorization: `Bearer ${token}` }
    },
  }
}

function send(
  origin: string,
  headers: Record<string, string>,
  text: string,
  { clientId = randomUUID(), sectionId = null }: { clientId?: string, sectionId?: string | null } = {},
) {
  return fetch(origin + '/api/messages', {
    method: 'POST', headers: { ...headers, ...json }, body: JSON.stringify({ clientId, text, sectionId }),
  })
}

async function reply(pool: Pool, messageId: string) {
  const [message] = await db(pool).select().from(messages).where(eq(messages.replyTo, messageId))
  return message
}

test('SIGTERM закрывает открытый SSE и keep-alive, при новом запуске восстанавливается незаконченный ход', async () => {
  await withTemporaryDatabase(async (pool) => {
    const { databaseUrl, login } = await prepare(pool)
    const old = await startServer(databaseUrl)
    const keepAlive = new Agent({ connections: 1 })
    const stream = new AbortController()
    try {
      const auth = await login(old.origin)
      const firstHealth = await fetch(old.origin + '/api/health', { dispatcher: keepAlive })
      expect(firstHealth.headers.get('connection')).toBe('keep-alive')
      expect(await firstHealth.json()).toEqual({ ok: true })

      const events = await fetch(old.origin + '/api/events', {
        headers: auth, signal: AbortSignal.any([stream.signal, AbortSignal.timeout(15_000)]),
      })
      expect(events.headers.get('content-type')).toContain('text/event-stream')
      const reader = events.body!.getReader()
      expect(new TextDecoder().decode((await reader.read()).value)).toContain('event: ready')

      async function complete(phrase: string, sectionId?: string) {
        const accepted = await send(old.origin, auth, phrase, { sectionId })
        expect(accepted.status).toBe(202)
        const { id } = await accepted.json() as { id: string }
        await expect.poll(async () => (await reply(pool, id))?.status).toBe('done')
      }

      await complete(acceptancePhrases[0])
      const { sections } = await describeCatalog({ pool })
      const sport = sections.find(section => section.name === 'Спорт')
      if (!sport) throw new Error('В каталоге нет раздела спорта')
      await complete(acceptancePhrases[1], sport.id)

      const interruptedInput = { clientId: randomUUID(), sectionId: sport.id }
      const accepted = await send(old.origin, auth, reconnectPhrase, interruptedInput)
      expect(accepted.status).toBe(202)
      const { id } = await accepted.json() as { id: string }
      await old.draft
      expect((await reply(pool, id))?.status).toBe('processing')
      const groups = await db(pool).select({ id: changeGroups.id }).from(changeGroups).where(eq(changeGroups.messageId, id))
      expect(groups).toHaveLength(1)
      const modelCalls = () => db(pool).select({ id: modelRequests.id }).from(modelRequests)
        .where(eq(modelRequests.messageId, id)).orderBy(modelRequests.id)
      const requests = await modelCalls()
      expect(requests.length).toBeGreaterThan(0)

      const waiting = await send(old.origin, auth, parallelPhrase)
      expect(waiting.status).toBe(202)
      const queued = await waiting.json() as { id: string, startedAt: string | null }
      expect(queued.startedAt).toBeNull()

      const exit = await old.stop()
      expect(exit).toMatchObject({ code: 0, signal: null })
      expect(exit.elapsedMs).toBeLessThan(3000)
      while (!(await reader.read()).done) { /* Дочитываем буфер до завершения SSE. */ }

      const inspector = await pool.connect()
      try {
        const { rows } = await inspector.query("select pg_try_advisory_lock(hashtext('noteai.chat')) as acquired")
        expect(rows[0].acquired).toBe(true)
      }
      finally { inspector.release(true) }

      const restarted = await startServer(databaseUrl)
      try {
        expect(await reply(pool, id)).toMatchObject({
          status: 'error', text: expect.stringMatching(/перезапущен.*\nУже применено:/),
        })
        await expect.poll(() => reply(pool, queued.id)).toMatchObject({ status: 'done', text: parallelReply })
        const repeated = await send(restarted.origin, auth, reconnectPhrase, interruptedInput)
        expect(repeated.status).toBe(200)
        expect(await repeated.json()).toMatchObject({ id, status: 'error' })
        expect(await db(pool).select({ id: changeGroups.id }).from(changeGroups).where(eq(changeGroups.messageId, id))).toEqual(groups)
        expect(await modelCalls()).toEqual(requests)

        const catalog = await describeCatalog({ pool })
        const workouts = catalog.collections.find(collection => collection.name === 'Тренировки')
        const workoutDate = catalog.fields.find(field => field.collectionId === workouts?.id && field.name === 'Дата')
        const repetitions = catalog.fields.find(field => field.collectionId === workouts?.id && field.name === 'Повторы')
        if (!workouts || !workoutDate || !repetitions) throw new Error('В каталоге нет полей тренировок')
        const { rows } = await runQuery({
          collectionId: workouts.id,
          filters: [{ field: { fieldId: workoutDate.id }, op: 'eq', value: '2026-03-04' }],
          select: [{ key: 'repetitions', field: { fieldId: repetitions.id } }],
        }, { pool })
        expect(rows).toMatchObject([{ repetitions: 21 }])
      }
      finally { await restarted.stop() }
    }
    finally {
      stream.abort()
      await keepAlive.destroy()
      await old.stop()
    }
  })
})

test('здоровье и отправка возвращают 503 при занятой очереди, сервер восстанавливается без перезапуска', async () => {
  await withTemporaryDatabase(async (pool) => {
    const { databaseUrl, login } = await prepare(pool)
    const owner = await pool.connect()
    try {
      await owner.query("select pg_advisory_lock(hashtext('noteai.chat'))")
      const contender = await startServer(databaseUrl, { waitForHealth: false })
      try {
        const healthUrl = contender.origin + '/api/health'
        const health = await fetch(healthUrl)
        expect(await health.json()).toEqual({ ok: false })
        expect(health.status).toBe(503)
        const auth = await login(contender.origin)
        const clientId = randomUUID()
        const rejected = await send(contender.origin, auth, parallelPhrase, { clientId })
        expect(rejected.status).toBe(503)
        await rejected.json()
        const turns = () => db(pool).select().from(messages)
          .where(and(eq(messages.role, 'user'), eq(messages.clientId, clientId)))
        expect(await turns()).toHaveLength(0)

        const standby = await startServer(databaseUrl, { waitForHealth: false })
        try {
          const blocked = await fetch(standby.origin + '/api/health')
          expect(blocked.status).toBe(503)
          await blocked.json()
          const exit = await standby.stop()
          expect(exit).toMatchObject({ code: 0, signal: null })
          expect(exit.elapsedMs).toBeLessThan(3000)
        }
        finally { await standby.stop() }

        await owner.query("select pg_advisory_unlock(hashtext('noteai.chat'))")
        await expect.poll(async () => {
          const response = await fetch(healthUrl)
          return { status: response.status, body: await response.json() }
        }).toEqual({ status: 200, body: { ok: true } })

        const accepted = await send(contender.origin, auth, parallelPhrase, { clientId })
        expect(accepted.status).toBe(202)
        const { id } = await accepted.json() as { id: string }
        await expect.poll(() => reply(pool, id)).toMatchObject({ status: 'done', text: parallelReply })
        expect(await turns()).toHaveLength(1)
        expect(await db(pool).select().from(modelRequests).where(eq(modelRequests.messageId, id))).toHaveLength(1)
      }
      finally { await contender.stop() }
    }
    finally { owner.release(true) }
  })
})
