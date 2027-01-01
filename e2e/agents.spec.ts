import type { Locator, Page } from '@playwright/test'
import type { AgentCallPage } from '../shared/agent-calls'
import type { EntryResult, NotebookTree } from '../shared/planner'
import { button, headers } from './entries'
import { expect, openApp, openSection, test } from './server'

// В окне подключения есть секрет, который нельзя сохранять в артефактах теста.
test.use({ trace: 'off', screenshot: 'off', video: 'off' })

const heading = (page: Page, name: string) => page.getByRole('heading', { name, exact: true })
const tab = (page: Page, name: string) => page.getByRole('tab', { name, exact: true })
const dialog = (page: Page, name: string) => page.getByRole('dialog', { name, exact: true })
const keyActions = (page: Page, name: string) => button(page, `Действия с ключом ${name}`)
const rowButton = (page: Page, title: string) => page.getByRole('button').filter({ hasText: title })
const changeTitle = 'Правка заметок, дел и досок'
const readTitle = 'Чтение записи'
const gapTitle = 'Не хватило команды'

async function showAgents(page: Page) {
  await button(page, 'Агенты').click()
  await expect(heading(page, 'Агенты')).toBeVisible()
}

async function installClipboard(page: Page) {
  // Системный буфер общий для двух Chromium-проектов. Перехватываем запись в текущем окне.
  await page.evaluate(() => {
    let copied = ''
    navigator.clipboard.writeText = async (value) => { copied = value }
    navigator.clipboard.readText = async () => {
      const value = copied
      copied = ''
      return value
    }
  })
}

async function createWriteKey(page: Page, name: string) {
  await button(page, '+ Ключ').click()
  const form = dialog(page, 'Новый ключ')
  await form.getByRole('textbox', { name: 'Название', exact: true }).fill(name)
  await form.getByRole('radio', { name: /^Чтение и правки/ }).check()
  await button(form, 'Создать').click()
  const connection = dialog(page, `Подключить «${name}»`)
  await expect(connection).toBeVisible()
  return connection
}

async function copyToken(connection: Locator) {
  await button(connection, 'Другой').click()
  await button(connection, 'Скопировать').click()
  const token = await connection.evaluate(async (element) => {
    const text = await navigator.clipboard.readText()
    if (!text.includes(location.origin + '/mcp') || text.trim() !== element.querySelector('pre')?.textContent?.trim()) return
    return /Authorization:\s+Bearer\s+(nai_[\w-]{43})(?![\w-])/.exec(text)?.[1]
  })
  if (!token) throw new Error('В буфер не попали адрес MCP и заголовок подключения.')
  await button(connection, 'Готово').click()
  await expect(connection).toBeHidden()
  return token
}

async function callAgent<T = { code?: string }>(origin: string, token: string, name: string, args: object = {}) {
  // Запрос идёт отдельно от браузера, без его cookie и журнала запросов Playwright.
  const response = await fetch(origin + '/mcp', {
    method: 'POST', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(10_000),
    headers: {
      'Accept': 'application/json, text/event-stream', 'Content-Type': 'application/json',
      'MCP-Protocol-Version': '2025-11-25', 'Authorization': 'Bearer ' + token,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  }).catch(() => { throw new Error(`Не удалось вызвать MCP-команду ${name}.`) })
  const raw = await response.text()
  if (raw.includes(token)) throw new Error('Ответ MCP содержит секрет подключения.')
  if (!response.ok) return { status: response.status, isError: true }
  try {
    const { result } = JSON.parse(raw) as { result: { isError?: boolean, content: { text: string }[] } }
    return { status: response.status, isError: result.isError === true, data: JSON.parse(result.content[0]!.text) as T }
  }
  catch { throw new Error(`Команда ${name} вернула неожиданный ответ MCP.`) }
}

test('Ключ агента показывается один раз, смена доступа и отзыв действуют сразу', async ({ app, page }) => {
  await openApp(page, app)
  await openSection(page, 'Профиль')
  await showAgents(page)
  await installClipboard(page)

  const name = 'Редактор эскизов'
  const connection = await createWriteKey(page, name)
  for (const [client, command] of [['Claude Code', 'claude mcp add'], ['Codex', 'codex mcp add']] as const) {
    await button(connection, client).click()
    await expect.poll(() => connection.evaluate((element, prefix) => {
      const text = element.querySelector('pre')?.textContent ?? ''
      return text.includes(prefix) && text.includes(location.origin + '/mcp')
    }, command), { message: `Команда подключения для ${client}` }).toBe(true)
  }
  const token = await copyToken(connection)
  const row = page.getByRole('listitem').filter({ has: keyActions(page, name) })
  await expect(row).toContainText('Чтение и правки')
  await button(page, 'Назад').click()
  await expect(heading(page, 'Профиль')).toBeVisible()
  await showAgents(page)
  await expect(row).toBeVisible()
  await expect(connection).toBeHidden()
  expect(await page.evaluate(() => !/nai_[\w-]{43}/.test(document.body.textContent ?? ''))).toBe(true)

  await keyActions(page, name).click()
  await page.getByRole('menuitem', { name: 'Оставить только чтение', exact: true }).click()
  await expect(row).toContainText('Только чтение')
  expect(await callAgent(app.origin, token, 'describeCatalog')).toMatchObject({ status: 200, isError: false })
  expect(await callAgent(app.origin, token, 'changeEntries', {
    commands: [{ op: 'create', area: 'notes', title: 'Черновик эскиза' }],
  })).toMatchObject({ status: 200, isError: true, data: { code: 'READ_ONLY' } })

  await keyActions(page, name).click()
  await page.getByRole('menuitem', { name: 'Отозвать', exact: true }).click()
  const confirmation = dialog(page, `Отозвать ключ «${name}»?`)
  await button(confirmation, 'Отозвать').click()
  // Открытое окно прячет список от getByRole. Ждём ответа сервера, после него окно закрывается.
  await expect(confirmation).toBeHidden()
  await expect(row).toBeHidden()
  expect((await callAgent(app.origin, token, 'describeCatalog')).status).toBe(401)
})

test('Обращения агента фильтруются, правка отменяется, одинаковое узкое место сгруппировано', async ({ app, page }) => {
  await openApp(page, app)
  await openSection(page, 'Профиль')
  await showAgents(page)
  await installClipboard(page)
  await tab(page, 'Обращения').click()
  await expect(page.getByText('Обращений пока нет', { exact: true })).toBeVisible()
  await tab(page, 'Узкие места').click()
  await expect(page.getByText('Узких мест не видно', { exact: true })).toBeVisible()
  await tab(page, 'Ключи').click()

  const name = 'Помощник мастерской'
  const token = await copyToken(await createWriteKey(page, name))
  const title = 'Каталог пробных листов'
  const change = await callAgent<EntryResult>(app.origin, token, 'changeEntries', {
    commands: [{ op: 'create', area: 'notes', title, ref: 'note' }],
  })
  expect(change).toMatchObject({ status: 200, isError: false, data: { refs: { note: expect.any(String) } } })
  const note = { id: change.data!.refs.note, title }
  const tree = async () => {
    const response = await page.request.get(app.origin + '/api/planner/tree', { headers })
    await expect(response).toBeOK()
    return await response.json() as NotebookTree
  }
  expect((await tree()).items).toContainEqual(expect.objectContaining(note))
  expect(await callAgent(app.origin, token, 'readEntry', { id: 'некорректный-id' })).toMatchObject({
    status: 200, isError: true, data: { code: 'VALIDATION' },
  })
  const gap = { wanted: 'выгрузить названия листов', workaround: 'Собрал заголовки по одному.' }
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(await callAgent(app.origin, token, 'reportGap', gap)).toMatchObject({ status: 200, isError: false })
  }

  await tab(page, 'Обращения').click()
  const changed = rowButton(page, changeTitle)
  const rejected = rowButton(page, readTitle)
  const gaps = rowButton(page, gapTitle)
  await expect(changed).toContainText(name)
  await expect(rejected).toBeVisible()
  await expect(gaps).toHaveCount(2)

  await button(page, 'Ошибки').click()
  await expect(rejected).toBeVisible()
  await expect(changed).toBeHidden()
  await expect(gaps).toHaveCount(0)
  await rejected.click()
  const errorDetails = dialog(page, readTitle)
  await expect(errorDetails).toContainText('id, неверный формат')
  await button(errorDetails, 'Закрыть').click()
  const slowCalls = page.waitForResponse((response) => {
    const url = new URL(response.url())
    return url.pathname === '/api/agents/calls' && url.searchParams.get('filter') === 'slow'
  })
  await button(page, 'Медленные').click()
  const slowResponse = await slowCalls
  expect(slowResponse.status()).toBe(200)
  const { items: slowItems } = await slowResponse.json() as AgentCallPage
  expect(slowItems.every(item => item.durationMs > 1000)).toBe(true)
  for (const [title, rows] of [[changeTitle, changed], [readTitle, rejected], [gapTitle, gaps]] as const) {
    await expect(rows).toHaveCount(slowItems.filter(item => item.title === title).length)
  }
  await expect(button(page, 'Медленные')).toHaveAttribute('aria-pressed', 'true')

  await button(page, 'Правки').click()
  await expect(changed).toBeVisible()
  await expect(rejected).toBeHidden()
  await expect(gaps).toHaveCount(0)
  await changed.click()
  const changeDetails = dialog(page, changeTitle)
  await expect(changeDetails).toContainText(title)
  await expect(changeDetails.getByText('Ответ', { exact: true })).toBeVisible()
  await button(changeDetails, 'Отменить правку').click()
  await expect(changeDetails.getByText('Отменено', { exact: true })).toBeVisible()
  expect((await tree()).items).not.toContainEqual(expect.objectContaining(note))
  await button(changeDetails, 'Закрыть').click()

  await tab(page, 'Узкие места').click()
  const issueTitle = `Нет команды: ${gap.wanted}`
  const issue = rowButton(page, issueTitle)
  await expect(issue).toContainText(gap.workaround)
  await expect(issue).toContainText('2 раза')
  await button(page, 'Скопировать список').click()
  const copied = await page.evaluate(async ({ issueTitle, workaround }) => {
    const value = await navigator.clipboard.readText()
    return value.includes(issueTitle) && value.includes(workaround)
  }, { issueTitle, workaround: gap.workaround })
  expect(copied, 'В скопированном списке есть узкое место и его обход').toBe(true)
  await issue.click()
  await expect(tab(page, 'Обращения')).toHaveAttribute('aria-selected', 'true')
  await expect(gaps).toHaveCount(2)
  await expect(changed).toBeHidden()
  await expect(rejected).toBeHidden()
  await gaps.first().click()
  const gapDetails = dialog(page, gapTitle)
  await expect(gapDetails).toContainText(gap.wanted)
  await expect(gapDetails).toContainText(gap.workaround)
  await button(gapDetails, 'Закрыть').click()
  await button(page, 'Снять фильтр').click()
  await expect(changed).toBeVisible()
  await expect(rejected).toBeVisible()
  await button(page, 'Назад').click()
  await expect(heading(page, 'Профиль')).toBeVisible()
})
