import { randomUUID } from 'node:crypto'
import { today } from '@internationalized/date'
import type { Locator, Page } from '@playwright/test'
import type { Pool } from 'pg'
import { applyPlan, changeWidgets } from '../server/engine'
import { closeChat, expect, openApp, openChat, openSection, test } from './server'
import { holdWidget, openWidgetMenu } from './ui-assertions'
import { gymCard, gymWidgetPhrase, gymWidgetReply } from './widget-scenario'

const rubles = { amount: '9007199254740993.19', currency: 'RUB' }
const dollars = { amount: '12345678901234567.89', currency: 'USD' }
const originalRubles = '9 007 199 254 740 993,19 ₽'
const changedRubles = '9 007 199 254 740 994,19 ₽'
const displayedDollars = '12 345 678 901 234 567,89 $'
const mainCard = 'Основная карта'
const dollarCard = 'Долларовый счёт'
const personalList = 'Личные операции'
const personalTotals = 'Суммы личных операций'

async function seedWidgets(pool: Pool) {
  const context = () => ({ pool, clientId: randomUUID(), source: 'Тест обзора и виджетов' })
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Финансы', ref: 'finance' },
    { op: 'createCollection', sectionId: '$finance', name: 'Операции', ref: 'operations' },
    { op: 'addField', collectionId: '$operations', name: 'Название', type: 'text', ref: 'title' },
    { op: 'setTitleField', collectionId: '$operations', fieldId: '$title' },
    { op: 'addField', collectionId: '$operations', name: 'Сумма', type: 'money', ref: 'amount' },
    { op: 'addField', collectionId: '$operations', name: 'Категория', type: 'text', ref: 'category' },
    { op: 'createRecord', collectionId: '$operations', ref: 'rub',
      values: { $title: 'Пополнение', $category: 'Личные', $amount: rubles } },
    { op: 'createRecord', collectionId: '$operations', ref: 'usd',
      values: { $title: 'Обмен', $category: 'Личные', $amount: dollars } },
    { op: 'createRecord', collectionId: '$operations',
      values: { $title: 'Командировка', $category: 'Рабочие', $amount: { amount: '15000', currency: 'RUB' } } },
    { op: 'createSection', name: 'Зал', ref: 'gym' },
    { op: 'createCollection', sectionId: '$gym', name: 'Абонементы', ref: 'passes' },
    { op: 'addField', collectionId: '$passes', name: 'Осталось', type: 'integer', unit: 'занятий', ref: 'left' },
    { op: 'createRecord', collectionId: '$passes', values: { $left: 5 } },
  ], context())
  const record = (collectionId: string, recordId: string, fieldId: string) => ({ kind: 'record', collectionId, recordId, fieldId })
  const personalOperations = {
    collectionId: refs.operations,
    filters: [{ field: { fieldId: refs.category }, op: 'eq', value: 'Личные' }],
  }
  await changeWidgets([
    {
      op: 'create', sectionId: refs.finance, title: mainCard, template: 'card',
      bindings: { value: record(refs.operations!, refs.rub!, refs.amount!) },
      style: { background: 'blue', pattern: 'waves', size: 'medium' },
    },
    {
      op: 'create', sectionId: refs.finance, title: dollarCard, template: 'card',
      bindings: { value: record(refs.operations!, refs.usd!, refs.amount!) },
      style: { background: 'ink', size: 'medium' },
    },
    {
      op: 'create', sectionId: refs.finance, title: personalList, template: 'list',
      bindings: { data: { kind: 'query', query: {
        ...personalOperations,
        select: [{ key: 'name', field: { fieldId: refs.title } }, { key: 'value', field: { fieldId: refs.amount } }],
        orderBy: [{ key: 'name', direction: 'asc' }],
      } } },
      style: { size: 'full' },
    },
    {
      op: 'create', sectionId: refs.finance, title: personalTotals, template: 'number',
      bindings: { value: { kind: 'query', key: 'total', query: {
        ...personalOperations,
        aggregates: [{ key: 'total', op: 'sum', field: { fieldId: refs.amount } }],
      } } },
      style: { size: 'wide' },
    },
  ], context())
}

async function dragWidget(page: Page, handle: Locator, destination: Locator, touch: boolean) {
  await handle.scrollIntoViewIfNeeded()
  const start = await handle.boundingBox()
  const end = await destination.boundingBox()
  if (!start || !end) throw new Error('Виджет для перетаскивания отсутствует')
  const source = { x: start.x + start.width / 2, y: start.y + start.height / 2 }
  const target = { x: end.x + end.width / 2, y: end.y + end.height / 4 }
  if (!touch) {
    await page.mouse.move(source.x, source.y)
    await page.mouse.down()
    await page.mouse.move(target.x, target.y, { steps: 12 })
    await page.mouse.up()
    return
  }
  const session = await page.context().newCDPSession(page)
  try {
    await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [source] })
    for (let step = 1; step <= 12; step++) {
      const x = source.x + (target.x - source.x) * step / 12
      const y = source.y + (target.y - source.y) * step / 12
      await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y }] })
    }
    await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  }
  finally { await session.detach() }
}

function expectAmount(card: Locator, amount: string) {
  return expect(card.getByText(amount, { exact: true })).toBeVisible()
}

test('Виджет открывает отфильтрованные записи и пересчитывается после правки', async ({ app, page, isMobile }) => {
  await seedWidgets(app.pool)
  await openApp(page, app)
  await openSection(page, 'Финансы')
  const tab = (name: string) => page.getByRole('tab', { name, exact: true })
  const overview = page.getByTestId('section-overview')
  const widgets = overview.getByRole('article')
  const card = (name: string) => overview.getByRole('article', { name, exact: true })
  const primary = card(mainCard)
  const foreign = card(dollarCard)
  const personal = card(personalList)
  const totals = card(personalTotals)
  const records = page.getByTestId('records')
  const entries = isMobile
    ? records.getByTestId('record')
    : records.getByRole('row').filter({ has: page.getByTestId('record-actions') })
  const source = records.getByTestId('table-source-chip')
  const openSource = (target: Locator) => target.getByTestId('widget-open').click()

  await expect(tab('Обзор')).toHaveAttribute('aria-selected', 'true')
  await expect(widgets).toHaveCount(4)
  await expectAmount(primary, originalRubles)
  await expectAmount(foreign, displayedDollars)
  await expectAmount(totals, originalRubles)
  await expectAmount(totals, displayedDollars)
  const personalEntries = personal.getByRole('listitem')
  await expect(personalEntries).toHaveText([/Обмен/, /Пополнение/])

  await openSource(primary)
  await expect(tab('Операции')).toHaveAttribute('aria-selected', 'true')
  await expect(source).toHaveText(`Из карточки «${mainCard}»`)
  await expect(entries).toHaveCount(1)
  await expect(entries.getByText('Пополнение', { exact: true })).toBeVisible()
  await tab('Обзор').click()

  await openSource(personal)
  await expect(source).toHaveText(`Из карточки «${personalList}»`)
  await expect(entries).toHaveCount(2)
  await expect(entries.getByText('Обмен', { exact: true })).toBeVisible()
  await entries.getByText('Пополнение', { exact: true }).click()
  const form = page.getByRole('dialog', { name: 'Изменить запись', exact: true })
  const amount = form.getByLabel('Сумма', { exact: true })
  await expect(amount).toHaveValue(rubles.amount)
  await amount.fill('9007199254740994,19')
  await form.getByRole('button', { name: 'Сохранить', exact: true }).click()
  await expect(form).toBeHidden()
  await expect(entries).toHaveCount(2)
  await source.getByRole('button', { name: `Убрать источник «${personalList}»`, exact: true }).click()
  await expect(source).toBeHidden()
  await expect(entries).toHaveCount(3)
  await expect(entries.getByText('Командировка', { exact: true })).toBeVisible()

  await tab('Обзор').click()
  await expectAmount(primary, changedRubles)
  await expectAmount(personal, changedRubles)
  await expectAmount(totals, changedRubles)
  await expectAmount(totals, displayedDollars)
})

test('Размер и порядок карточек сохраняются, закрепление управляет Главной', async ({ app, page, isMobile }) => {
  await seedWidgets(app.pool)
  await openApp(page, app)
  await openSection(page, 'Финансы')
  const tab = (name: string) => page.getByRole('tab', { name, exact: true })
  const item = (name: string) => page.getByRole('menuitem', { name, exact: true })
  const sectionMenu = page.getByTestId('section-menu')
  const done = page.getByRole('button', { name: 'Готово', exact: true })
  const overview = page.getByTestId('section-overview')
  const widgets = overview.getByTestId('widget')
  const card = (name: string) => widgets.filter({ has: page.getByText(name, { exact: true }) })
  const titles = widgets.getByRole('heading', { level: 3 })
  const newOrder = [dollarCard, personalList, mainCard, personalTotals]
  const primary = card(mainCard)
  const foreign = card(dollarCard)
  const widgetMenu = (target: Locator) => target.getByTestId('widget-menu')
  const activate = (target: Locator) => isMobile ? target.tap() : target.click()
  const home = page.getByTestId('home-page')
  const notice = overview.locator('[aria-live="polite"]')

  async function widgetAction(widget: Locator, name: string) {
    await openWidgetMenu(page, widget, isMobile)
    await activate(item(name))
  }

  await test.step('Обычный обзор позволяет изменить размер удержанием или с клавиатуры', async () => {
    await expect(tab('Обзор')).toHaveAttribute('aria-selected', 'true')
    const corner = primary.getByTestId('widget-resize')
    if (isMobile) {
      await holdWidget(page, primary)
      await dragWidget(page, corner, primary, true)
      await done.tap()
    }
    else {
      await primary.getByTestId('widget-open').focus()
      await page.keyboard.press('Tab')
      await expect(widgetMenu(primary)).toBeFocused()
      await page.keyboard.press('Tab')
      await expect(corner).toBeFocused()
      await page.keyboard.press('ArrowLeft')
    }
    await expect(notice).toContainText(`Размер изменён · ${mainCard}`)
    await expect(primary).toHaveAttribute('data-widget-size', 'small')
  })

  await test.step('Настройка обзора позволяет переставить карточки перетаскиванием и через меню', async () => {
    await tab('Операции').click()
    await activate(sectionMenu)
    await activate(item('Настроить обзор'))
    await expect(tab('Обзор')).toHaveAttribute('aria-selected', 'true')
    await expect(done).toBeFocused()
    await dragWidget(page, foreign.getByTestId('widget-open'), primary, isMobile)
    await expect(titles).toHaveText([dollarCard, mainCard, personalList, personalTotals])
    await expect(notice).toContainText(`Виджет перемещён · ${dollarCard}`)
    await widgetMenu(card(personalList)).press('Enter')
    await page.getByRole('button', { name: 'Действия с карточкой' }).press('Enter')
    await item('Переместить раньше').press('Enter')
    await expect(titles).toHaveText(newOrder)
    await expect(page.getByRole('dialog', { name: 'Карточка' })).toBeHidden()
    await activate(done)
    await expect(done).toBeHidden()
    await expect(sectionMenu).toBeFocused()

    await page.reload()
    await openSection(page, 'Финансы')
    await expect(titles).toHaveText(newOrder)
    await expect(primary).toHaveAttribute('data-widget-size', 'small')
  })

  await test.step('На Главной видны закреплённые карточки из разных разделов', async () => {
    await widgetAction(primary, 'Закрепить на Главной')
    await expect(notice).toContainText(`Закрепление обновлено · ${mainCard}`)
    await openSection(page, 'Зал')
    await openChat(page)
    await page.getByRole('textbox', { name: 'Сообщение', exact: true }).fill(gymWidgetPhrase)
    await page.getByRole('button', { name: 'Отправить', exact: true }).click()
    await expect(page.getByTestId('assistant-message').last()).toContainText(gymWidgetReply)
    await closeChat(page)
    await expectAmount(card(gymCard), '5 занятий')
    await widgetAction(card(gymCard), 'Закрепить на Главной')
    await expect(notice).toContainText(`Закрепление обновлено · ${gymCard}`)
    await openSection(page, 'Главная')
    const pinnedPrimary = home.getByRole('article', { name: mainCard, exact: true })
    await expect(home.getByRole('article')).toHaveCount(2)
    await expectAmount(pinnedPrimary, originalRubles)
    await expectAmount(home.getByRole('article', { name: gymCard, exact: true }), '5 занятий')

    await pinnedPrimary.getByTestId('widget-open').click()
    await expect(tab('Операции')).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByTestId('records').getByText('Пополнение', { exact: true })).toBeVisible()
    await tab('Обзор').click()
    await widgetAction(primary, 'Открепить с Главной')
    await expect(notice).toContainText(`Закрепление обновлено · ${mainCard}`)
    await openSection(page, 'Главная')
    const finance = home.getByTestId('home-section').filter({
      has: page.getByRole('button', { name: 'Открыть раздел «Финансы»', exact: true }),
    })
    await expect(finance.getByRole('heading', { level: 3 })).toHaveText([dollarCard, personalList])
  })

  await test.step('Удаление карточки сохраняется, исходная запись остаётся в таблице', async () => {
    await openSection(page, 'Финансы')
    await widgetAction(foreign, 'Убрать')
    await expect(titles).toHaveText([personalList, mainCard, personalTotals])
    await tab('Операции').click()
    await expect(page.getByTestId('records').getByText('Обмен', { exact: true })).toBeVisible()
    await openSection(page, 'Главная')
    await expect(home.getByRole('article', { name: dollarCard, exact: true })).toHaveCount(0)
  })
})

test('Первоначальный обзор обновляется после новой операции и её отмены', async ({ app, page, isMobile }) => {
  const timeZone = 'Europe/Moscow'
  const day = today(timeZone)
  const monthStart = day.set({ day: 1 })
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Финансы', ref: 'finance' },
    { op: 'createCollection', sectionId: '$finance', name: 'Счета', ref: 'accounts' },
    { op: 'createCollection', sectionId: '$finance', name: 'Операции', ref: 'operations' },
    { op: 'createCollection', sectionId: '$finance', name: 'Категории', ref: 'categories' },
    { op: 'addField', collectionId: '$accounts', name: 'Название', type: 'text', ref: 'accountName' },
    { op: 'setTitleField', collectionId: '$accounts', fieldId: '$accountName' },
    { op: 'addField', collectionId: '$categories', name: 'Название', type: 'text', ref: 'categoryName' },
    { op: 'setTitleField', collectionId: '$categories', fieldId: '$categoryName' },
    { op: 'addField', collectionId: '$operations', name: 'Название', type: 'text', ref: 'operationName' },
    { op: 'setTitleField', collectionId: '$operations', fieldId: '$operationName' },
    { op: 'addField', collectionId: '$operations', name: 'Дата', type: 'date', ref: 'date' },
    { op: 'addField', collectionId: '$operations', name: 'Сумма', type: 'money', ref: 'amount' },
    { op: 'addField', collectionId: '$operations', name: 'Счёт', type: 'link', targetCollectionId: '$accounts', ref: 'account' },
    { op: 'addField', collectionId: '$operations', name: 'Категория', type: 'link', targetCollectionId: '$categories', ref: 'category' },
    { op: 'createRecord', collectionId: '$accounts', values: { $accountName: 'Карта для покупок' }, ref: 'rub' },
    { op: 'createRecord', collectionId: '$accounts', values: { $accountName: 'Валютный кошелёк' }, ref: 'usd' },
    { op: 'createRecord', collectionId: '$categories', values: { $categoryName: 'Начальный остаток' }, ref: 'opening' },
    { op: 'createRecord', collectionId: '$categories', values: { $categoryName: 'Покупки' }, ref: 'shopping' },
    { op: 'createRecord', collectionId: '$categories', values: { $categoryName: 'Поездки' }, ref: 'travel' },
    { op: 'addComputedField', collectionId: '$accounts', name: 'Остаток', computed: {
      aggregate: 'sum', sourceCollectionId: '$operations', fieldId: '$amount', linkFieldId: '$account',
      sinceLast: { dateFieldId: '$date', partitionFieldId: '$account', markerFieldId: '$category', markerValue: '$opening' },
    } },
    ...[
      { $operationName: 'Покупка до сверки', $account: '$rub', $category: '$shopping',
        $date: monthStart.subtract({ days: 1 }).toString(), $amount: { amount: '-190', currency: 'RUB' } },
      { $operationName: 'Остаток на карте', $account: '$rub', $category: '$opening',
        $date: monthStart.toString(), $amount: { amount: '12850.75', currency: 'RUB' } },
      { $operationName: 'Остаток в кошельке', $account: '$usd', $category: '$opening',
        $date: monthStart.toString(), $amount: { amount: '365', currency: 'USD' } },
      { $operationName: 'Овощи на рынке', $account: '$rub', $category: '$shopping',
        $date: day.toString(), $amount: { amount: '-550', currency: 'RUB' } },
      { $operationName: 'Дорожный сувенир', $account: '$usd', $category: '$travel',
        $date: day.toString(), $amount: { amount: '-15', currency: 'USD' } },
    ].map(values => ({ op: 'createRecord', collectionId: '$operations', values })),
  ], { pool: app.pool, timeZone, source: 'Тест первоначального обзора', clientId: randomUUID(), buildOverview: true })

  const activate = (target: Locator) => isMobile ? target.tap() : target.click()
  const tab = (name: string) => page.getByRole('tab', { name, exact: true })
  const widgets = page.getByTestId('widget-grid').getByTestId('widget')
  // Пока меню открыто, карточка исключена из дерева доступности модальным меню.
  const card = (name: string) => widgets.filter({ has: page.getByRole('heading', { name, exact: true, includeHidden: true }) })
  const rubCard = card('Карта для покупок')
  const usdCard = card('Валютный кошелёк')
  const spending = card('Уменьшения за месяц · Категория')
  const recent = card('Последние записи · Операции')
  const records = page.getByTestId('records')
  const entries = isMobile
    ? records.getByTestId('record')
    : records.getByRole('row').filter({ has: page.getByTestId('record-actions') })
  await openApp(page, app)
  await openSection(page, 'Финансы')
  await expect(tab('Обзор')).toHaveAttribute('aria-selected', 'true')
  await expect(widgets).toHaveCount(4)
  await expectAmount(rubCard, '12 300,75 ₽')
  await expectAmount(usdCard, '350 $')
  await expect(spending.getByRole('listitem').filter({ hasText: 'Покупки' })).toContainText('−550 ₽')
  await expect(spending.getByRole('listitem').filter({ hasText: 'Поездки' })).toContainText('−15 $')
  await expect(recent.getByRole('listitem')).toHaveCount(3)
  await expect(recent).not.toContainText('Остаток на карте')
  await expect(recent).not.toContainText('Остаток в кошельке')
  await expect(recent).toContainText('Покупка до сверки')
  await expect(recent).toContainText('Дорожный сувенир')
  await expect(recent.getByRole('listitem').filter({ hasText: 'Овощи на рынке' })).toContainText('−550 ₽')

  const operation = 'Ужин у станции'
  const headers = { 'X-NoteAI': '1' }
  const saved = await page.request.post(app.origin + '/api/plan', { headers, data: {
    clientId: randomUUID(), commands: [{ op: 'createRecord', collectionId: refs.operations, values: {
      [refs.operationName!]: operation, [refs.account!]: refs.rub, [refs.category!]: refs.shopping,
      [refs.date!]: day.toString(), [refs.amount!]: { amount: '-275.50', currency: 'RUB' },
    } }],
  } })
  await expect(saved).toBeOK()
  const { groupId } = await saved.json() as { groupId: string }
  await expectAmount(rubCard, '12 025,25 ₽')
  await expectAmount(usdCard, '350 $')
  await expect(spending.getByRole('listitem').filter({ hasText: 'Покупки' })).toContainText('−825,5 ₽')
  await expect(recent.getByText(operation, { exact: true })).toBeVisible()

  await activate(rubCard.getByTestId('widget-open'))
  await expect(tab('Операции')).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByTestId('table-source-chip')).toHaveText('Из карточки «Остаток»')
  await expect(entries).toHaveCount(3)
  for (const title of [operation, 'Остаток на карте', 'Овощи на рынке']) {
    await expect(entries.getByText(title, { exact: true })).toBeVisible()
  }

  const undone = await page.request.post(app.origin + '/api/undo', { headers, data: { groupId, clientId: randomUUID() } })
  await expect(undone).toBeOK()
  await expect(entries).toHaveCount(2)
  await expect(entries.getByText(operation, { exact: true })).toHaveCount(0)
  await activate(tab('Обзор'))
  await expectAmount(rubCard, '12 300,75 ₽')
  await expectAmount(usdCard, '350 $')
  await expect(spending.getByRole('listitem').filter({ hasText: 'Покупки' })).toContainText('−550 ₽')
  await expect(recent.getByText(operation, { exact: true })).toHaveCount(0)

  await test.step('Меню переключает вложенный график между числом и таблицей', async () => {
    const title = 'Количество операций'
    const created = await page.request.post(app.origin + '/api/widgets', { headers, data: {
      clientId: randomUUID(), commands: [{
        op: 'create', sectionId: refs.finance, title, style: { size: 'full', background: 'surface', pattern: 'none' },
        root: { id: 'root', kind: 'stack', children: [
          { id: 'title', kind: 'title' },
          { id: 'chart', kind: 'chart', chartType: 'number', slot: 'operations' },
        ] },
        bindings: { operations: { kind: 'query', query: {
          collectionId: refs.operations, aggregates: [{ op: 'count', key: 'total' }],
        } } },
      }],
    } })
    await expect(created).toBeOK()
    await expect(widgets).toHaveCount(5)
    const chart = card(title)
    const table = chart.getByTestId('chart-table')
    await expect(chart.getByText('5', { exact: true })).toBeVisible()
    await expect(table).toHaveCount(0)
    await openWidgetMenu(page, chart, isMobile)
    await activate(page.getByRole('menuitem', { name: 'Показать таблицу', exact: true }))
    await expect(table.getByRole('cell', { name: '5', exact: true })).toBeVisible()
    await openWidgetMenu(page, chart, isMobile)
    await activate(page.getByRole('menuitem', { name: 'Показать график', exact: true }))
    await expect(table).toHaveCount(0)
    await expect(chart.getByText('5', { exact: true })).toBeVisible()
  })

  await openSection(page, 'Главная')
  const accounts = page.getByTestId('home-page').getByRole('article')
  await expect(accounts).toHaveCount(2)
  await expectAmount(accounts.filter({ hasText: 'Карта для покупок' }), '12 300,75 ₽')
  await expectAmount(accounts.filter({ hasText: 'Валютный кошелёк' }), '350 $')
})
