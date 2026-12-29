import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import type { Page } from '@playwright/test'
import { editor, title, writeEntries } from './entries'
import { expect, login, openApp, openSection, test } from './server'

const endpoint = 'https://push.example.invalid/first'
const otherEndpoint = 'https://push.example.invalid/replacement'
const keys = { p256dh: 'test-public-key', auth: 'test-auth-key' }
const publicKey = Buffer.from([4, ...Array.from({ length: 64 }, (_, i) => i)]).toString('base64url')
const setting = (page: Page) => page.getByRole('switch', { name: 'Уведомления', exact: true })
const loss = 'Подписка больше не действует. Включите уведомления снова.'
type PushBody = { endpoint: string, expirationTime: number | null, keys: typeof keys }
type PushWindow = typeof window & { testPush: {
  gestures: boolean[]
  registrations: { script: string, options: RegistrationOptions }[]
  changeEndpoint(next: string | null): void
} }

async function mockBrowser(page: Page, mode: 'granted' | 'denied' | 'unsupported' | 'iphone' | 'standalone' | 'standalone-denied' = 'granted') {
  await page.addInitScript(({ endpoint, keys, publicKey, mode }) => {
    if (mode === 'iphone' || mode.startsWith('standalone')) {
      Object.defineProperties(navigator, {
        userAgent: { value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148' },
        standalone: { value: mode !== 'iphone' },
      })
    }
    const browserKey = 'test:push-endpoint'
    let permission: NotificationPermission = localStorage.getItem(browserKey) ? 'granted' : 'default'
    const gestures: boolean[] = []
    const registrations: PushWindow['testPush']['registrations'] = []
    const changeEndpoint = (next: string | null) => {
      if (next === null) localStorage.removeItem(browserKey)
      else localStorage.setItem(browserKey, next)
    }
    const device = (endpoint: string) => ({
      endpoint, expirationTime: null,
      options: { applicationServerKey: Uint8Array.from(atob(publicKey.replaceAll('-', '+').replaceAll('_', '/')), char => char.charCodeAt(0)).buffer },
      toJSON: () => ({ endpoint, expirationTime: null, keys }),
      unsubscribe: async () => {
        if (localStorage.getItem(browserKey) === endpoint) changeEndpoint(null)
        return true
      },
    })
    const registration = {
      pushManager: {
        getSubscription: async () => {
          const value = localStorage.getItem(browserKey)
          return value ? device(value) : null
        },
        subscribe: async () => {
          gestures.push(navigator.userActivation.isActive)
          if (mode.endsWith('denied')) {
            permission = 'denied'
            throw new DOMException('Пользователь запретил уведомления', 'NotAllowedError')
          }
          permission = 'granted'
          const value = localStorage.getItem(browserKey) ?? endpoint
          changeEndpoint(value)
          return device(value)
        },
      },
    }
    const serviceWorker = {
      register: async (script: string, options: RegistrationOptions) => {
        registrations.push({ script, options })
        return registration
      },
      ready: Promise.resolve(registration),
    }
    Object.defineProperty(navigator, 'serviceWorker', { value: serviceWorker })
    Object.defineProperty(window, 'Notification', { value: { get permission() { return permission } } })
    Object.defineProperty(window, 'testPush', { value: { gestures, registrations, changeEndpoint } })
    if (mode === 'unsupported') Reflect.deleteProperty(window, 'PushManager')
    else Object.defineProperty(window, 'PushManager', { value: {} })
  }, { endpoint, keys, publicKey, mode })
}

async function mockServer(page: Page, configured = true) {
  const posts: PushBody[] = []
  const deletes: string[] = []
  let current = { subscriptionId: null as string | null, subscriptionHash: null as string | null }
  await page.route('**/api/push', async (route) => {
    const request = route.request()
    if (request.method() === 'POST') {
      const body = request.postDataJSON() as PushBody
      posts.push(body)
      const identity = [body.endpoint, body.keys.p256dh, body.keys.auth].join('\n')
      current = { subscriptionId: randomUUID(), subscriptionHash: createHash('sha256').update(identity).digest('hex') }
    }
    if (request.method() === 'DELETE') {
      const { subscriptionId } = request.postDataJSON() as { subscriptionId: string }
      deletes.push(subscriptionId)
      if (subscriptionId === current.subscriptionId) current = { subscriptionId: null, subscriptionHash: null }
    }
    await route.fulfill({ json: { publicKey: configured ? publicKey : null, ...current } })
  })
  return {
    posts, deletes,
    id: () => current.subscriptionId,
    revoke: () => { current = { subscriptionId: null, subscriptionHash: null } },
  }
}

test('В профиле можно включить уведомления на устройстве и потом выключить их', async ({ app, page, isMobile }) => {
  await mockBrowser(page, isMobile ? 'standalone' : 'granted')
  const server = await mockServer(page)
  await openApp(page, app)
  await openSection(page, 'Профиль')
  const toggle = setting(page)
  await expect(toggle).toBeEnabled()
  await expect(toggle).not.toBeChecked()
  expect(await page.evaluate(() => (window as PushWindow).testPush.gestures)).toEqual([])
  expect(await page.evaluate(() => (window as PushWindow).testPush.registrations)).toEqual([
    { script: '/push-sw.js', options: { updateViaCache: 'none' } },
  ])

  await toggle.click()
  await expect(toggle).toBeChecked()
  expect(await page.evaluate(() => (window as PushWindow).testPush.gestures)).toEqual([true])
  expect(server.posts).toEqual([{ endpoint, expirationTime: null, keys }])
  const subscriptionId = server.id()

  await page.reload()
  await expect(page.getByTestId('home-page')).toBeVisible()
  await openSection(page, 'Профиль')
  await expect(toggle).toBeChecked()
  expect(server.posts).toHaveLength(1)
  await toggle.click()
  await expect(toggle).not.toBeChecked()
  expect(server.deletes).toEqual([subscriptionId])
  expect(server.id()).toBeNull()
})

test('После запрета браузера подписка не создаётся', async ({ app, page, isMobile }) => {
  await mockBrowser(page, isMobile ? 'standalone-denied' : 'denied')
  const server = await mockServer(page)
  await openApp(page, app)
  await openSection(page, 'Профиль')
  const toggle = setting(page)
  await toggle.click()
  const hint = isMobile ? 'уведомлений для этого приложения' : 'браузера'
  await expect(page.getByText(`Уведомления запрещены. Разрешите их в настройках ${hint}.`)).toBeVisible()
  await expect(toggle).toBeDisabled()
  await expect(toggle).not.toBeChecked()
  expect(server.posts).toEqual([])
})

test('Браузер без Push API показывает недоступность уведомлений', async ({ app, page }) => {
  await mockBrowser(page, 'unsupported')
  await mockServer(page)
  await openApp(page, app)
  await openSection(page, 'Профиль')
  await expect(setting(page)).toBeDisabled()
  await expect(page.getByText('Этот браузер не поддерживает уведомления.')).toBeVisible()
  expect(await page.evaluate(() => (window as PushWindow).testPush.registrations)).toEqual([])
})

test('Обычная вкладка iPhone предлагает открыть NoteAI с экрана Домой', async ({ app, page }) => {
  await mockBrowser(page, 'iphone')
  await mockServer(page)
  await openApp(page, app)
  await openSection(page, 'Профиль')
  await expect(setting(page)).toHaveCount(0)
  await expect(page.getByText(/На экран Домой.*запустите NoteAI с иконки/)).toBeVisible()
  expect(await page.evaluate(() => (window as PushWindow).testPush.registrations)).toEqual([])
})

test('Профиль сообщает, когда на установке нет ключа уведомлений', async ({ app, page }) => {
  await mockBrowser(page)
  await mockServer(page, false)
  await openApp(page, app)
  await openSection(page, 'Профиль')
  await expect(setting(page)).toBeDisabled()
  await expect(page.getByText('Уведомления на этой установке не настроены.')).toBeVisible()
  expect(await page.evaluate(() => (window as PushWindow).testPush.registrations)).toEqual([])
})

test('Удаление или смена подписки требует нового согласия в профиле', async ({ app, page }) => {
  await mockBrowser(page)
  const server = await mockServer(page)
  await openApp(page, app)
  await openSection(page, 'Профиль')
  const toggle = setting(page)

  async function enable() {
    await toggle.click()
    await expect(toggle).toBeChecked()
    return server.id()
  }

  async function changeEndpoint(next: string | null) {
    await page.evaluate((value) => {
      (window as PushWindow).testPush.changeEndpoint(value)
      window.dispatchEvent(new Event('focus'))
    }, next)
    await expect(toggle).not.toBeChecked()
    await expect(page.getByText(loss)).toBeVisible()
  }

  const lost = await enable()
  await changeEndpoint(null)
  await expect.poll(() => server.deletes).toEqual([lost])
  expect(server.posts).toHaveLength(1)

  const replaced = await enable()
  await changeEndpoint(otherEndpoint)
  await expect.poll(() => server.deletes).toEqual([lost, replaced])
  expect(server.posts).toHaveLength(2)
  await enable()
  expect(server.posts.map(body => body.endpoint)).toEqual([endpoint, endpoint, otherEndpoint])

  server.revoke()
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(toggle).not.toBeChecked()
  await expect(page.getByText(loss)).toBeVisible()
  expect(server.posts).toHaveLength(3)
})

type WorkerEvent = {
  data?: { json(): unknown }
  notification?: { data?: unknown, close(): void }
}
type WorkerHandler = (event: WorkerEvent & { waitUntil(result: Promise<unknown>): void }) => void

async function loadWorker() {
  const handlers = new Map<string, WorkerHandler>()
  const notifications: { title: string, options: { body?: string, tag?: string, data?: unknown } }[] = []
  const addresses: string[] = []
  const self = {
    addEventListener: (type: string, fn: WorkerHandler) => handlers.set(type, fn),
    registration: {
      showNotification: async (title: string, options: (typeof notifications)[number]['options']) => { notifications.push({ title, options }) },
    },
    clients: { openWindow: async (url: string) => { addresses.push(url) } },
  }
  runInNewContext(await readFile(new URL('../public/push-sw.js', import.meta.url), 'utf8'), { self })
  return {
    notifications, addresses, handlers,
    async dispatch(type: 'push' | 'notificationclick', event: WorkerEvent) {
      const pending: Promise<unknown>[] = []
      const listener = handlers.get(type)
      expect(listener).toBeDefined()
      listener!({ ...event, waitUntil: result => pending.push(result) })
      expect(pending).toHaveLength(1)
      await Promise.all(pending)
    },
  }
}

test('Service Worker показывает подтверждение и повреждённый push, а клик открывает Главную', async () => {
  const worker = await loadWorker()
  expect(worker.handlers.has('fetch')).toBe(false)
  await worker.dispatch('push', { data: { json: () => ({
    title: 'Уведомления включены', body: 'NoteAI', tag: 'push-enabled', accountId: randomUUID(),
  }) } })
  expect(worker.notifications[0]).toMatchObject({ title: 'Уведомления включены', options: { body: 'NoteAI', tag: 'push-enabled' } })
  await worker.dispatch('push', { data: { json: () => { throw new SyntaxError('Некорректный JSON') } } })
  expect(worker.notifications[1]?.title).toBe('NoteAI')

  let closed = false
  await worker.dispatch('notificationclick', { notification: {
    data: worker.notifications[0]?.options.data, close: () => { closed = true },
  } })
  expect(closed).toBe(true)
  expect(worker.addresses).toEqual(['/'])
})

test('Нажатие на напоминание открывает дело только в его аккаунте', async ({ app, page }) => {
  await mockServer(page, false)
  await login(page.request, app)
  const { refs } = await writeEntries(page.request, app.origin, [
    { op: 'create', ref: 'task', title: 'Проверить проектор', body: 'Включить показ', done: false },
  ])
  const { account } = await (await page.request.get(app.origin + '/api/auth/session')).json() as { account: { id: string } }
  const worker = await loadWorker()

  async function clickReminder(accountId: string) {
    await worker.dispatch('push', { data: { json: () => ({
      accountId, entryId: refs.task!, title: 'Проверить проектор', body: 'Сегодня, 10:00', tag: 'task-reminder',
    }) } })
    const notification = worker.notifications.at(-1)
    expect(notification).toMatchObject({ title: 'Проверить проектор', options: { body: 'Сегодня, 10:00', tag: 'task-reminder' } })
    await worker.dispatch('notificationclick', { notification: { data: notification?.options.data, close() {} } })
    await page.goto(app.origin + worker.addresses.at(-1))
  }

  await clickReminder(account.id)
  await expect(title(page)).toHaveValue('Проверить проектор')
  expect(new URL(page.url()).hash).toBe('')

  await clickReminder(randomUUID())
  await expect(page.getByTestId('home-page')).toBeVisible()
  await expect(editor(page)).toHaveCount(0)
  expect(new URL(page.url()).hash).toBe('')
})
