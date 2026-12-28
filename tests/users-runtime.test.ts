import { randomUUID } from 'node:crypto'
import { createApp, toWebHandler } from 'h3'
import { afterEach, expect, test, vi } from 'vitest'
import { getRuntime } from '../server/runtime'
import { withAccounts } from './users-fixture'
import { testSession } from './users-http'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

test('с занятым реестром нет ложной готовности, после освобождения сервер сам принимает запросы', async () => {
  await withAccounts(async registry => {
    const { databaseUrl, filesDir, adminName } = registry.config
    vi.stubEnv('DATABASE_URL', databaseUrl)
    vi.stubEnv('NOTEAI_ACCOUNTS_URL', databaseUrl + '_accounts')
    vi.stubEnv('NOTEAI_ADMIN_NAME', adminName)
    vi.stubEnv('NOTEAI_FILES_DIR', filesDir)
    vi.stubEnv('NOTEAI_LOCAL_ACCESS', '')
    vi.stubEnv('NOTEAI_TRUSTED_PROXY', '')
    vi.stubEnv('OPENAI_API_KEY', '')
    const admin = await registry.setAdminPassword(randomUUID())
    const token = await testSession(registry, admin)
    const runtime = getRuntime()
    const serve = toWebHandler(createApp().use(runtime.api.guard).use(runtime.api.handler))
    const request = (path: string, data?: object) => serve(new Request('http://localhost/api/' + path, {
      method: data ? 'POST' : 'GET', body: JSON.stringify(data),
      headers: { Authorization: 'Bearer ' + token, 'X-NoteAI': '1', 'Content-Type': 'application/json' },
    }))
    const lock = await registry.pool.connect()
    try {
      await lock.query("select pg_advisory_lock(hashtext('noteai.runtime'))")
      const log = vi.spyOn(console, 'error').mockImplementation(() => {})
      void runtime.start()
      // Дожидаемся именно отказа при первой попытке, иначе тест проверит только старт.
      await expect.poll(() => log.mock.calls.length, { timeout: 5000 }).toBeGreaterThan(0)
      const health = await request('health')
      expect(health.status).toBe(503)
      expect(await health.json()).toEqual({ ok: false })
      const blocked = await request('messages', { clientId: randomUUID(), text: 'Вопрос' })
      expect(blocked.status).toBe(503)
      expect(await blocked.json()).toMatchObject({ error: { code: 'BUSY' } })

      await lock.query("select pg_advisory_unlock(hashtext('noteai.runtime'))")
      await expect.poll(async () => (await request('health')).status, { timeout: 8000 }).toBe(200)
      expect(await (await request('health')).json()).toEqual({ ok: true })
      const chats = await request('chats')
      expect(chats.status).toBe(200)
      expect(await chats.json()).toMatchObject({ items: [] })
    }
    finally {
      lock.release(true)
      await runtime.close()
    }
  })
}, 30_000)
