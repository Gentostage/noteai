import { today } from '@internationalized/date'
import type { Page, Request } from '@playwright/test'
import type { EntryCommand, EntryResult } from '../shared/planner'
import { button, entriesPath, openTasks, readEntry } from './entries'
import { expect, openApp, openSection, test } from './server'

const timeZone = 'Europe/Moscow'
const composer = (page: Page) => page.getByTestId('entry-phrase')
const homeInput = (page: Page) => page.getByRole('textbox', { name: 'Быстрая заметка', exact: true })
const taskInput = (page: Page) => page.getByRole('textbox', { name: 'Новое дело', exact: true })
const entryWrite = (request: Request) => request.method() === 'POST' && new URL(request.url()).pathname === entriesPath
const payload = (request: Request) => request.postDataJSON() as { clientId: string, commands: EntryCommand[] }

async function submitEntry(page: Page, submit: () => Promise<void>, command: EntryCommand) {
  const [response] = await Promise.all([
    page.waitForResponse(item => entryWrite(item.request())),
    submit(),
  ])
  expect(response.ok()).toBe(true)
  expect(payload(response.request()).commands).toMatchObject([command])
  const { entries } = await response.json() as EntryResult
  expect(entries).toHaveLength(1)
  return entries[0]!.id
}

test('На Главной сохраняется быстрая заметка или дело с датой, у «Дел» свой черновик', async ({ app, page }) => {
  const day = today(timeZone)
  const tomorrow = day.add({ days: 1 }).toString()
  await page.clock.setFixedTime(day.toDate(timeZone))
  await openApp(page, app)
  const quickText = '  Образцы ! #бумага  '
  const taskTitle = 'Подписать пакеты'
  const home = homeInput(page)
  const task = taskInput(page)

  await home.fill(quickText)
  await openTasks(page)
  await expect(task).toHaveValue('')
  await task.fill(taskTitle)
  await openSection(page, 'Главная')
  await expect(home).toHaveValue(quickText)

  const quickId = await submitEntry(page, () => home.press('Enter'), { op: 'create', quick: true, body: quickText })
  await expect(home).toHaveValue('')
  expect((await readEntry(page.request, app.origin, quickId)).entry).toMatchObject({
    title: '', body: quickText, done: null, startDate: null, startAt: null, important: false,
  })
  const { rows } = await app.pool.query<{ lifetime: number }>(
    'select extract(epoch from expires_at - created_at)::int as lifetime from app.entries where id = $1', [quickId],
  )
  expect(rows).toEqual([{ lifetime: 7 * 24 * 60 * 60 }])

  const datedTitle = 'Собрать рамку'
  await home.fill(`${datedTitle} завтра ! #эскиз`)
  await expect(composer(page).locator('mark').filter({ hasText: 'завтра' })).toBeVisible()
  await expect(composer(page)).toContainText('Завтра')
  const datedId = await submitEntry(page, () => button(composer(page), 'Добавить').click(), {
    op: 'create', title: datedTitle, done: false, startDate: tomorrow, important: true, addTags: ['эскиз'],
  })
  expect((await readEntry(page.request, app.origin, datedId)).entry).toMatchObject({
    title: datedTitle, done: false, startDate: tomorrow, startAt: null, expiresAt: null, important: true, tags: ['эскиз'],
  })

  const tasks = await openTasks(page)
  await expect(task).toHaveValue(taskTitle)
  const taskId = await submitEntry(page, () => task.press('Enter'), { op: 'create', title: taskTitle, done: false })
  await expect(tasks.locator('[data-task-group="undated"]').getByText(taskTitle, { exact: true })).toBeVisible()
  expect((await readEntry(page.request, app.origin, taskId)).entry).toMatchObject({
    title: taskTitle, done: false, startDate: null, startAt: null, expiresAt: null,
  })
})

test('Составной ввод и вставка разбираются, а снятую метку можно вернуть повторным вводом', async ({ app, page }) => {
  await openApp(page, app)
  await openTasks(page)
  const input = taskInput(page)
  const form = composer(page)
  const time = button(form, 'Оставить «в 5» текстом')
  const mark = form.locator('mark').filter({ hasText: 'в 5' })
  let submissions = 0
  page.on('request', (request) => { if (entryWrite(request)) submissions++ })

  const withoutTitle = 'завтра\nПодготовить бумагу'
  await input.fill(withoutTitle)
  await input.press('Enter')
  await expect(form.getByRole('alert')).toContainText('название')
  await expect(input).toHaveValue(withoutTitle)

  await input.fill('урок')
  const ime = await page.context().newCDPSession(page)
  try {
    await ime.send('Input.imeSetComposition', { text: ' в 5', selectionStart: 4, selectionEnd: 4 })
    await input.dispatchEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: true })
    await ime.send('Input.insertText', { text: ' в 5' })
  }
  finally { await ime.detach() }
  await expect(input).toHaveValue('урок в 5')

  await page.context().grantPermissions(['clipboard-write', 'clipboard-read'], { origin: app.origin })
  await page.evaluate(() => navigator.clipboard.writeText(' классе'))
  await input.press('ControlOrMeta+v')
  const title = 'урок в 5 классе'
  await expect(input).toHaveValue(title)
  await expect(mark).toBeVisible()
  await time.click()
  await expect(mark).toHaveCount(0)
  await expect(input).toHaveValue(title)

  await input.fill('урок в классе')
  await expect(time).toHaveCount(0)
  await input.fill(title)
  await expect(time).toBeVisible()
  await expect(mark).toBeVisible()
  await time.click()
  await expect(time).toHaveCount(0)
  await input.press('End')
  await input.press('Shift+Enter')
  const body = 'Взять альбом'
  await page.keyboard.insertText(body)
  await expect(input).toHaveValue(`${title}\n${body}`)

  const id = await submitEntry(page, () => input.press('Enter'), { op: 'create', title, body, done: false })
  await expect(input).toHaveValue('')
  expect(submissions).toBe(1)
  expect((await readEntry(page.request, app.origin, id)).entry).toMatchObject({
    title, body, done: false, startDate: null, startAt: null, expiresAt: null,
  })
})

test('После потери ответа и полуночи «завтра» повторяется с прежними датой и clientId', async ({ app, page }) => {
  await page.clock.setFixedTime(new Date('2027-01-02T23:59:58+03:00'))
  await openApp(page, app)
  await openTasks(page)
  const title = 'Сверить эскизы'
  const text = `${title} завтра`
  const startDate = '2027-01-03'
  const attempts: ReturnType<typeof payload>[] = []
  let committedId: string | undefined
  app.allowApiFailure(entriesPath, 'ERR_FAILED')
  await page.route(app.origin + entriesPath, async (route) => {
    const request = route.request()
    if (!entryWrite(request)) return route.fallback()
    attempts.push(payload(request))
    if (attempts.length > 1) return route.fallback()
    const response = await route.fetch()
    await expect(response).toBeOK()
    const { entries } = await response.json() as EntryResult
    expect(entries).toHaveLength(1)
    committedId = entries[0]!.id
    await route.abort()
  })

  const input = taskInput(page)
  await input.fill(text)
  await input.press('Enter')
  await expect(composer(page).getByRole('alert')).toBeVisible()
  await expect(input).toHaveValue(text)
  expect(committedId).toBeDefined()

  await page.clock.setFixedTime(new Date('2027-01-03T00:00:02+03:00'))
  const id = await submitEntry(page, () => input.press('Enter'), { op: 'create', title, startDate, done: false })
  await expect(input).toHaveValue('')
  await expect(composer(page).getByRole('alert')).toHaveCount(0)
  expect(attempts).toHaveLength(2)
  expect(attempts[0]?.clientId).toEqual(expect.any(String))
  expect(attempts[1]).toEqual(attempts[0])
  expect(id).toBe(committedId)
  expect((await readEntry(page.request, app.origin, id)).entry).toMatchObject({ title, startDate, done: false, version: 1 })
  const { rows } = await app.pool.query<{ id: string }>('select id from app.entries where title = $1', [title])
  expect(rows).toEqual([{ id }])
})
