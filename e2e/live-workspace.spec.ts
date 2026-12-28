import { randomUUID } from 'node:crypto'
import type { Locator, Page, Request } from '@playwright/test'
import type { EntryCommand, EntryResult } from '../shared/planner'
import { applyPlan, changeEntries } from '../server/engine'
import { expect, startServer, test as base } from './server'

const headers = { 'X-NoteAI': '1' }
const entriesPath = '/api/planner/entries'
const eventsPath = '/api/events'
const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })
const navigation = (page: Page) => page.getByRole('navigation', { name: 'Разделы', exact: true })
const notebook = (page: Page) => page.getByTestId('notebook')
const editor = (page: Page) => page.getByTestId('planner-editor')
const title = (page: Page) => editor(page).getByRole('textbox', { name: 'Заголовок', exact: true })
const body = (page: Page) => editor(page).getByRole('textbox', { name: 'Текст заметки', exact: true })
const status = (page: Page) => editor(page).getByTestId('entry-save-status')
const row = (page: Page, id: string) => notebook(page).locator(`[data-open-entry="${id}"]`)
const path = (request: Request) => new URL(request.url()).pathname

const test = base.extend<{ screens: { desktop: Page, mobile: Page } }>({
  screens: async ({ app, browser, page, isMobile }, use) => {
    const other = await browser.newContext({
      viewport: isMobile ? { width: 1440, height: 960 } : { width: 360, height: 800 },
      isMobile: !isMobile, hasTouch: !isMobile,
      locale: 'ru-RU', timezoneId: 'Europe/Moscow', serviceWorkers: 'block',
    })
    try {
      await other.route('**/*', route => new URL(route.request().url()).origin === app.origin
        ? route.continue()
        : route.abort())
      const sibling = await other.newPage()
      await Promise.all([page, sibling].map(screen => signIn(screen, app)))
      await use(isMobile ? { desktop: sibling, mobile: page } : { desktop: page, mobile: sibling })
    }
    finally { await other.close() }
  },
})

async function signIn(page: Page, app: { origin: string, password: string }) {
  const response = await page.request.post(app.origin + '/api/auth/login', {
    headers, data: { password: app.password },
  })
  await expect(response).toBeOK()
}

async function seedEntries(page: Page, origin: string, commands: EntryCommand[]) {
  const response = await page.request.post(origin + entriesPath, {
    headers, data: { clientId: randomUUID(), commands },
  })
  await expect(response).toBeOK()
  return (await response.json() as EntryResult).refs
}

async function openSection(page: Page, origin: string, name: string) {
  const connected = page.waitForResponse(response => response.url() === origin + eventsPath && response.ok())
  await Promise.all([page.goto(origin), connected])
  await button(navigation(page), name).click()
}

async function openNote(page: Page, id: string, noteTitle: string) {
  await row(page, id).press('Enter')
  await expect(title(page)).toHaveValue(noteTitle)
  await expect(body(page)).toBeVisible()
}

async function updateBody(page: Page, value: string) {
  await body(page).press('Control+a')
  await page.keyboard.insertText(value)
  await expect(body(page)).toHaveText(value)
}

async function saveEntry(page: Page, edit: () => Promise<void>) {
  const [response] = await Promise.all([
    page.waitForResponse(item => path(item.request()) === entriesPath && item.request().method() === 'POST'),
    edit(),
  ])
  expect(response.ok()).toBe(true)
  await expect(status(page)).toHaveText('Сохранено')
  return response
}

function observeRequests(page: Page) {
  const requests: Request[] = []
  page.on('request', request => requests.push(request))
  return requests
}

function expectOwnDetailNotRead(requests: Request[], noteId: string) {
  const detailReads = requests.filter(request => request.method() === 'GET'
    && path(request) === entriesPath && new URL(request.url()).searchParams.get('id') === noteId)
  expect(detailReads.map(request => request.url()), 'Своё сохранение не требует повторного чтения заметки').toEqual([])
}

test('Открытая заметка и список обновляются на другом экране без лишних чтений', async ({ app, screens: { desktop, mobile } }) => {
  const noteTitle = 'План витрины'
  const addedText = 'Проверить крепления рамок.'
  const { note } = await seedEntries(desktop, app.origin, [
    { op: 'create', area: 'notes', title: 'Список меток' },
    { op: 'create', area: 'notes', ref: 'note', title: noteTitle, body: 'Свериться со [[Список меток|списком меток]].' },
  ])

  const desktopRequests = observeRequests(desktop)
  const mobileRequests = observeRequests(mobile)
  await Promise.all([desktop, mobile].map(page => openSection(page, app.origin, 'Заметки')))
  await Promise.all([desktop, mobile].map(page => openNote(page, note!, noteTitle)))
  await expect(body(mobile).getByRole('link', { name: 'списком меток' })).toBeVisible()
  const desktopStart = desktopRequests.length
  const mobileStart = mobileRequests.length

  await saveEntry(desktop, async () => {
    await body(desktop).press('Control+End')
    await desktop.keyboard.insertText(' ' + addedText)
  })
  await expect(body(mobile)).toContainText(addedText)
  await expect(body(mobile).getByRole('link', { name: 'списком меток' })).toBeVisible()
  expectOwnDetailNotRead(desktopRequests.slice(desktopStart), note!)

  await button(editor(desktop), 'Заметки').click()
  await expect(row(desktop, note!)).toContainText(noteTitle)
  const renamed = 'План северной витрины'
  const renameStart = mobileRequests.length
  await saveEntry(mobile, () => title(mobile).fill(renamed))
  await expect(row(desktop, note!)).toContainText(renamed)
  expectOwnDetailNotRead(mobileRequests.slice(renameStart), note!)

  const otherReads = ['/api/catalog', '/api/home', '/api/overview', '/api/chats', '/api/messages', '/api/query']
  const duringEdits = [...desktopRequests.slice(desktopStart), ...mobileRequests.slice(mobileStart)]
  expect(duringEdits.map(path).filter(url => otherReads.includes(url))).toEqual([])
  for (const requests of [desktopRequests, mobileRequests]) {
    expect(requests.filter(request => request.resourceType() === 'document')).toHaveLength(1)
    expect(requests.filter(request => path(request) === eventsPath)).toHaveLength(1)
  }
})

test('Новая заметка доступна для редактирования без повторного чтения', async ({ app, page }) => {
  await signIn(page, app)
  await openSection(page, app.origin, 'Заметки')
  await button(notebook(page), 'Добавить заметку').click()
  await expect(title(page)).toBeFocused()
  const requests = observeRequests(page)
  await saveEntry(page, () => title(page).fill('Развеска работ'))
  await saveEntry(page, () => updateBody(page, 'Сверить расположение эскизов.'))
  await expect(title(page)).toHaveValue('Развеска работ')
  expect(requests.filter(item => item.method() === 'GET' && path(item) === entriesPath)).toHaveLength(0)
})

test('Создание, переименование и перенос папки обновляют список и путь в другом окне', async ({ app, screens: { desktop, mobile } }) => {
  const { destination } = await seedEntries(desktop, app.origin, [
    { op: 'create', area: 'notes', ref: 'destination', folder: true, title: 'Архив выставок' },
  ])
  const requests = [observeRequests(desktop), observeRequests(mobile)]
  await Promise.all([desktop, mobile].map(page => openSection(page, app.origin, 'Заметки')))
  const atDesktop = (id: string) => notebook(desktop).locator(`[data-folder-entry="${id}"]`)
  await expect(atDesktop(destination!)).toBeVisible()
  await expect(button(notebook(mobile), 'Развернуть Архив выставок')).toBeVisible()

  const { folder } = await seedEntries(desktop, app.origin, [
    { op: 'create', area: 'notes', ref: 'folder', folder: true, title: 'Развеска работ' },
  ])
  for (const screen of [desktop, mobile]) {
    const branch = button(notebook(screen), 'Развернуть Развеска работ')
    await expect(branch).toBeVisible()
    await branch.click()
    await expect(button(notebook(screen), 'Свернуть Развеска работ')).toHaveAttribute('aria-expanded', 'true')
  }
  const { note } = await seedEntries(mobile, app.origin, [
    { op: 'create', ref: 'note', parentId: folder!, title: 'Эскизы', body: 'Начать с пробных оттисков.' },
  ])
  await expect(row(desktop, note!)).toBeVisible()
  await openNote(mobile, note!, 'Эскизы')
  const trail = editor(mobile).getByRole('navigation', { name: 'Путь к заметке', exact: true })
  await expect(trail).toContainText('Развеска работ')

  await seedEntries(desktop, app.origin, [
    { op: 'update', id: folder!, expectedVersion: 1, title: 'Выставка работ' },
  ])
  await expect(atDesktop(folder!)).toHaveAccessibleName('Свернуть Выставка работ')
  await expect(row(desktop, note!)).toBeVisible()
  await expect(trail).toContainText('Выставка работ')
  await atDesktop(destination!).click()
  await seedEntries(desktop, app.origin, [
    { op: 'move', id: folder!, expectedVersion: 2, parentId: destination! },
  ])
  const nested = atDesktop(destination!).locator('..').locator(`[data-folder-entry="${folder}"]`)
  await expect(nested).toHaveAccessibleName('Развернуть Выставка работ')
  await nested.click()
  await expect(row(desktop, note!)).toBeVisible()
  await expect(trail).toHaveText(/Архив выставок\s*\/\s*Выставка работ/)
  await expect(body(mobile)).toHaveText('Начать с пробных оттисков.')
  for (const screenRequests of requests) {
    expect(screenRequests.filter(request => request.resourceType() === 'document')).toHaveLength(1)
    expect(screenRequests.filter(request => path(request) === eventsPath)).toHaveLength(1)
  }
})

test('Открытый журнал обновляет один шаг при наборе в другом окне и отменяет его целиком', async ({ app, screens: { desktop, mobile } }) => {
  const name = 'Список работ'
  const { note } = await seedEntries(desktop, app.origin, [
    { op: 'create', area: 'notes', ref: 'note', title: name, body: 'Оттиски' },
  ])
  await Promise.all([desktop, mobile].map(page => openSection(page, app.origin, 'Заметки')))
  await openNote(mobile, note!, name)
  await button(desktop, 'Настройки').click()
  await desktop.getByRole('menuitem', { name: 'Журнал', exact: true }).click()
  const journal = desktop.getByRole('dialog', { name: 'Журнал', exact: true })
  const rows = journal.getByTestId('journal-entry')
  await expect(rows).toHaveCount(1)
  await saveEntry(mobile, () => updateBody(mobile, 'Первый оттиск'))
  await expect(rows).toHaveCount(2)
  const step = rows.first()
  await button(step, 'Изменена 1 заметка').click()
  const detail = step.getByTestId('outcome-details')
  await expect(detail).toContainText('Оттиски → Первый оттиск')
  await saveEntry(mobile, () => updateBody(mobile, 'Оба оттиска'))
  await expect(detail).toContainText('Оттиски → Оба оттиска')
  await expect(rows).toHaveCount(2)
  await button(step, 'Отменить').click()
  await expect(body(mobile)).toHaveText('Оттиски')
  await expect(step).toContainText('Отменено')
})

test('После обрыва связи заметка догоняет правки, оба текста доступны при конфликте', async ({ app, screens: { desktop, mobile } }) => {
  const noteTitle = 'Опись инструментов'
  const original = 'Сверить состав набора.'
  const latest = 'Добавить щётку и лоток.'
  const local = 'Добавить короткую линейку.'
  const remote = 'Добавить щётку и два лотка.'
  const { note } = await seedEntries(desktop, app.origin, [
    { op: 'create', area: 'notes', ref: 'note', title: noteTitle, body: original },
  ])
  const mobileRequests = observeRequests(mobile)
  await Promise.all([desktop, mobile].map(page => openSection(page, app.origin, 'Заметки')))
  await Promise.all([desktop, mobile].map(page => openNote(page, note!, noteTitle)))

  const offline = (value: boolean) => mobile.context().setOffline(value)
  await offline(true)
  try {
    await saveEntry(desktop, () => updateBody(desktop, latest))
    await expect(body(mobile)).toHaveText(original)
  }
  finally { await offline(false) }
  await expect(body(mobile)).toHaveText(latest)

  await offline(true)
  try {
    await updateBody(mobile, local)
    await expect(status(mobile)).toContainText('Черновик сохранён на устройстве')
    await saveEntry(desktop, () => updateBody(desktop, remote))
    await expect(body(mobile)).toHaveText(local)
  }
  finally { await offline(false) }

  const conflict = editor(mobile).getByTestId('entry-conflict')
  await expect(conflict.getByRole('region', { name: 'Ваш черновик' })).toContainText(local)
  await expect(conflict.getByRole('region', { name: 'Текущая версия' })).toContainText(remote)
  await saveEntry(mobile, () => button(conflict, 'Сохранить мой вариант').click())
  await expect(conflict).toBeHidden()
  await expect(body(mobile)).toHaveText(local)
  await expect(body(desktop)).toHaveText(local)
  expect(mobileRequests.filter(request => request.resourceType() === 'document')).toHaveLength(1)
})

test('Правка, пришедшая до ответа на автосохранение, не теряет продолжающийся набор', async ({ app, screens: { desktop, mobile } }) => {
  const name = 'Варианты оформления'
  const sent = 'Синий фон.'
  const local = 'Синий фон и ленты.'
  const remote = 'Зелёный фон.'
  const { note } = await seedEntries(desktop, app.origin, [
    { op: 'create', area: 'notes', ref: 'note', title: name, body: 'Фон.' },
  ])
  await Promise.all([desktop, mobile].map(page => openSection(page, app.origin, 'Заметки')))
  await Promise.all([desktop, mobile].map(page => openNote(page, note!, name)))
  const release = Promise.withResolvers<undefined>()
  await desktop.route(app.origin + entriesPath, async (route) => {
    const response = await route.fetch()
    await release.promise
    await route.fulfill({ response })
  }, { times: 1 })
  try {
    await updateBody(desktop, sent)
    await expect(body(mobile)).toHaveText(sent)
    await updateBody(desktop, local)
    await saveEntry(mobile, () => updateBody(mobile, remote))
    await expect(body(desktop)).toHaveText(local)
  }
  finally { release.resolve(undefined) }
  const conflict = editor(desktop).getByTestId('entry-conflict')
  await expect(conflict.getByRole('region', { name: 'Ваш черновик' })).toContainText(local)
  await expect(conflict.getByRole('region', { name: 'Текущая версия' })).toContainText(remote)
  const response = await mobile.request.get(app.origin + entriesPath, { params: { id: note! } })
  expect((await response.json()).entry).toMatchObject({ version: 3, body: remote })
})

test('Серия изменений даёт одно чтение открытой записи, независимая запись его не вызывает', async ({ app, page }) => {
  await signIn(page, app)
  const name = 'Список деталей'
  const { note, other } = await seedEntries(page, app.origin, [
    { op: 'create', area: 'notes', ref: 'note', title: name, body: 'Набор' },
    { op: 'create', area: 'notes', ref: 'other', title: 'Отдельный проект' },
  ])
  await openSection(page, app.origin, 'Заметки')
  await openNote(page, note!, name)
  // Время объединения управляемо. SSE и HTTP остаются настоящими.
  await page.clock.install()
  await page.clock.pauseAt(new Date(Date.now() + 2000))
  const requests = observeRequests(page)
  const reads = () => requests.filter(item => item.method() === 'GET' && path(item) === entriesPath)
  await seedEntries(page, app.origin, [{ op: 'update', id: other!, body: 'Стороннее изменение' }])
  await page.clock.runFor(500)
  expect(reads()).toHaveLength(0)
  for (let i = 1; i <= 10; i++) {
    await seedEntries(page, app.origin, [{ op: 'update', id: note!, expectedVersion: i, body: `Деталь ${i}` }])
  }
  await page.clock.runFor(500)
  await expect(body(page)).toHaveText('Деталь 10')
  await page.clock.runFor(500)
  expect(reads()).toHaveLength(1)
})

test('Открытая заметка обновляется после перезапуска сервера по тому же адресу', async ({ app, page }) => {
  const noteTitle = 'План расстановки рамок'
  const initial = 'Начать с малых рамок.'
  const missed = 'Начать со средних рамок.'
  const latest = 'Начать с больших рамок.'
  const changeContext = () => ({ pool: app.pool, clientId: randomUUID(), source: 'Тест перезапуска сервера' })
  const { entries } = await changeEntries([
    { op: 'create', area: 'notes', title: noteTitle, body: initial },
  ], changeContext())
  const { id, version } = entries[0]!
  const databaseUrl = app.pool.options.connectionString
  if (!databaseUrl) throw new Error('Временная БД создана без строки подключения')
  const port = Number(new URL(app.origin).port)
  if (!port || port === 3000) throw new Error('Для перезапуска нужен выделенный тестовый порт')

  await signIn(page, app)
  const requests = observeRequests(page)
  await openSection(page, app.origin, 'Заметки')
  await openNote(page, id, noteTitle)
  await expect(body(page)).toHaveText(initial)

  expect(await app.stop()).toMatchObject({ code: 0, signal: null })
  const afterStop = await changeEntries([
    { op: 'update', id, expectedVersion: version, body: missed },
  ], changeContext())
  await expect(body(page)).toHaveText(initial)

  const restarted = await startServer(databaseUrl, { port })
  try {
    expect(restarted.origin).toBe(app.origin)
    await expect(body(page)).toHaveText(missed)

    const written = await page.request.post(restarted.origin + entriesPath, {
      headers, data: { clientId: randomUUID(), commands: [
        { op: 'update', id, expectedVersion: afterStop.entries[0]!.version, body: latest },
      ] },
    })
    await expect(written).toBeOK()
    await expect(body(page)).toHaveText(latest)
    expect(requests.filter(request => request.resourceType() === 'document')).toHaveLength(1)
  }
  finally { await restarted.stop() }
})

test('Заметка, записанная из чата, появляется в уже открытом списке на другом экране', async ({ app, screens: { desktop, mobile } }) => {
  const noteTitle = 'Схема подсветки'
  const noteBody = 'Проверить лампы перед открытием.'
  const existing = 'Запасная витрина'
  const { note } = await seedEntries(desktop, app.origin, [{ op: 'create', area: 'notes', ref: 'note', title: existing }])
  const desktopRequests = observeRequests(desktop)
  await Promise.all([desktop, mobile].map(page => openSection(page, app.origin, 'Заметки')))
  await expect(row(desktop, note!)).toContainText(existing)
  const created = notebook(desktop).locator('[data-open-entry]')
    .filter({ has: desktop.getByText(noteTitle, { exact: true }) })
  await expect(created).toHaveCount(0)

  const chat = mobile.getByTestId('chat-pane')
  const input = chat.getByRole('textbox', { name: 'Сообщение', exact: true })
  await input.focus()
  await input.fill(`Запиши заметку «${noteTitle}»: ${noteBody}`)
  await input.press('Enter')
  const reply = chat.getByTestId('assistant-message')
  await expect(reply).toContainText('Записал схему подсветки.')
  await expect(reply.getByTestId('turn-outcome')).toBeVisible()
  await expect(created).toBeVisible()
  await created.press('Enter')
  await expect(title(desktop)).toHaveValue(noteTitle)
  await expect(body(desktop)).toHaveText(noteBody)
  expect(desktopRequests.filter(request => request.resourceType() === 'document')).toHaveLength(1)
})

test('Чужие изменения разделов, виджетов, целей и памяти видны в уже открытом окне', async ({ app, screens: { desktop, mobile } }) => {
  const post = async (endpoint: string, data: object) => {
    const response = await mobile.request.post(app.origin + '/api/' + endpoint, { headers, data: { clientId: randomUUID(), ...data } })
    await expect(response).toBeOK()
    return response.json()
  }
  await openSection(desktop, app.origin, 'Заметки')
  const { refs } = await post('plan', { commands: [
    { op: 'createSection', name: 'Пробный зал', ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Экспонаты', ref: 'c' },
    { op: 'addField', collectionId: '$c', name: 'Дата', type: 'date', ref: 'date' },
    { op: 'setEvent', collectionId: '$c', event: { dateFieldId: '$date' } },
  ] })
  await button(navigation(desktop), 'Пробный зал').click()
  const overview = desktop.getByTestId('section-overview')
  await expect(overview).toBeVisible()
  await post('widgets', { commands: [{
    op: 'create', sectionId: refs.s, title: 'Всего экспонатов', template: 'number',
    bindings: { value: { kind: 'query', key: 'total', query: { collectionId: refs.c, aggregates: [{ key: 'total', op: 'count' }] } } },
  }] })
  await expect(overview.getByText('Всего экспонатов', { exact: true })).toBeVisible()
  await post('plan', { commands: [{
    op: 'createGoal', name: 'Пополнение экспозиции', period: 'month', direction: 'atLeast', target: '4',
    query: { collectionId: refs.c, aggregate: 'count', filters: [] },
  }] })
  await expect(overview.getByTestId('goal-row')).toContainText('Пополнение экспозиции')
  await button(desktop, 'Профиль').click()
  const memory = desktop.getByTestId('notes-pane')
  await expect(memory.getByRole('heading', { name: 'Профиль' })).toBeVisible()
  const note = await post('notes', { note: { sectionId: null, title: 'Формулировки', text: 'Указывать название полностью.', enabled: true } })
  await memory.getByText('Формулировки', { exact: true }).click()
  await expect(memory).toContainText('Указывать название полностью.')
  await post('notes', { note: { id: note.id, expectedVersion: note.version, text: 'Допускаются сокращения.' } })
  await expect(memory).toContainText('Допускаются сокращения.')
})

test('Открытая таблица получает сохранённую строку, скрытый экран загружает её по возвращении', async ({ app, screens: { desktop, mobile } }) => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Мастерская', ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Материалы', ref: 'table' },
    { op: 'addField', collectionId: '$table', name: 'Название', type: 'text', ref: 'title' },
    { op: 'setTitleField', collectionId: '$table', fieldId: '$title' },
    { op: 'createRecord', collectionId: '$table', values: { $title: 'Бумага для эскизов' } },
  ], { pool: app.pool, clientId: randomUUID(), source: 'Тест обновления таблицы' })
  const { note } = await seedEntries(desktop, app.origin, [
    { op: 'create', area: 'notes', ref: 'note', title: 'Порядок обхода', body: 'Начать с дальнего зала.' },
  ])

  const desktopRequests = observeRequests(desktop)
  const mobileRequests = observeRequests(mobile)
  const record = (page: Page, name: string) => page.getByTestId('records').getByText(name, { exact: true })
  await Promise.all([desktop, mobile].map(async (page) => {
    await openSection(page, app.origin, 'Мастерская')
    await page.getByRole('tab', { name: 'Материалы', exact: true }).click()
    await expect(record(page, 'Бумага для эскизов')).toBeVisible()
  }))

  async function addRecord(name: string) {
    await button(desktop.getByTestId('section-data'), 'Добавить запись').click()
    const form = desktop.getByRole('dialog', { name: 'Добавить запись', exact: true })
    await form.getByLabel('Название', { exact: true }).fill(name)
    await button(form, 'Сохранить').click()
    await expect(record(desktop, name)).toBeVisible()
  }

  await addRecord('Цветной картон')
  await expect(record(mobile, 'Цветной картон')).toBeVisible()

  await mobile.evaluate(() => {
    Object.defineProperties(document, {
      visibilityState: { configurable: true, value: 'hidden' },
      hidden: { configurable: true, value: true },
    })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  const hiddenStart = mobileRequests.length
  await addRecord('Льняная лента')
  await expect(record(mobile, 'Льняная лента')).toHaveCount(0)
  const hiddenQueries = mobileRequests.slice(hiddenStart).filter(request =>
    path(request) === '/api/query' && request.postDataJSON()?.collectionId === refs.table)
  expect(hiddenQueries, 'Скрытый экран откладывает обновление открытой таблицы').toHaveLength(0)

  await mobile.evaluate(() => {
    Reflect.deleteProperty(document, 'visibilityState')
    Reflect.deleteProperty(document, 'hidden')
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await expect(record(mobile, 'Льняная лента')).toBeVisible()
  expect(mobileRequests.filter(request => request.resourceType() === 'document')).toHaveLength(1)

  await button(navigation(mobile), 'Заметки').click()
  await openNote(mobile, note!, 'Порядок обхода')
  const beforeNoteEdit = desktopRequests.length
  await saveEntry(mobile, () => updateBody(mobile, 'Начать с бокового зала.'))
  await expect(record(desktop, 'Льняная лента')).toBeVisible()
  const unrelatedQueries = desktopRequests.slice(beforeNoteEdit).filter(request => path(request) === '/api/query')
  expect(unrelatedQueries, 'Изменение заметки не обновляет открытую таблицу').toHaveLength(0)
})
