import type { Pool } from 'pg'
import { withTemporaryDatabase } from '../tests/temp-db'
import { expect, startServer, test } from './server'

function connectionString(pool: Pool) {
  const url = pool.options.connectionString
  if (!url) throw new Error('Временная БД создана без строки подключения')
  return url
}

test('локальный доступ открывает рабочее пространство, API и события без пароля', async ({ context, page, request }) => {
  await withTemporaryDatabase(async (pool) => {
    const server = await startServer(connectionString(pool), { localAccess: true })
    try {
      expect(server.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
      await context.route('**/*', route => new URL(route.request().url()).origin === server.origin
        ? route.continue()
        : route.abort())

      const session = await request.get(server.origin + '/api/auth/session')
      expect(session.status()).toBe(200)
      expect(await session.json()).toMatchObject({ currency: 'RUB', timeZone: 'Europe/Moscow' })
      const catalog = await request.get(server.origin + '/api/catalog')
      expect(catalog.status()).toBe(200)
      expect(await catalog.json()).toMatchObject({ sections: [], collections: [] })

      const [events] = await Promise.all([
        page.waitForResponse(response => response.url() === server.origin + '/api/events'),
        page.goto(server.origin),
      ])
      expect(events.status()).toBe(200)
      expect(events.headers()['content-type']).toContain('text/event-stream')
      await page.getByRole('textbox', { name: 'Сообщение', exact: true }).click()
      await expect(page.getByTestId('connection-status')).toHaveText('На связи')
      await expect(page.getByRole('textbox', { name: 'Сообщение', exact: true })).toBeVisible()
      await expect(page.getByLabel('Пароль', { exact: true })).toHaveCount(0)
      await expect(page.getByRole('button', { name: 'Войти', exact: true })).toHaveCount(0)
      expect((await context.cookies()).find(cookie => cookie.name === 'noteai_session')).toBeUndefined()

      await page.getByRole('button', { name: 'Закрыть', exact: true }).click()
      await expect(page.getByTestId('chat-messages')).toBeHidden()
      await page.getByRole('button', { name: 'Настройки', exact: true }).click()
      await expect(page.getByRole('menuitem', { name: 'Журнал', exact: true })).toBeVisible()
      await expect(page.getByRole('menuitem', { name: 'Выйти', exact: true })).toHaveCount(0)
    }
    finally { await server.stop() }
  })
})

test('Nitro отклоняет локальный доступ при привязке к 0.0.0.0', async () => {
  await withTemporaryDatabase(async (pool) => {
    const startup = startServer(connectionString(pool), { localAccess: true, host: '0.0.0.0', waitForHealth: false })
      .then(server => server.stop())
    await expect(startup).rejects.toThrow(/код выхода [1-9]\d*[\s\S]*NOTEAI_LOCAL_ACCESS/)
  })
})
