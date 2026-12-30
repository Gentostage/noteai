import { randomUUID } from 'node:crypto'
import type { Page, Request } from '@playwright/test'
import { applyPlan, changeEntries } from '../server/engine'
import { button, editNote, editor, entriesPath, entry, folder, headers, noteText as body, openNote, openNotebook, readEntry, status, title, writeEntries } from './entries'
import { expect, login, openApp, openChat, openJournal, openPanel, openSection, test } from './server'

type Workspace = { origin: string, password: string, otherPage(): Promise<Page> }

const eventsPath = '/api/events'
const notebook = (page: Page) => page.getByTestId('notebook')
const row = (page: Page, id: string) => entry(notebook(page), id)
const path = (request: Request) => new URL(request.url()).pathname

async function connected(page: Page, origin: string) {
  const events = page.waitForResponse(response => path(response.request()) === eventsPath && response.ok())
  await page.goto(origin)
  await events
}

async function pair(desktop: Page, app: Workspace, observe?: (mobile: Page) => void) {
  const mobile = await app.otherPage()
  observe?.(mobile)
  await login(mobile.request, app)
  await Promise.all([desktop, mobile].map(page => connected(page, app.origin)))
  return mobile
}

async function updateBody(page: Page, value: string) {
  await body(page).press('ControlOrMeta+a')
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

test('Заметка создаётся из панели и сохраняет текст без повторного чтения', async ({ app, page }) => {
  await openApp(page, app)
  const panel = await openPanel(page)
  await button(panel, 'Новая заметка').click()
  const name = panel.getByRole('textbox', { name: 'Название', exact: true })
  await expect(name).toBeFocused()
  await name.fill('Развеска работ')
  await name.press('Enter')
  await expect(title(page)).toHaveValue('Развеска работ')
  await expect(body(page)).toBeEditable()
  const requests = observeRequests(page)
  await saveEntry(page, () => updateBody(page, 'Сверить расположение эскизов.'))
  await expect(body(page)).toHaveText('Сверить расположение эскизов.')
  expect(requests.filter(item => item.method() === 'GET' && path(item) === entriesPath)).toHaveLength(0)
})

test('Переход в раздел до ответа Главной показывает новую таблицу', async ({ app, page }) => {
  await login(page.request, app)
  const plan = async (commands: object[]) => {
    const response = await page.request.post(app.origin + '/api/plan', { headers, data: { clientId: randomUUID(), commands } })
    expect(response.ok()).toBe(true)
    return (await response.json() as { refs: Record<string, string> }).refs
  }
  const { sheet } = await plan([
    { op: 'createSection', name: 'Мастерская', ref: 'workshop' },
    { op: 'createCollection', sectionId: '$workshop', name: 'Эскизы', ref: 'sketches' },
    { op: 'createSection', name: 'Архив', ref: 'sheet' },
  ])
  await connected(page, app.origin)
  await expect(page.getByTestId('home-page')).toBeVisible()
  // Каркас уже виден во время первого GET /home. Задерживаем только обновление
  // каталога, иначе первая загрузка прервётся ещё до появления раздела в панели.
  await expect(button(page.getByTestId('home-page'), 'Открыть раздел «Архив»')).toBeVisible()
  // Ответ с новой структурой не успевает прийти до перехода.
  const held = Promise.withResolvers<undefined>()
  await page.route('**/api/home*', async (route) => {
    held.resolve(undefined)
    await new Promise(resolve => page.once('close', resolve))
    await route.abort().catch(() => {})
  })
  await plan([{ op: 'createCollection', sectionId: sheet, name: 'Рамы' }, { op: 'createCollection', sectionId: sheet, name: 'Холсты' }])
  await held.promise
  await openSection(page, 'Архив')
  await expect(page.getByTestId('section-data').getByRole('tab', { name: 'Холсты', exact: true })).toBeVisible()
})

test('Серия изменений даёт одно чтение открытой записи, независимая запись его не вызывает', async ({ app, page }) => {
  await login(page.request, app)
  const name = 'Список деталей'
  const { refs: { note, other } } = await writeEntries(page.request, app.origin, [
    { op: 'create', area: 'notes', ref: 'note', title: name, body: 'Набор' },
    { op: 'create', area: 'notes', ref: 'other', title: 'Отдельный проект' },
  ])
  await connected(page, app.origin)
  await openNote(page, note!, name)
  // Время объединения управляемо. SSE и HTTP остаются настоящими.
  await page.clock.install()
  await page.clock.pauseAt(new Date(Date.now() + 2000))
  const requests = observeRequests(page)
  const reads = () => requests.filter(item => item.method() === 'GET' && path(item) === entriesPath)
  await writeEntries(page.request, app.origin, [{ op: 'update', id: other!, body: 'Стороннее изменение' }])
  await page.clock.runFor(500)
  expect(reads()).toHaveLength(0)
  for (let i = 1; i <= 10; i++) {
    await writeEntries(page.request, app.origin, [{ op: 'update', id: note!, expectedVersion: i, body: `Деталь ${i}` }])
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
  await login(page.request, app)
  const requests = observeRequests(page)
  await connected(page, app.origin)
  await openNote(page, id, noteTitle)
  await expect(body(page)).toHaveText(initial)

  expect(await app.stop()).toMatchObject({ code: 0, signal: null })
  const afterStop = await changeEntries([
    { op: 'update', id, expectedVersion: version, body: missed },
  ], changeContext())
  await expect(body(page)).toHaveText(initial)

  await app.restart()
  await expect(body(page)).toHaveText(missed)
  await writeEntries(page.request, app.origin, [
    { op: 'update', id, expectedVersion: afterStop.entries[0]!.version, body: latest },
  ])
  await expect(body(page)).toHaveText(latest)
  expect(requests.filter(request => request.resourceType() === 'document')).toHaveLength(1)
})

test.describe('Два окна рабочего пространства', { tag: '@desktop' }, () => {
  test('Открытая заметка и список обновляются на другом экране без лишних чтений', async ({ app, page: desktop }) => {
    await login(desktop.request, app)
    const noteTitle = 'План витрины'
    const addedText = 'Проверить крепления рамок.'
    const { refs: { note } } = await writeEntries(desktop.request, app.origin, [
      { op: 'create', area: 'notes', title: 'Список меток' },
      { op: 'create', area: 'notes', ref: 'note', title: noteTitle, body: 'Свериться со [[Список меток|списком меток]].' },
    ])

    const desktopRequests = observeRequests(desktop)
    let mobileRequests: Request[] = []
    const mobile = await pair(desktop, app, page => { mobileRequests = observeRequests(page) })
    await Promise.all([desktop, mobile].map(page => openNote(page, note!, noteTitle)))
    await expect(body(mobile).getByRole('link', { name: 'списком меток' })).toBeVisible()
    const desktopStart = desktopRequests.length
    const mobileStart = mobileRequests.length

    await editNote(desktop)
    await saveEntry(desktop, async () => {
      await body(desktop).press('ControlOrMeta+End')
      await desktop.keyboard.insertText(' ' + addedText)
    })
    await expect(body(mobile)).toContainText(addedText)
    await expect(body(mobile)).not.toBeEditable()
    await expect(body(mobile).getByRole('link', { name: 'списком меток' })).toBeVisible()
    expectOwnDetailNotRead(desktopRequests.slice(desktopStart), note!)

    await openNotebook(desktop)
    await expect(row(desktop, note!)).toContainText(noteTitle)
    const renamed = 'План северной витрины'
    const renameStart = mobileRequests.length
    await editNote(mobile)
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

  test('Создание, переименование и перенос папки обновляют список и путь в другом окне', async ({ app, page: desktop }) => {
    await login(desktop.request, app)
    const { refs: { destination } } = await writeEntries(desktop.request, app.origin, [
      { op: 'create', area: 'notes', ref: 'destination', folder: true, title: 'Архив выставок' },
    ])
    const desktopRequests = observeRequests(desktop)
    let mobileRequests: Request[] = []
    const mobile = await pair(desktop, app, page => { mobileRequests = observeRequests(page) })
    const desktopTree = await openNotebook(desktop)
    const mobileTree = await openNotebook(mobile)
    await expect(folder(desktopTree, destination!)).toBeVisible()
    await expect(folder(mobileTree, destination!)).toBeVisible()

    const panel = await openPanel(desktop)
    const name = panel.getByRole('textbox', { name: 'Название', exact: true })
    const createFolder = button(panel, 'Новая папка')
    await createFolder.click()
    await expect(name).toBeFocused()
    await name.fill('Развеска работ')
    await name.press('Enter')
    const branch = (tree: typeof desktopTree, label: string) => tree.getByRole('treeitem', { name: label, exact: true })
    const added = branch(desktopTree, 'Развеска работ')
    await expect(added).toBeVisible()
    await expect(createFolder).toBeFocused()
    const folderId = await added.getAttribute('data-folder-entry')
    expect(folderId).toBeTruthy()
    for (const tree of [desktopTree, mobileTree]) {
      const row = folder(tree, folderId!)
      await expect(row).toBeVisible()
      if (await row.getAttribute('aria-expanded') === 'false') await row.click()
      await expect(row).toHaveAttribute('aria-expanded', 'true')
    }
    const { refs: { note } } = await writeEntries(mobile.request, app.origin, [
      { op: 'create', ref: 'note', parentId: folderId!, title: 'Эскизы', body: 'Начать с пробных оттисков.' },
    ])
    await expect(row(desktop, note!)).toBeVisible()
    await openNote(mobile, note!, 'Эскизы')
    const trail = editor(mobile).getByRole('navigation', { name: 'Путь к заметке', exact: true })
    await expect(trail).toHaveText('Развеска работ')

    await button(panel, 'Меню: Развеска работ').click()
    await desktop.getByRole('menuitem', { name: 'Переименовать', exact: true }).click()
    await name.fill('Выставка работ')
    await name.press('Enter')
    await expect(branch(desktopTree, 'Выставка работ')).toBeVisible()
    await expect(row(desktop, note!)).toBeVisible()
    await expect(trail).toHaveText('Выставка работ')

    await button(panel, 'Меню: Выставка работ').click()
    await desktop.getByRole('menuitem', { name: 'Переместить', exact: true }).click()
    const picker = desktop.getByRole('dialog', { name: 'Куда переместить', exact: true })
    await picker.getByRole('searchbox', { name: 'Найти папку', exact: true }).fill('Архив')
    await button(picker, 'Архив выставок').click()
    await expect(picker).toBeHidden()
    const archive = folder(desktopTree, destination!)
    if (await archive.getAttribute('aria-expanded') === 'false') await archive.click()
    await expect(branch(desktopTree, 'Выставка работ')).toHaveAttribute('aria-level', '2')
    await expect(row(desktop, note!)).toBeVisible()
    await expect(trail).toHaveText('Архив выставок / Выставка работ')
    await expect(body(mobile)).toHaveText('Начать с пробных оттисков.')
    for (const requests of [desktopRequests, mobileRequests]) {
      expect(requests.filter(request => request.resourceType() === 'document')).toHaveLength(1)
      expect(requests.filter(request => path(request) === eventsPath)).toHaveLength(1)
    }
  })

  test('Открытый журнал обновляет один шаг при наборе в другом окне и отменяет его целиком', async ({ app, page: desktop }) => {
    await login(desktop.request, app)
    const name = 'Список работ'
    const { refs: { note } } = await writeEntries(desktop.request, app.origin, [
      { op: 'create', area: 'notes', ref: 'note', title: name, body: 'Оттиски' },
    ])
    const mobile = await pair(desktop, app)
    await openNote(mobile, note!, name)
    await editNote(mobile)
    await openJournal(desktop)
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

  test('После обрыва связи заметка догоняет правки, оба текста доступны при конфликте', async ({ app, page: desktop }) => {
    await login(desktop.request, app)
    const noteTitle = 'Опись инструментов'
    const original = 'Сверить состав набора.'
    const latest = 'Добавить щётку и лоток.'
    const local = 'Добавить короткую линейку.'
    const remote = 'Добавить щётку и два лотка.'
    const { refs: { note } } = await writeEntries(desktop.request, app.origin, [
      { op: 'create', area: 'notes', ref: 'note', title: noteTitle, body: original },
    ])
    let mobileRequests: Request[] = []
    const mobile = await pair(desktop, app, page => { mobileRequests = observeRequests(page) })
    await Promise.all([desktop, mobile].map(page => openNote(page, note!, noteTitle)))

    await editNote(desktop)
    app.allowApiFailure(entriesPath, 409)
    const offline = (value: boolean) => mobile.context().setOffline(value)
    await offline(true)
    try {
      await saveEntry(desktop, () => updateBody(desktop, latest))
      await expect(body(mobile)).toHaveText(original)
    }
    finally { await offline(false) }
    await expect(body(mobile)).toHaveText(latest)
    await editNote(mobile)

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
    await expect(body(mobile)).toBeEditable()
    await expect(body(mobile)).toHaveText(local)
    await expect(body(desktop)).toHaveText(local)
    expect(mobileRequests.filter(request => request.resourceType() === 'document')).toHaveLength(1)
  })

  test('Правка, пришедшая до ответа на автосохранение, не теряет продолжающийся набор', async ({ app, page: desktop }) => {
    await login(desktop.request, app)
    const name = 'Варианты оформления'
    const sent = 'Синий фон.'
    const local = 'Синий фон и ленты.'
    const remote = 'Зелёный фон.'
    const { refs: { note } } = await writeEntries(desktop.request, app.origin, [
      { op: 'create', area: 'notes', ref: 'note', title: name, body: 'Фон.' },
    ])
    const mobile = await pair(desktop, app)
    await Promise.all([desktop, mobile].map(page => openNote(page, note!, name)))
    await Promise.all([desktop, mobile].map(editNote))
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
    const response = await readEntry(mobile.request, app.origin, note!)
    expect(response.entry).toMatchObject({ version: 3, body: remote })
  })

  test('Заметка, записанная из чата, появляется в уже открытом списке на другом экране', async ({ app, page: desktop }) => {
    await login(desktop.request, app)
    const noteTitle = 'Схема подсветки'
    const noteBody = 'Проверить лампы перед открытием.'
    const existing = 'Запасная витрина'
    const { refs: { note } } = await writeEntries(desktop.request, app.origin, [{ op: 'create', area: 'notes', ref: 'note', title: existing }])
    const desktopRequests = observeRequests(desktop)
    const mobile = await pair(desktop, app)
    await openNotebook(desktop)
    await openNote(mobile, note!, existing)
    await expect(row(desktop, note!)).toContainText(existing)
    const created = notebook(desktop).locator('[data-open-entry]')
      .filter({ has: desktop.getByText(noteTitle, { exact: true }) })
    await expect(created).toHaveCount(0)

    await openChat(mobile)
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

  test('Чужие изменения разделов, виджетов, целей и памяти видны в уже открытом окне', async ({ app, page: desktop }) => {
    await login(desktop.request, app)
    const mobile = await pair(desktop, app)
    const post = async (endpoint: string, data: object) => {
      const response = await mobile.request.post(app.origin + '/api/' + endpoint, { headers, data: { clientId: randomUUID(), ...data } })
      await expect(response).toBeOK()
      return response.json()
    }
    const { refs } = await post('plan', { commands: [
      { op: 'createSection', name: 'Пробный зал', ref: 's' },
      { op: 'createCollection', sectionId: '$s', name: 'Экспонаты', ref: 'c' },
      { op: 'addField', collectionId: '$c', name: 'Дата', type: 'date', ref: 'date' },
      { op: 'setEvent', collectionId: '$c', event: { dateFieldId: '$date' } },
    ] })
    await openSection(desktop, 'Пробный зал')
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
    await button(await openPanel(desktop), 'Профиль').click()
    const memory = desktop.getByTestId('notes-pane')
    await expect(desktop.getByRole('heading', { name: 'Профиль', level: 1 })).toBeVisible()
    const note = await post('notes', { note: { sectionId: null, title: 'Формулировки', text: 'Указывать название полностью.', enabled: true } })
    await memory.getByText('Формулировки', { exact: true }).click()
    await expect(memory).toContainText('Указывать название полностью.')
    await post('notes', { note: { id: note.id, expectedVersion: note.version, text: 'Допускаются сокращения.' } })
    await expect(memory).toContainText('Допускаются сокращения.')
  })

  test('Открытая таблица получает сохранённую строку, скрытый экран загружает её по возвращении', async ({ app, page: desktop }) => {
    await login(desktop.request, app)
    const { refs } = await applyPlan([
      { op: 'createSection', name: 'Мастерская', ref: 'section' },
      { op: 'createCollection', sectionId: '$section', name: 'Материалы', ref: 'table' },
      { op: 'addField', collectionId: '$table', name: 'Название', type: 'text', ref: 'title' },
      { op: 'setTitleField', collectionId: '$table', fieldId: '$title' },
      { op: 'createRecord', collectionId: '$table', values: { $title: 'Бумага для эскизов' } },
    ], { pool: app.pool, clientId: randomUUID(), source: 'Тест обновления таблицы' })
    const { refs: { note } } = await writeEntries(desktop.request, app.origin, [
      { op: 'create', area: 'notes', ref: 'note', title: 'Порядок обхода', body: 'Начать с дальнего зала.' },
    ])

    const desktopRequests = observeRequests(desktop)
    let mobileRequests: Request[] = []
    const mobile = await pair(desktop, app, page => { mobileRequests = observeRequests(page) })
    const record = (page: Page, name: string) => page.getByTestId('records').getByText(name, { exact: true })
    await Promise.all([desktop, mobile].map(async (page) => {
      await openSection(page, 'Мастерская')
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

    await openNote(mobile, note!, 'Порядок обхода')
    await editNote(mobile)
    const beforeNoteEdit = desktopRequests.length
    await saveEntry(mobile, () => updateBody(mobile, 'Начать с бокового зала.'))
    await expect(record(desktop, 'Льняная лента')).toBeVisible()
    const unrelatedQueries = desktopRequests.slice(beforeNoteEdit).filter(request => path(request) === '/api/query')
    expect(unrelatedQueries, 'Изменение заметки не обновляет открытую таблицу').toHaveLength(0)
  })
})
