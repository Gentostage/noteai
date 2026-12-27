import { randomUUID } from 'node:crypto'
import { today } from '@internationalized/date'
import type { Locator, Page } from '@playwright/test'
import type { Pool } from 'pg'
import { applyPlan, changeWidgets, listWidgets } from '../server/engine'
import { expect, test } from './server'
import { openWidgetMenu } from './ui-assertions'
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
const sizes = [
  ['small', 'Малый'], ['medium', 'Средний'], ['wide', 'Широкий'], ['full', 'На всю ширину'],
] as const
const themes = ['light', 'dark'] as const
type Theme = typeof themes[number]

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
  return { financeId: refs.finance!, gymId: refs.gym! }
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

async function expectMoneyFits(card: Locator, amount: string) {
  const value = card.getByText(amount, { exact: true })
  await expect(value).toBeVisible()
  await expect.poll(() => value.evaluate((element) => {
    const widget = element.closest('[data-testid="widget"]')!
    const widgetBounds = widget.getBoundingClientRect()
    const valueBounds = element.getBoundingClientRect()
    const text = document.createRange()
    text.selectNodeContents(element)
    const fragments = Array.from(text.getClientRects())
    return fragments.length > 0 && fragments.every(rect =>
      rect.left >= Math.max(widgetBounds.left, valueBounds.left) - 1
      && rect.right <= Math.min(widgetBounds.right, valueBounds.right) + 1
      && rect.top >= widgetBounds.top - 1 && rect.bottom <= widgetBounds.bottom + 1)
  }), 'Сумма целиком помещается в виджет').toBe(true)
}

function widgetScreenshots(page: Page, project: string, isMobile: boolean) {
  return async (theme: Theme, screen: string, anchor: Locator) => {
    const root = page.locator('html')
    const dark = /(?:^|\s)dark(?:\s|$)/
    if (await root.evaluate(html => html.classList.contains('dark')) !== (theme === 'dark')) {
      const settings = page.getByRole('button', { name: 'Настройки', exact: true })
      const themeOption = page.getByRole('menuitem', { name: theme === 'dark' ? 'Тёмная тема' : 'Светлая тема', exact: true })
      if (isMobile) {
        await settings.tap()
        await themeOption.tap()
      } else {
        await settings.click()
        await themeOption.click()
      }
    }
    if (theme === 'dark') await expect(root).toHaveClass(dark)
    else await expect(root).not.toHaveClass(dark)
    await expect(page.getByRole('menu')).toHaveCount(0)
    await expect(page.getByTestId('overview-edit-done')).toBeHidden()
    await anchor.scrollIntoViewIfNeeded()
    await page.mouse.move(0, 0)
    await page.evaluate(async () => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
      await document.fonts.ready
    })
    await page.screenshot({
      path: `.data/screenshots/widgets/${project}/${theme}/${screen}.png`,
      animations: 'disabled', caret: 'hide',
    })
  }
}

test('обзор раздела, записи виджета, закрепление и настройка карточек', async ({ app, page, isMobile }, testInfo) => {
  const { financeId, gymId } = await seedWidgets(app.pool)
  const nav = page.getByRole('navigation', { name: 'Разделы', exact: true })
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const tab = (name: string) => page.getByRole('tab', { name, exact: true })
  const item = (name: string) => page.getByRole('menuitem', { name, exact: true })
  const sectionMenu = page.getByTestId('section-menu')
  const done = page.getByRole('button', { name: 'Готово', exact: true })
  const overview = page.getByTestId('section-overview')
  const grid = overview.getByTestId('widget-grid')
  const widgets = grid.getByTestId('widget')
  const card = (name: string) => widgets.filter({ has: page.getByText(name, { exact: true }) })
  const primary = card(mainCard)
  const foreign = card(dollarCard)
  const personal = card(personalList)
  const totals = card(personalTotals)
  const homePage = page.getByTestId('home-page')
  const homeCards = homePage.getByTestId('widget')
  const records = page.getByTestId('records')
  const entries = isMobile
    ? records.getByTestId('record')
    : records.getByRole('row').filter({ has: page.getByTestId('record-actions') })
  const filters = page.getByTestId('widget-filters')
  const home = nav.getByRole('button', { name: 'Главная', exact: true })
  const useControl = (target: Locator) => isMobile ? target.tap() : target.click()
  const widgetMenu = (target: Locator) => target.getByTestId('widget-menu')
  const openSource = (target: Locator) => useControl(target.getByTestId('widget-open'))
  const switchSection = (name: string) => useControl(nav.getByRole('button', { name, exact: true }))
  const screenshot = widgetScreenshots(page, testInfo.project.name, isMobile)

  async function expectMenuConcealed(widget: Locator) {
    await expect(widgetMenu(widget)).toHaveCSS('opacity', '0')
    await expect(widgetMenu(widget)).toHaveCSS('pointer-events', 'none')
  }

  async function widgetAction(widget: Locator, name: string) {
    await openWidgetMenu(page, widget, isMobile)
    await useControl(item(name))
  }

  async function setPinned(sectionId: string, title: string, selected: boolean) {
    await widgetAction(card(title), selected ? 'Закрепить на Главной' : 'Открепить с Главной')
    await expect.poll(async () => (await listWidgets({ pool: app.pool, sectionId }))
      .find(widget => widget.title === title)?.pinned).toBe(selected)
  }

  async function expectOrder(titles: string[]) {
    await expect(widgets).toHaveCount(titles.length)
    for (const [index, title] of titles.entries()) {
      await expect(widgets.nth(index).getByText(title, { exact: true })).toBeVisible()
    }
    await expect.poll(async () => (await listWidgets({ pool: app.pool, sectionId: financeId }))
      .map(widget => widget.title)).toEqual(titles)
  }

  await page.goto(app.origin)
  await page.getByLabel('Пароль', { exact: true }).fill(app.password)
  await useControl(button('Войти'))
  await expect(homePage).toBeVisible()
  await expect(page.getByTestId('chat-messages')).toBeHidden()
  await expect(page.getByTestId('pinned-widgets')).toHaveCount(0)
  let documentRequests = 0
  page.on('request', (request) => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) documentRequests++
  })

  await test.step('Обзор открывается первым, суммы отображаются целиком в своих валютах', async () => {
    await switchSection('Финансы')
    await expect(page.getByRole('tablist').getByRole('tab')).toHaveText(['Обзор', 'Операции'])
    await expect(tab('Обзор')).toHaveAttribute('aria-selected', 'true')
    await expect(records).toBeHidden()
    await expectOrder([mainCard, dollarCard, personalList, personalTotals])
    await expectMoneyFits(primary, originalRubles)
    await expectMoneyFits(foreign, displayedDollars)
    await expectMoneyFits(totals, originalRubles)
    await expectMoneyFits(totals, displayedDollars)
    await expect(personal.getByText('Пополнение', { exact: true })).toBeVisible()
    await expect(personal.getByText('Обмен', { exact: true })).toBeVisible()
    await expect(personal.getByText('Командировка', { exact: true })).toHaveCount(0)
  })

  await test.step('Обычный обзор открывает меню виджета доступным для устройства способом', async () => {
    await expect(done).toBeHidden()
    await expectMenuConcealed(primary)
    await expectMenuConcealed(foreign)
    if (isMobile) {
      await openWidgetMenu(page, primary, isMobile)
    }
    else {
      await primary.hover()
      await expect(widgetMenu(primary)).toHaveCSS('opacity', '1')
      await expectMenuConcealed(foreign)
      await page.mouse.move(0, 0)
      await expectMenuConcealed(primary)

      await primary.getByTestId('widget-open').focus()
      await page.keyboard.press('Tab')
      await expect(widgetMenu(primary)).toBeFocused()
      await expect(widgetMenu(primary)).toHaveCSS('opacity', '1')
      await page.keyboard.press('Enter')
    }
    await expect(item('Размер')).toBeVisible()
    await expectMenuConcealed(foreign)
    await page.keyboard.press('Escape')
    await expect(page.getByRole('menu')).toHaveCount(0)
    await expect(tab('Обзор')).toHaveAttribute('aria-selected', 'true')
    await expect(records).toBeHidden()
  })

  await test.step('Меню раздела включает настройку, перестановка сохраняется, «Готово» возвращает обычный обзор', async () => {
    await useControl(tab('Операции'))
    await expect(tab('Операции')).toHaveAttribute('aria-selected', 'true')
    await useControl(sectionMenu)
    await useControl(item('Настроить обзор'))
    await expect(tab('Обзор')).toHaveAttribute('aria-selected', 'true')
    await expect(done).toBeVisible()
    await expect(done).toBeFocused()
    await expect(widgetMenu(primary)).toHaveCSS('opacity', '1')
    await expect(widgetMenu(foreign)).toHaveCSS('opacity', '1')
    await dragWidget(page, widgetMenu(foreign), primary, isMobile)
    await expectOrder([dollarCard, mainCard, personalList, personalTotals])
    await widgetMenu(primary).press('Enter')
    await item('Переместить раньше').press('Enter')
    await expectOrder([mainCard, dollarCard, personalList, personalTotals])
    await useControl(done)
    await expect(done).toBeHidden()
    await expect(sectionMenu).toBeFocused()
    await expect(tab('Обзор')).toHaveAttribute('aria-selected', 'true')
    await expectMenuConcealed(primary)
    await expectMenuConcealed(foreign)
  })

  await test.step('Все размеры карточки в обеих темах', async () => {
    let previousWidth = 0
    for (const [size, label] of sizes) {
      if (!isMobile && size === 'small') {
        await widgetMenu(primary).press('Enter')
        await item('Размер').press('ArrowRight')
        await item(label).press('Enter')
      }
      else {
        await openWidgetMenu(page, primary, isMobile)
        await useControl(item('Размер'))
        await useControl(item(label))
      }
      await expect(primary).toHaveAttribute('data-widget-size', size)
      await expect.poll(async () => (await listWidgets({ pool: app.pool, sectionId: financeId }))
        .find(widget => widget.title === mainCard)?.style.size).toBe(size)
      await expectMoneyFits(primary, originalRubles)
      const widgetWidth = (await primary.boundingBox())!.width
      const gridWidth = (await grid.boundingBox())!.width
      if (isMobile || size === 'full') expect(widgetWidth).toBeCloseTo(gridWidth, 0)
      if (!isMobile) expect(widgetWidth).toBeGreaterThan(previousWidth)
      previousWidth = widgetWidth
      for (const theme of themes) await screenshot(theme, `overview-${size}`, primary)
    }
  })

  if (!isMobile) await test.step('Общие края раздела на экранах 1920 и 2560 px', async () => {
    const viewport = page.viewportSize()!
    const section = page.getByTestId('section-data')
    const frame = section.getByTestId('section-content')
    const header = section.getByTestId('section-header')
    const heading = header.getByRole('heading', { name: 'Финансы', exact: true })
    const menu = header.getByRole('button', { name: 'Меню раздела', exact: true })
    const tabs = section.getByRole('tablist')
    const table = records.getByRole('table', { name: 'Записи: Операции', exact: true })
    const addRecord = section.getByRole('button', { name: 'Добавить запись', exact: true })

    async function edges(target: Locator) {
      await expect(target).toBeVisible()
      const { x, width } = (await target.boundingBox())!
      return { left: x, right: x + width }
    }

    async function expectAligned(content: Locator, rightControl: Locator) {
      const [outer, limits, titleEdge, menuEdge, tabEdge, panel, control] = await Promise.all([
        edges(section), edges(frame), edges(heading), edges(menu), edges(tabs), edges(content), edges(rightControl),
      ])
      expect(Math.abs((limits.left - outer.left) - (outer.right - limits.right)), 'Симметричные поля раздела').toBeLessThanOrEqual(1)
      for (const left of [titleEdge.left, tabEdge.left, panel.left]) {
        expect(Math.abs(left - limits.left), 'Общий левый край').toBeLessThanOrEqual(1)
      }
      for (const right of [menuEdge.right, panel.right, control.right]) {
        expect(Math.abs(right - limits.right), 'Общий правый край').toBeLessThanOrEqual(1)
      }
      if (rightControl === addRecord) expect(tabEdge.right).toBeLessThanOrEqual(control.left)
    }

    try {
      for (const width of [1920, 2560]) {
        await page.setViewportSize({ width, height: viewport.height })
        await expectAligned(grid, tabs)
        for (const theme of themes) await screenshot(theme, `overview-${width}`, grid)

        await useControl(tab('Операции'))
        await expect(entries).toHaveCount(3)
        await expectAligned(table, addRecord)
        for (const theme of themes) await screenshot(theme, `records-${width}`, table)
        await useControl(tab('Обзор'))
      }
    }
    finally { await page.setViewportSize(viewport) }
  })

  await test.step('Таблица открывается с исходными фильтрами и правка обновляет обзор', async () => {
    await expectMenuConcealed(primary)
    await openSource(primary)
    await expect(tab('Операции')).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByRole('menu')).toHaveCount(0)
    await expect(filters).toBeVisible()
    await expect(entries).toHaveCount(1)
    await expect(entries.first()).toContainText('Пополнение')
    await useControl(tab('Обзор'))

    await openSource(personal)
    await expect(tab('Операции')).toHaveAttribute('aria-selected', 'true')
    await expect(filters).toContainText(personalList)
    await expect(entries).toHaveCount(2)
    await expect(entries.filter({ hasText: 'Обмен' })).toBeVisible()
    await expect(entries.filter({ hasText: 'Пополнение' })).toBeVisible()
    await expect(entries.filter({ hasText: 'Командировка' })).toHaveCount(0)
    for (const theme of themes) await screenshot(theme, 'filtered-records', filters)

    await useControl(entries.filter({ hasText: 'Пополнение' }))
    const form = page.getByRole('dialog', { name: 'Изменить запись', exact: true })
    const amount = form.getByLabel('Сумма', { exact: true })
    await expect(amount).toHaveValue(rubles.amount)
    await amount.fill('9007199254740994,19')
    await useControl(form.getByRole('button', { name: 'Сохранить', exact: true }))
    await expect(form).toBeHidden()
    await expect(entries).toHaveCount(2)
    await useControl(button('Сбросить фильтры'))
    await expect(filters).toBeHidden()
    await expect(entries).toHaveCount(3)
    await expect(entries.filter({ hasText: 'Командировка' })).toBeVisible()

    await useControl(tab('Обзор'))
    await expectMoneyFits(primary, changedRubles)
    await expect(primary.getByText(originalRubles, { exact: true })).toHaveCount(0)
    await expect(personal.getByText(changedRubles, { exact: true })).toBeVisible()
    await expectMoneyFits(foreign, displayedDollars)
    await expectMoneyFits(totals, changedRubles)
    await expectMoneyFits(totals, displayedDollars)
    expect(documentRequests).toBe(0)
  })

  await test.step('Главная показывает закреплённые виджеты в группах разделов', async () => {
    await setPinned(financeId, mainCard, true)
    await switchSection('Зал')
    await expect(tab('Обзор')).toHaveAttribute('aria-selected', 'true')
    const composer = page.getByRole('textbox', { name: 'Сообщение', exact: true })
    await composer.fill(gymWidgetPhrase)
    await useControl(button('Отправить'))
    await expect(page.getByTestId('assistant-message').last()).toContainText(gymWidgetReply)
    if (isMobile) await useControl(button('К данным раздела'))
    await expect(card(gymCard).getByText('5 занятий', { exact: true })).toBeVisible()
    await setPinned(gymId, gymCard, true)
    await useControl(home)
    await expect(homeCards).toHaveCount(2)
    const pinnedPrimary = homeCards.filter({ hasText: mainCard })
    await expectMoneyFits(pinnedPrimary, changedRubles)
    await expect(homeCards.filter({ hasText: gymCard })).toContainText('5 занятий')
    await expect(homePage.getByTestId('widget-menu')).toHaveCount(0)
    await expect(page.getByTestId('chat-messages')).toBeHidden()
    await expect(composer).toBeInViewport({ ratio: 1 })
    for (const theme of themes) await screenshot(theme, 'home', homePage)

    await openSource(pinnedPrimary)
    await expect(nav.getByRole('button', { name: 'Финансы', exact: true })).toHaveAttribute('aria-current', 'page')
    await expect(records).toBeVisible()
    await useControl(tab('Обзор'))
    await expect(primary).toBeVisible()
    await setPinned(financeId, mainCard, false)
    await switchSection('Зал')
    await setPinned(gymId, gymCard, false)
    await useControl(home)
    const financeCards = homePage.locator(`[data-section-id="${financeId}"]`).getByTestId('widget')
    await expect(financeCards).toHaveCount(2)
    await expect(financeCards.nth(0)).toContainText(mainCard)
    await expect(financeCards.nth(1)).toContainText(dollarCard)
  })

  await test.step('Удаление из обзора сохраняется и не затрагивает записи', async () => {
    await switchSection('Финансы')
    await expect(tab('Обзор')).toHaveAttribute('aria-selected', 'true')
    if (isMobile) await widgetAction(foreign, 'Убрать виджет')
    else {
      await widgetMenu(foreign).press('Enter')
      await item('Убрать виджет').press('Enter')
    }
    await expect(foreign).toHaveCount(0)
    await expectOrder([mainCard, personalList, personalTotals])
    await useControl(tab('Операции'))
    await expect(entries).toHaveCount(3)
    await expect(entries.filter({ hasText: 'Обмен' })).toBeVisible()
  })
})

test('первоначальный обзор финансов обновляет остаток и открывает движения по выбранному счёту', async ({ app, page, isMobile }, testInfo) => {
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
  const generated = await listWidgets({ pool: app.pool, sectionId: refs.finance!, timeZone })
  expect(generated).toHaveLength(4)
  for (const widget of generated) expect(widget).toMatchObject({ version: 1, pinned: false })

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
  const screenshot = widgetScreenshots(page, testInfo.project.name, isMobile)

  await page.goto(app.origin)
  await page.getByLabel('Пароль', { exact: true }).fill(app.password)
  await activate(page.getByRole('button', { name: 'Войти', exact: true }))
  const sections = page.getByRole('navigation', { name: 'Разделы', exact: true })
  await activate(sections.getByRole('button', { name: 'Финансы', exact: true }))
  await expect(page.getByTestId('connection-status')).toHaveText('На связи')
  await expect(tab('Обзор')).toHaveAttribute('aria-selected', 'true')
  await expect(widgets).toHaveCount(4)
  await expectMoneyFits(rubCard, '12 300,75 ₽')
  await expectMoneyFits(usdCard, '350 $')
  await expect(spending.getByRole('listitem').filter({ hasText: 'Покупки' })).toContainText('−550 ₽')
  await expect(spending.getByRole('listitem').filter({ hasText: 'Поездки' })).toContainText('−15 $')
  await expect(recent.getByRole('listitem')).toHaveCount(3)
  await expect(recent).not.toContainText('Остаток на карте')
  await expect(recent).not.toContainText('Остаток в кошельке')
  await expect(recent).toContainText('Покупка до сверки')
  await expect(recent).toContainText('Дорожный сувенир')
  await expect(recent.getByRole('listitem').filter({ hasText: 'Овощи на рынке' })).toContainText('−550 ₽')
  for (const theme of themes) await screenshot(theme, 'overview-default', rubCard)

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
  await expectMoneyFits(rubCard, '12 025,25 ₽')
  await expectMoneyFits(usdCard, '350 $')
  await expect(spending.getByRole('listitem').filter({ hasText: 'Покупки' })).toContainText('−825,5 ₽')
  await expect(recent.getByText(operation, { exact: true })).toBeVisible()

  await activate(rubCard.getByTestId('widget-open'))
  await expect(tab('Операции')).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByTestId('widget-filters')).toContainText('Фильтры виджета «Остаток»')
  await expect(entries).toHaveCount(3)
  for (const title of [operation, 'Остаток на карте', 'Овощи на рынке']) {
    await expect(entries.getByText(title, { exact: true })).toBeVisible()
  }

  const undone = await page.request.post(app.origin + '/api/undo', { headers, data: { groupId, clientId: randomUUID() } })
  await expect(undone).toBeOK()
  await expect(entries).toHaveCount(2)
  await expect(entries.getByText(operation, { exact: true })).toHaveCount(0)
  await activate(tab('Обзор'))
  await expectMoneyFits(rubCard, '12 300,75 ₽')
  await expectMoneyFits(usdCard, '350 $')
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

  await test.step('На Главной закреплённые счета различаются названием и остатком', async () => {
    const pin = page.getByRole('menuitem', { name: 'Закрепить на Главной', exact: true })
    for (const account of [rubCard, usdCard]) {
      const id = await account.getAttribute('data-widget-id')
      await openWidgetMenu(page, account, isMobile)
      await activate(pin)
      await expect.poll(async () => (await listWidgets({ pool: app.pool, sectionId: refs.finance! }))
        .find(widget => widget.id === id)?.pinned).toBe(true)
    }

    const home = sections.getByRole('button', { name: 'Главная', exact: true })
    await activate(home)
    const finance = page.getByTestId('home-section').and(page.locator(`[data-section-id="${refs.finance}"]`))
    const accounts = finance.getByTestId('widget')
    await expect(accounts).toHaveCount(2)
    for (const [name, balance] of [['Карта для покупок', '12 300,75 ₽'], ['Валютный кошелёк', '350 $']] as const) {
      const account = accounts.filter({ has: page.getByText(name, { exact: true }) })
      await expect(account).toBeVisible()
      await account.scrollIntoViewIfNeeded()
      await expect(account).toBeInViewport({ ratio: 1 })
      await expectMoneyFits(account, balance)
    }
    for (const theme of themes) await screenshot(theme, 'home-accounts', finance)
  })
})
