import { randomUUID } from 'node:crypto'
import { expect, login, test } from './server'

// В headless shell разрешение Notification всегда denied. Полный Chromium
// принимает локальное событие DevTools без подключения к службе доставки.
test.use({ channel: 'chromium', serviceWorkers: 'allow' })

test('установленный Service Worker обновляется без кеша и показывает уведомление @desktop', async ({ app, page, context }) => {
  const script = await page.request.get(app.origin + '/push-sw.js')
  await expect(script).toBeOK()
  expect(script.headers()['content-type']).toContain('javascript')
  expect(script.headers()['cache-control']).toMatch(/\bno-(cache|store)\b/)
  const cdp = await context.newCDPSession(page)
  let registrationId = ''
  cdp.on('ServiceWorker.workerRegistrationUpdated', ({ registrations }) => {
    const current = registrations.find(info => info.scopeURL === app.origin + '/' && !info.isDeleted)
    if (current) registrationId = current.registrationId
  })
  await cdp.send('ServiceWorker.enable')
  await context.grantPermissions(['notifications'])
  await login(page.request, app)
  const html = await page.goto(app.origin)
  expect(html!.headers()['content-security-policy']).toMatch(/(?:^|; )worker-src 'self'(?:;|$)/)
  await expect(page.getByTestId('home-page')).toBeVisible()
  await expect.poll(() => page.evaluate(async () => {
    const current = await navigator.serviceWorker.getRegistration()
    return { file: current?.active?.scriptURL, state: current?.active?.state, cache: current?.updateViaCache }
  })).toEqual({ file: app.origin + '/push-sw.js', state: 'activated', cache: 'none' })
  await expect.poll(() => registrationId).not.toBe('')

  const task = { accountId: randomUUID(), entryId: randomUUID() }
  const message = { title: 'Пробный показ', body: 'Сегодня, 14:36', tag: 'test-show' }
  const push = (title: string) => cdp.send('ServiceWorker.deliverPushMessage', {
    origin: app.origin, registrationId, data: JSON.stringify({ ...task, ...message, title }),
  })
  const notifications = () => page.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready
    return (await registration.getNotifications()).map(({ title, body, tag, data }) => ({ title, body, tag, data }))
  })
  await push(message.title)
  await expect.poll(notifications).toEqual([{ ...message, data: task }])
  await push('Повторная доставка')
  await expect.poll(notifications).toEqual([{ ...message, title: 'Повторная доставка', data: task }])
  await page.evaluate(async () => {
    for (const item of await (await navigator.serviceWorker.ready).getNotifications()) item.close()
  })
})
