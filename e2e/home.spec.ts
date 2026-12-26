import { randomUUID } from 'node:crypto'
import type { Locator, Page } from '@playwright/test'
import type { Pool } from 'pg'
import type { Command } from '../shared/commands'
import { applyPlan, changeWidgets, homeReader, listWidgets, runQuery } from '../server/engine'
import { heldPhrase, heldReply } from './chat-scenario'
import { expect, test } from './server'

const timeZone = 'Europe/Moscow'
const now = new Date('2026-12-26T09:00:00Z')
const rub = (amount: string) => ({ amount, currency: 'RUB' })
const distantName = 'Подтверждение длинного маршрута по северному побережью'
const darkClass = /(?:^|\s)dark(?:\s|$)/

function context(pool: Pool) {
  return { pool, timeZone, now, clientId: randomUUID(), source: 'Пример Главной' }
}

async function signIn(page: Page, app: { origin: string, password: string, pool: Pool }, serverTime = () => now) {
  const home = homeReader(app.pool, timeZone)
  await page.route(app.origin + '/api/home*', async route => route.fulfill({ json: await home(serverTime()) }))
  await page.route(app.origin + '/api/query', async route => route.fulfill({
    json: await runQuery(route.request().postDataJSON(), { pool: app.pool, timeZone, now: serverTime() }),
  }))
  await page.goto(app.origin)
  await page.getByLabel('Пароль', { exact: true }).fill(app.password)
  await page.getByRole('button', { name: 'Войти', exact: true }).click()
}

function screenshot(page: Page, project: string) {
  return async (name: string) => {
    await page.evaluate(async () => { await document.fonts.ready })
    await page.screenshot({ path: `.data/screenshots/home/${project}/${name}.png`, animations: 'disabled', caret: 'hide' })
  }
}

async function selectTheme(page: Page, theme: 'light' | 'dark') {
  const html = page.locator('html')
  if (await html.evaluate(node => node.classList.contains('dark')) !== (theme === 'dark')) {
    await page.getByRole('button', { name: 'Настройки', exact: true }).click()
    await page.getByRole('menuitem', { name: theme === 'dark' ? 'Тёмная тема' : 'Светлая тема', exact: true }).click()
  }
  if (theme === 'dark') await expect(html).toHaveClass(darkClass)
  else await expect(html).not.toHaveClass(darkClass)
}

function expectNoPageOverflow(page: Page) {
  return expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
}

function expectTextFitsRow(label: Locator) {
  return expect.poll(() => label.evaluate((node) => {
    const row = node.closest('[data-testid="home-upcoming-item"]')!.getBoundingClientRect()
    const text = document.createRange()
    text.selectNodeContents(node)
    return [...text.getClientRects()].every(fragment => fragment.left >= row.left - 1 && fragment.right <= row.right + 1)
  })).toBe(true)
}

function namedTable(section: string, ref: string, name: string): Command[] {
  return [
    { op: 'createCollection', sectionId: section, name, ref },
    { op: 'addField', collectionId: `$${ref}`, name: 'Название', type: 'text', ref: `${ref}Title` },
    { op: 'setTitleField', collectionId: `$${ref}`, fieldId: `$${ref}Title` },
  ]
}

function numberWidget(sectionId: string, title: string, collectionId: string, fieldId: string, timeline?: 'future') {
  return {
    op: 'create', sectionId, title, template: 'number', bindings: {
      value: { kind: 'query', query: { collectionId, timeline, aggregates: [{ key: 'total', op: 'sum', field: { fieldId } }] } },
    },
  }
}

async function seedSingleSection(pool: Pool) {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Мастерская', ref: 'section' },
    ...namedTable('$section', 'materials', 'Материалы'),
    { op: 'addField', collectionId: '$materials', name: 'Цена', type: 'money', ref: 'price' },
    { op: 'createRecord', collectionId: '$materials', values: { $materialsTitle: 'Фанера', $price: rub('890') } },
  ], context(pool))
  await changeWidgets(['Материалы на складе', 'Затраты', 'История закупок'].map(title =>
    numberWidget(refs.section!, title, refs.materials!, refs.price!)), context(pool))
  return refs.section!
}

async function seedSections(pool: Pool) {
  const past = Array.from({ length: 31 }, (_, i): Command => ({
    op: 'createRecord', collectionId: '$travel', values: {
      $travelTitle: `Дневник поездок ${i + 1}`, $travelDate: '2026-12-22', $travelAmount: rub('90'),
    },
  }))
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Финансы', ref: 'finance' },
    { op: 'createSection', name: 'Зал', ref: 'gym' },
    { op: 'createSection', name: 'Поездки и дальние маршруты', ref: 'trip' },
    ...namedTable('$finance', 'financeRecords', 'Операции'),
    { op: 'addField', collectionId: '$financeRecords', name: 'Дата', type: 'date', ref: 'financeDate' },
    { op: 'addField', collectionId: '$financeRecords', name: 'Сумма', type: 'money', ref: 'financeAmount' },
    ...namedTable('$finance', 'dues', 'Обязательства'),
    { op: 'addField', collectionId: '$financeRecords', name: 'Обязательство', type: 'link', targetCollectionId: '$dues', ref: 'dueLink' },
    { op: 'addField', collectionId: '$dues', name: 'Дата', type: 'date', ref: 'dueDate' },
    { op: 'addField', collectionId: '$dues', name: 'Сумма', type: 'money', ref: 'dueAmount' },
    { op: 'setEvent', collectionId: '$financeRecords', event: { dateFieldId: '$financeDate', valueFieldId: '$financeAmount' } },
    { op: 'setEvent', collectionId: '$dues', event: { dateFieldId: '$dueDate', valueFieldId: '$dueAmount', obligation: {
      linkFieldId: '$dueLink', direction: 'negative',
    } } },
    ...namedTable('$gym', 'sessions', 'Тренировки'),
    { op: 'addField', collectionId: '$sessions', name: 'Когда', type: 'datetime', ref: 'sessionDate' },
    { op: 'addField', collectionId: '$sessions', name: 'Подходов', type: 'integer', ref: 'sets' },
    { op: 'setEvent', collectionId: '$sessions', event: { dateFieldId: '$sessionDate' } },
    ...namedTable('$trip', 'travel', 'Маршруты'),
    { op: 'addField', collectionId: '$travel', name: 'Дата', type: 'date', ref: 'travelDate' },
    { op: 'addField', collectionId: '$travel', name: 'Стоимость', type: 'money', ref: 'travelAmount' },
    { op: 'setEvent', collectionId: '$travel', event: { dateFieldId: '$travelDate', valueFieldId: '$travelAmount' } },
    { op: 'createRecord', collectionId: '$financeRecords', values: { $financeRecordsTitle: 'Обед', $financeDate: '2026-12-26', $financeAmount: rub('-450') } },
    { op: 'createRecord', collectionId: '$sessions', values: { $sessionsTitle: 'Жим лёжа', $sessionDate: '2026-12-23T18:00:00+03:00', $sets: 4 } },
    { op: 'createRecord', collectionId: '$dues', ref: 'overdue', values: { $duesTitle: 'Взнос за воду', $dueDate: '2026-12-24', $dueAmount: rub('1200') } },
    { op: 'createRecord', collectionId: '$sessions', ref: 'session', values: { $sessionsTitle: 'Тренировка', $sessionDate: '2026-12-26T19:00:00+03:00', $sets: 5 } },
    { op: 'createRecord', collectionId: '$travel', ref: 'tickets', values: { $travelTitle: 'Билеты', $travelDate: '2026-12-27', $travelAmount: rub('2800') } },
    { op: 'createRecord', collectionId: '$dues', ref: 'mortgage', values: { $duesTitle: 'Платёж за квартиру', $dueDate: '2026-12-28', $dueAmount: rub('38729') } },
    { op: 'createRecord', collectionId: '$sessions', ref: 'technique', values: { $sessionsTitle: 'Техника', $sessionDate: '2026-12-29T19:00:00+03:00', $sets: 3 } },
    { op: 'createRecord', collectionId: '$dues', ref: 'parking', values: { $duesTitle: 'Платёж за парковку', $dueDate: '2026-12-30', $dueAmount: rub('8365.42') } },
    { op: 'createRecord', collectionId: '$travel', ref: 'distant', values: { $travelTitle: distantName, $travelDate: '2026-12-31', $travelAmount: rub('12345678.90') } },
    ...past,
  ], context(pool))
  await changeWidgets([
    { ...numberWidget(refs.finance!, 'Сумма операций', refs.financeRecords!, refs.financeAmount!),
      template: 'card', style: { background: 'blue', pattern: 'waves' } },
    numberWidget(refs.finance!, 'Плановые платежи', refs.dues!, refs.dueAmount!, 'future'),
    { ...numberWidget(refs.gym!, 'Подходы', refs.sessions!, refs.sets!),
      template: 'card', style: { background: 'green', pattern: 'none' } },
    { op: 'create', sectionId: refs.gym, title: 'Тренировок за месяц', template: 'number', bindings: {
      value: { kind: 'query', query: { collectionId: refs.sessions, timeline: 'current',
        filters: [{ field: { fieldId: refs.sessionDate }, op: 'inDateRange', value: { kind: 'thisMonth' } }],
        aggregates: [{ key: 'total', op: 'count' }] } },
    } },
    numberWidget(refs.trip!, 'Стоимость маршрутов', refs.travel!, refs.travelAmount!),
  ], context(pool))
  const [financeWidgets, gymWidgets] = await Promise.all([
    listWidgets({ ...context(pool), sectionId: refs.finance! }), listWidgets({ ...context(pool), sectionId: refs.gym! }),
  ])
  await changeWidgets([financeWidgets[0]!, gymWidgets[0]!].map(widget => ({
    op: 'pin', sectionId: widget.sectionId, widgetId: widget.id, expectedVersion: widget.version, pinned: true,
  })), context(pool))
  return refs
}

test('у пустой Главной пример открывает чат и заполняет черновик', async ({ app, page }, testInfo) => {
  await signIn(page, app)
  const home = page.getByTestId('home-page')
  const messages = page.getByTestId('chat-messages')
  const example = home.getByRole('button', { name: 'Создай раздел „Проекты“', exact: true })
  const input = page.getByRole('textbox', { name: 'Сообщение', exact: true })
  await expect(home.getByText('Раздел можно создать в чате. Например,', { exact: false })).toBeVisible()
  await expect(home.getByTestId('home-section')).toHaveCount(0)
  await expect(home.getByRole('heading')).toHaveCount(0)
  await expect(messages).toBeHidden()
  await screenshot(page, testInfo.project.name)('empty')
  await example.press('Enter')
  await expect(messages).toBeVisible()
  await expect(input).toHaveValue('Создай раздел „Проекты“')
  await expect(input).toBeFocused()
  await expect(page.getByTestId('user-message')).toHaveCount(0)
  await input.fill(heldPhrase)
  await input.press('Enter')
  await app.draft
  const notice = page.getByTestId('composer').getByRole('status')
  try {
    await page.getByRole('button', { name: 'Закрыть', exact: true }).press('Enter')
    await expect(messages).toBeHidden()
    await expect(notice).toHaveText('Ассистент отвечает…')
  }
  finally { await app.completeResponse() }
  await expect(notice).toHaveText('Есть ответ')
  await input.click()
  await expect(notice).toBeHidden()
  await expect(messages).toContainText(heldReply)
})

test('Главная показывает первые два виджета раздела без закреплений', async ({ app, page }, testInfo) => {
  const sectionId = await seedSingleSection(app.pool)
  await signIn(page, app)
  const sections = page.getByTestId('home-section')
  await expect(sections).toHaveCount(1)
  await expect(sections.first()).toHaveAttribute('data-section-id', sectionId)
  const widgets = sections.first().getByTestId('widget')
  await expect(widgets).toHaveCount(2)
  await expect(widgets.nth(0)).toHaveAttribute('aria-label', 'Материалы на складе')
  await expect(widgets.nth(1)).toHaveAttribute('aria-label', 'Затраты')
  await expect(widgets.nth(0).getByText('890 ₽', { exact: true })).toBeVisible()
  await expect(sections.first().getByTestId('home-latest')).toContainText('Фанера')
  await screenshot(page, testInfo.project.name)('one-section')
  await sections.first().getByRole('button', { name: 'Открыть раздел «Мастерская»', exact: true }).press('Enter')
  await expect(page.getByTestId('section-data').getByRole('heading', { name: 'Мастерская', exact: true })).toBeVisible()
})

test('в полночь меняет день, переносит событие из ближайших в последние и сохраняет раздел без виджетов', async ({ app, page }) => {
  await applyPlan([
    { op: 'createSection', name: 'Черновики' },
    { op: 'createSection', name: 'Учёба', ref: 's' },
    ...namedTable('$s', 'tasks', 'Работы'),
    { op: 'addField', collectionId: '$tasks', type: 'date', name: 'День', ref: 'day' },
    { op: 'setEvent', collectionId: '$tasks', event: { dateFieldId: '$day' } },
    { op: 'createRecord', collectionId: '$tasks', values: { $tasksTitle: 'Рисунок', $day: '2026-12-27' } },
  ], context(app.pool))
  let time = new Date('2026-12-26T20:59:58Z')
  await signIn(page, app, () => time)
  const home = page.getByTestId('home-page')
  const first = home.getByTestId('home-section').first()
  await expect(home.getByRole('heading', { level: 1 })).toHaveText('Суббота, 26 декабря')
  await expect(first).toHaveText('Черновики')
  await expect(first.getByTestId('widget')).toHaveCount(0)
  await expect(home.getByTestId('home-upcoming-item')).toContainText('Рисунок')
  await expect(home.getByTestId('home-latest')).toHaveCount(0)
  time = new Date('2026-12-26T21:00:00Z')
  await expect(home.getByRole('heading', { level: 1 })).toHaveText('Воскресенье, 27 декабря')
  await expect(home.getByTestId('home-upcoming')).toHaveCount(0)
  await expect(home.getByTestId('home-latest')).toContainText('Рисунок')
})

test('Главная собирает ближайшее и виджеты, открывает запись и сохраняет черновик чата', async ({ app, page, isMobile }, testInfo) => {
  const refs = await seedSections(app.pool)
  const firstPage = await runQuery({ collectionId: refs.travel, orderBy: [{ key: 'createdAt', direction: 'desc' }], limit: 30 }, context(app.pool))
  expect(firstPage.rows.map(row => row.id)).not.toContain(refs.distant)
  const home = page.getByTestId('home-page')
  const nav = page.getByRole('navigation', { name: 'Разделы', exact: true })
  const homeButton = nav.getByRole('button', { name: 'Главная', exact: true })
  const section = (id: string) => home.getByTestId('home-section').and(page.locator(`[data-section-id="${id}"]`))
  const upcoming = home.getByTestId('home-upcoming')
  const upcomingRows = upcoming.getByTestId('home-upcoming-item')
  const item = (id: string) => upcomingRows.and(page.locator(`[data-record-id="${id}"]`))
  const widget = (root: Locator, title: string) => root.getByRole('article', { name: title, exact: true })
  const messages = page.getByTestId('chat-messages')
  const input = page.getByRole('textbox', { name: 'Сообщение', exact: true })
  const capture = screenshot(page, testInfo.project.name)
  const dataRequests: string[] = []
  page.on('request', request => {
    const path = new URL(request.url()).pathname
    if (['/api/home', '/api/catalog', '/api/overview', '/api/query'].includes(path)) dataRequests.push(path)
  })
  await signIn(page, app)
  await expect(home).toBeVisible()
  await expect(home.getByRole('heading', { name: /суббота,? 26 декабря/i })).toBeVisible()
  await expect(homeButton).toHaveAttribute('aria-current', 'page')
  await expect(nav.getByRole('button').first()).toHaveAccessibleName('Главная')
  await expect(page.getByTestId('pinned-widgets')).toHaveCount(0)
  await expect(messages).toBeHidden()
  await expect(home.getByTestId('home-section')).toHaveCount(3)
  await expect(section(refs.finance!).getByTestId('home-latest')).toContainText('Обед')
  await expect(section(refs.finance!).getByTestId('widget')).toHaveCount(1)
  await expect(widget(section(refs.finance!), 'Сумма операций')).toContainText('−450 ₽')
  await expect(widget(section(refs.gym!), 'Подходы')).toBeVisible()
  await expect(widget(section(refs.trip!), 'Стоимость маршрутов')).toBeVisible()
  await expect(home.getByTestId('widget-menu')).toHaveCount(0)
  await expect(upcomingRows).toHaveCount(5)
  await expect(item(refs.overdue!)).toContainText(/просрочено/i)
  await expect(item(refs.session!)).toContainText('19:00')
  await expect(item(refs.session!)).toContainText(/Тренировка\s*5/)
  expect(dataRequests).toEqual(['/api/home'])
  await expectNoPageOverflow(page)
  for (const theme of ['light', 'dark'] as const) {
    await selectTheme(page, theme)
    await capture(`overview-${theme}`)
  }

  const more = upcoming.getByRole('button', { name: 'Ещё 2', exact: true })
  await more.press('Enter')
  await expect(upcomingRows).toHaveCount(7)
  expect(await upcomingRows.evaluateAll(rows => rows.map(row => row.getAttribute('data-record-id'))))
    .toEqual([refs.overdue, refs.session, refs.tickets, refs.mortgage, refs.technique, refs.parking, refs.distant])
  const distant = item(refs.distant!)
  const distantLabel = distant.getByText(distantName, { exact: true })
  const distantAmount = distant.getByText('12 345 678,9 ₽', { exact: true })
  await expect(distantLabel).toBeVisible()
  await expect(distantAmount).toBeVisible()
  await expectTextFitsRow(distantLabel)
  await expectTextFitsRow(distantAmount)
  await expectNoPageOverflow(page)
  await capture('expanded-dark')
  const exactRecord = page.waitForRequest(request => request.url() === app.origin + '/api/query'
    && request.postDataJSON()?.recordIds?.includes(refs.distant))
  await distant.press('Enter')
  expect((await exactRecord).postDataJSON()).toMatchObject({ collectionId: refs.travel, recordIds: [refs.distant] })
  const modal = page.getByRole('dialog', { name: 'Изменить запись', exact: true })
  await expect(modal.getByLabel('Название', { exact: true })).toHaveValue(distantName)
  await expect(modal.getByLabel('Стоимость', { exact: true })).toHaveValue(/^12345678[.,]90?$/)
  await page.keyboard.press('Escape')
  await expect(modal).toBeHidden()
  await expect(page.getByRole('button', { name: 'Добавить запись', exact: true })).toBeFocused()

  await homeButton.click()
  await widget(section(refs.finance!), 'Сумма операций').getByTestId('widget-open').press('Enter')
  await expect(page.getByTestId('section-data').getByRole('heading', { name: 'Финансы', exact: true })).toBeVisible()
  await expect(page.getByTestId('records')).toContainText('Обед')
  await homeButton.click()
  await expect(messages).toBeHidden()
  await input.focus()
  await expect(messages).toBeVisible()
  await expect(input).toBeFocused()
  const pane = await page.getByTestId('chat-pane').boundingBox()
  const viewport = page.viewportSize()!
  expect(pane).not.toBeNull()
  if (isMobile) {
    expect(pane!.width).toBeGreaterThanOrEqual(viewport.width - 1)
    expect(pane!.height).toBeGreaterThanOrEqual(viewport.height - 1)
  } else {
    expect(pane!.x).toBeGreaterThan(viewport.width / 3)
    expect(pane!.x + pane!.width).toBeGreaterThanOrEqual(viewport.width - 1)
  }
  await input.fill('Черновик о будущей поездке')
  await capture('chat-dark')
  if (isMobile) await page.goBack()
  else await page.getByRole('button', { name: 'Закрыть', exact: true }).press('Enter')
  await expect(home).toBeVisible()
  await expect(messages).toBeHidden()
  const composer = page.getByTestId('composer')
  await expect.poll(() => composer.evaluate(node => node.contains(document.activeElement))).toBe(true)
  await input.click()
  await expect(messages).toBeVisible()
  await expect(input).toHaveValue('Черновик о будущей поездке')

  await applyPlan([{ op: 'setSectionHome', sectionId: refs.trip, hidden: true }], context(app.pool))
  await page.reload()
  await expect(home.getByTestId('home-section')).toHaveCount(2)
  await expect(nav.getByRole('button', { name: 'Поездки и дальние маршруты', exact: true })).toBeVisible()
  await expect(section(refs.trip!)).toHaveCount(0)
  await expect(item(refs.tickets!)).toBeVisible()
  await upcoming.getByRole('button', { name: 'Ещё 2', exact: true }).press('Enter')
  await expect(distant).toBeVisible()

  // Событие от другой вкладки обновляет Главную, а возвращение догружает
  // изменения, сделанные во время отсутствия соединения с потоком.
  const saved = await page.request.post(app.origin + '/api/plan', { headers: { 'X-NoteAI': '1' }, data: {
    clientId: randomUUID(), commands: [
      { op: 'deleteRecord', collectionId: refs.dues, recordId: refs.overdue },
      { op: 'deleteRecord', collectionId: refs.sessions, recordId: refs.technique },
      { op: 'deleteRecord', collectionId: refs.travel, recordId: refs.distant },
      { op: 'deleteRecord', collectionId: refs.travel, recordId: refs.tickets },
    ],
  } })
  await expect(saved).toBeOK()
  await expect(upcomingRows).toHaveCount(3)
  const widgets = await Promise.all([refs.finance!, refs.gym!].map(sectionId => listWidgets({ ...context(app.pool), sectionId })))
  await changeWidgets(widgets.map(([, card]) => ({
    op: 'pin', sectionId: card!.sectionId, widgetId: card!.id, expectedVersion: card!.version, pinned: true,
  })), context(app.pool))
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  await expect(home.getByTestId('widget')).toHaveCount(4)
  await expect(widget(section(refs.finance!), 'Плановые платежи')).toContainText('47 094,42 ₽')
  await expect(widget(section(refs.gym!), 'Тренировок за месяц')).toContainText('1')
  await selectTheme(page, 'light')
  await home.evaluate(element => { element.scrollTop = 0 })
  await capture('summary-light')
  const last = home.getByTestId('widget-open').last()
  await last.focus()
  await page.keyboard.press('Shift+Tab')
  await page.keyboard.press('Tab')
  await expect(last).toBeFocused()
  await expect(last).toHaveCSS('outline-style', 'solid')
  await expect.poll(async () => {
    const [bounds, bottom] = await Promise.all([last.boundingBox(), composer.boundingBox()])
    return !!bounds && !!bottom && bounds.y + bounds.height <= bottom.y + 1
  }).toBe(true)
  await capture('last-widget-focus')
})
