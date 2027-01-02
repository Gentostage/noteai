import type { Page, Route } from '@playwright/test'
import { openConnectedChat } from './chat-ready'
import { parallelPhrase, parallelReply } from './chat-scenario'
import { type App, expect, test } from './server'

async function delayedReady(page: Page) {
  const started = Promise.withResolvers<Route>()
  await page.route('**/api/chats', route => started.resolve(route), { times: 1 })
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  const route = await started.promise
  await expect(page.getByTestId('connection-status')).toHaveText('На связи')
  return async () => {
    const read = page.waitForEvent('requestfinished', request => request === route.request())
    await route.continue()
    await read
  }
}

async function chat(page: Page, app: App) {
  await openConnectedChat(page, app)
  const composer = page.getByTestId('composer')
  const input = composer.getByRole('textbox', { name: 'Сообщение', exact: true })
  const retry = composer.getByRole('button', { name: 'Повторить', exact: true })
  const edit = composer.getByRole('button', { name: 'Изменить', exact: true })
  const questions = page.getByTestId('user-message')
  const started = Promise.withResolvers<Route>()
  const posts: string[] = []
  app.allowApiFailure('/api/messages', 'ERR_FAILED')
  await page.route('**/api/messages', (route) => {
    const request = route.request()
    if (request.method() !== 'POST') return route.continue()
    posts.push(request.postData()!)
    if (posts.length === 1) return started.resolve(route)
    return route.continue()
  })

  async function send() {
    await input.fill(parallelPhrase)
    await input.press('Enter')
    await started.promise
  }

  async function abort() {
    await (await started.promise).abort('failed')
    await expect(retry).toBeVisible()
  }

  async function unconfirmed() {
    await expect(retry).toBeVisible()
    await expect(questions).toHaveCount(0)
    expect(posts).toHaveLength(1)
  }

  async function delivered() {
    await expect(questions).toHaveText([parallelPhrase])
    await expect(page.getByTestId('assistant-message')).toContainText(parallelReply)
    await expect(retry).toBeHidden()
    expect(JSON.parse(posts[0]!).clientId).toBeTruthy()
    expect(posts).toEqual([posts[0], posts[0]])
  }

  return { send, abort, unconfirmed, delivered, retry, edit, input, questions, posts }
}

test('Сбой новой отправки во время чтения чатов после ready ждёт явного повтора', async ({ app, page }) => {
  const c = await chat(page, app)
  const finish = await delayedReady(page)
  await c.send()
  await c.abort()
  await finish()
  await c.unconfirmed()
  await c.retry.click()
  await c.delivered()
})

test('Начатая до ready отправка обрывается при чтении чатов и повторяется один раз', async ({ app, page }) => {
  const c = await chat(page, app)
  await c.send()
  const finish = await delayedReady(page)
  await c.abort()
  await finish()
  await c.delivered()
})

test('При смене соединения только новый ready повторяет отправку', async ({ app, page }) => {
  const c = await chat(page, app)
  await c.send()
  await c.abort()
  const first = await delayedReady(page)
  const second = await delayedReady(page)
  await first()
  await c.unconfirmed()
  await second()
  await c.delivered()
})

test('После возврата текста в правку ready не отправляет его снова', async ({ app, page }) => {
  const c = await chat(page, app)
  await c.send()
  await c.abort()
  const finish = await delayedReady(page)
  await c.edit.click()
  await expect(c.input).toHaveValue(parallelPhrase)
  await finish()
  await expect(c.retry).toBeHidden()
  await expect(c.input).toHaveValue(parallelPhrase)
  await expect(c.questions).toHaveCount(0)
  expect(c.posts).toHaveLength(1)
})
