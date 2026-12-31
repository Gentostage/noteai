import { randomUUID } from 'node:crypto'
import { today } from '@internationalized/date'
import type { Locator, Page } from '@playwright/test'
import type { Command } from '../shared/commands'
import { applyPlan, changeWidgets, listWidgets } from '../server/engine'
import { expect, openApp, openJournal, openSection, test, type App } from './server'
import { holdWidget, openWidgetSettings } from './ui-assertions'

const section = 'Печатная мастерская'
const table = 'Тиражи'
const first = 'Напечатано'
const second = 'Время печати'
const record = 'Малый плакат'
const neighbor = 'Театральная студия'
const neighborCard = 'Репетиции'
const home = (page: Page) => page.getByTestId('home-page')
const overview = (page: Page) => page.getByTestId('section-overview')
const button = (root: Locator | Page, name: string) => root.getByRole('button', { name, exact: true })
const settings = (page: Page) => page.getByRole('dialog', { name: 'Карточка', exact: true })
const menuItem = (page: Page, name: string) => page.getByRole('menuitem', { name, exact: true })
const group = (page: Page, name = section) => home(page).getByTestId('home-section').filter({
  has: page.getByRole('button', { name: `Открыть раздел «${name}»`, exact: true, includeHidden: true }),
})
const grid = (root: Locator) => root.getByTestId('widget-grid')
const card = (root: Locator, name: string) => grid(root).getByRole('article', { name, exact: true, includeHidden: true })
const titles = (root: Locator) => grid(root).getByTestId('widget').getByRole('heading', { level: 3 })

async function seed(app: App, scrollable = false) {
  const context = () => ({ pool: app.pool, clientId: randomUUID(), timeZone: 'Europe/Moscow', source: 'Пример Главной' })
  const extra = scrollable ? ['Выставки', 'Эскизы', 'Склад', 'Архив'] : []
  const { refs } = await applyPlan([
    { op: 'createSection', name: section, ref: 'print' },
    { op: 'createCollection', sectionId: '$print', name: table, ref: 'editions' },
    { op: 'addField', collectionId: '$editions', name: 'Название', type: 'text', ref: 'name' },
    { op: 'setTitleField', collectionId: '$editions', fieldId: '$name' },
    { op: 'addField', collectionId: '$editions', name: 'Листы', type: 'integer', unit: 'шт.', ref: 'sheets' },
    { op: 'addField', collectionId: '$editions', name: 'Минуты', type: 'integer', unit: 'мин', ref: 'minutes' },
    { op: 'createRecord', collectionId: '$editions', values: { $name: record, $sheets: 3, $minutes: 7 } },
    { op: 'createRecord', collectionId: '$editions', values: { $name: 'Открытки', $sheets: 2, $minutes: 13 } },
    { op: 'createSection', name: neighbor, ref: 'stage' },
    { op: 'createCollection', sectionId: '$stage', name: 'Занятия', ref: 'classes' },
    { op: 'addField', collectionId: '$classes', name: 'Дата', type: 'date', ref: 'day' },
    { op: 'setEvent', collectionId: '$classes', event: { dateFieldId: '$day' } },
    { op: 'createRecord', collectionId: '$classes', values: { $day: today('Europe/Moscow').toString() } },
    { op: 'createGoal', name: 'Занятия за месяц', period: 'month', direction: 'atLeast', target: '4',
      query: { collectionId: '$classes', aggregate: 'count' } },
    ...extra.flatMap((name, i): Command[] => [
      { op: 'createSection', name, ref: `extra${i}` },
      { op: 'createCollection', sectionId: `$extra${i}`, name: 'Материалы', ref: `materials${i}` },
    ]),
  ], context())
  const number = (sectionId: string, collectionId: string, title: string, fieldId?: string) => ({
    op: 'create', sectionId, title, template: 'number', bindings: {
      value: { kind: 'query', query: {
        collectionId, aggregates: [fieldId ? { key: 'total', op: 'sum', field: { fieldId } } : { key: 'total', op: 'count' }],
      } },
    },
  })
  await changeWidgets([
    number(refs.print!, refs.editions!, first, refs.sheets!),
    number(refs.print!, refs.editions!, second, refs.minutes!),
    number(refs.stage!, refs.classes!, neighborCard),
    ...extra.map((name, i) => number(refs[`extra${i}`]!, refs[`materials${i}`]!, `Материалы · ${name}`)),
  ], context())
  return refs
}

async function bounds(locator: Locator) {
  const box = await locator.boundingBox()
  if (!box) throw new Error('Элемент для жеста или проверки размеров не виден')
  return box
}

const center = (box: Awaited<ReturnType<typeof bounds>>) => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 })

async function startDrag(page: Page, source: Locator, destination: Locator) {
  const from = center(await bounds(source))
  const to = center(await bounds(destination))
  await page.mouse.move(from.x, from.y)
  await page.mouse.down()
  await page.mouse.move(to.x, to.y, { steps: 10 })
}

function watchWidgets(page: Page) {
  const writes: unknown[] = []
  page.on('request', request => {
    if (request.method() === 'POST' && request.url().endsWith('/api/widgets')) writes.push(request.postDataJSON().commands)
  })
  return writes
}

async function saveWidget(page: Page, action: () => Promise<unknown>) {
  const [response] = await Promise.all([
    page.waitForResponse(item => item.url().endsWith('/api/widgets') && item.request().method() === 'POST'),
    action(),
  ])
  expect(response.ok()).toBe(true)
}

async function expectWidth(widget: Locator, container: Locator, fraction = 1) {
  await expect.poll(async () => {
    const [item, area, gap] = await Promise.all([
      bounds(widget), bounds(container), container.evaluate(el => Number.parseFloat(getComputedStyle(el).columnGap)),
    ])
    return Math.abs(item.width + gap - (area.width + gap) * fraction)
  }).toBeLessThan(1)
}

test('На компьютере перенос, Escape и изменение ширины действуют в пределах группы Главной @desktop', async ({ app, page }) => {
  const refs = await seed(app)
  const [foreign] = await listWidgets({ pool: app.pool, sectionId: refs.stage! })
  const ready = page.waitForResponse(response => new URL(response.url()).pathname === '/api/events' && response.ok())
  await Promise.all([ready, openApp(page, app)])
  const main = group(page)
  const other = group(page, neighbor)
  const firstCard = card(main, first)
  const secondCard = card(main, second)
  const foreignCard = card(other, neighborCard)
  const writes = watchWidgets(page)
  await expect(home(page).getByTestId('widget-grid')).toHaveCount(2)
  await expect(titles(main)).toHaveText([first, second])
  await expect(titles(other)).toHaveText([neighborCard])
  const [left, right, area, single, goal] = await Promise.all([
    bounds(firstCard), bounds(secondCard), bounds(grid(main)), bounds(foreignCard), bounds(other.getByTestId('goal-row')),
  ])
  expect(left.y).toBeCloseTo(right.y, 0)
  expect(left.width).toBeCloseTo((area.width - 14) / 2, 0)
  expect(right.width).toBeCloseTo(left.width, 0)
  expect(right.x - left.x - left.width).toBeCloseTo(14, 0)
  expect(goal.y).toBeLessThan(single.y + single.height)
  expect(goal.x).toBeGreaterThan(single.x + single.width)

  await startDrag(page, firstCard, secondCard)
  await expect(titles(main)).toHaveText([second, first])
  await page.keyboard.press('Escape')
  await page.mouse.up()
  await expect(titles(main)).toHaveText([first, second])

  await startDrag(page, firstCard, secondCard)
  await expect(titles(main)).toHaveText([second, first])
  const outside = center(await bounds(foreignCard))
  await page.mouse.move(outside.x, outside.y, { steps: 10 })
  await expect(titles(main)).toHaveText([first, second])
  await expect(titles(other)).toHaveText([neighborCard])
  await page.mouse.up()
  expect(writes).toEqual([])

  await startDrag(page, firstCard, secondCard)
  await expect(titles(main)).toHaveText([second, first])
  const updatedTitle = 'Репетиции в зале'
  const response = await page.request.post(app.origin + '/api/widgets', {
    headers: { 'X-NoteAI': '1' }, data: { clientId: randomUUID(), commands: [{
      op: 'configure', sectionId: refs.stage, widgetId: foreign!.id, expectedVersion: foreign!.version, title: updatedTitle,
    }] },
  })
  await expect(response).toBeOK()
  await expect(titles(other)).toHaveText([updatedTitle])
  await expect(titles(main)).toHaveText([second, first])
  expect(writes).toEqual([])
  await saveWidget(page, () => page.mouse.up())

  const handle = secondCard.getByTestId('widget-resize')
  await expect(handle).toBeEnabled()
  await secondCard.hover()
  const corner = center(await bounds(handle))
  await page.mouse.move(corner.x, corner.y)
  await page.mouse.down()
  await page.mouse.move(corner.x + (area.width + 14) / 6, corner.y, { steps: 8 })
  await expectWidth(secondCard, grid(main), 2 / 3)
  await saveWidget(page, () => page.mouse.up())
  expect(writes).toMatchObject([[{ op: 'moveHome', beforeId: null }], [{ op: 'resizeHome', size: 'wide' }]])
  expect(await listWidgets({ pool: app.pool, sectionId: refs.print! })).toMatchObject([
    { title: first, style: { size: 'small' } }, { title: second, style: { size: 'small' }, homeSize: 'wide' },
  ])

  await page.reload()
  await expect(titles(main)).toHaveText([second, first])
  await expectWidth(secondCard, grid(main), 2 / 3)
  await firstCard.getByTestId('widget-open').click()
  await expect(page.getByRole('tab', { name: table, exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByTestId('records').getByText(record, { exact: true })).toBeVisible()
  await page.getByRole('tab', { name: 'Обзор', exact: true }).click()
  await expect(titles(overview(page))).toHaveText([first, second])
  await expectWidth(card(overview(page), second), grid(overview(page)), 1 / 3)
})

test('Автоматическая ширина сложной карточки сохраняется при возврате угла, стрелка выбирает доступный размер @desktop', async ({ app, page }) => {
  const { print } = await seed(app)
  const [widget] = await listWidgets({ pool: app.pool, sectionId: print! })
  // 13 блоков требуют как минимум wide, но до настройки на Главной карточка занимает половину ряда.
  await changeWidgets([{
    op: 'edit', sectionId: print, widgetId: widget!.id, expectedVersion: widget!.version, style: { size: 'wide' },
    patches: Array.from({ length: 10 }, (_, i) => ({
      op: 'insert', parentId: 'root', block: { id: `caption${i}`, kind: 'caption', text: `Строка ${i + 1}` },
    })),
  }], { pool: app.pool, source: 'Пример длинной карточки', clientId: randomUUID() })
  await openApp(page, app)
  const main = group(page)
  const item = card(main, first)
  const handle = item.getByTestId('widget-resize')
  const writes = watchWidgets(page)
  await expectWidth(item, grid(main), 1 / 2)
  await item.hover()
  const corner = center(await bounds(handle))
  await page.mouse.move(corner.x, corner.y)
  await page.mouse.down()
  await page.mouse.move(corner.x + (await bounds(grid(main))).width / 6, corner.y)
  await expectWidth(item, grid(main), 2 / 3)
  await page.mouse.move(corner.x, corner.y + 1)
  await expectWidth(item, grid(main), 1 / 2)
  await page.mouse.up()
  await handle.press('ArrowLeft')
  expect(writes).toEqual([])
  await saveWidget(page, () => handle.press('ArrowRight'))
  await expectWidth(item, grid(main), 2 / 3)
  expect(writes).toMatchObject([[{ op: 'resizeHome', size: 'wide' }]])
})

test('На телефоне свайп прокручивает Главную, удержание открывает настройку и сразу позволяет перенос @touch', async ({ app, page }) => {
  await seed(app, true)
  await openApp(page, app)
  const main = group(page)
  const firstCard = card(main, first)
  const secondCard = card(main, second)
  const done = page.getByTestId('overview-edit-done')
  const writes = watchWidgets(page)
  await expect(titles(main)).toHaveText([first, second])
  await expectWidth(firstCard, grid(main))
  await expectWidth(secondCard, grid(main))
  await firstCard.scrollIntoViewIfNeeded()
  const session = await page.context().newCDPSession(page)
  const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', point?: { x: number, y: number }) =>
    session.send('Input.dispatchTouchEvent', { type, touchPoints: point ? [point] : [] })
  const scroll = () => home(page).evaluate(el => el.scrollTop)
  try {
    const start = center(await bounds(firstCard))
    const before = await scroll()
    // Следующее касание при инерционной прокрутке браузер использует для её остановки.
    const settled = home(page).evaluate(el => new Promise<void>(resolve => {
      el.addEventListener('scrollend', () => resolve(), { once: true })
    }))
    await touch('touchStart', start)
    for (let i = 1; i <= 8; i++) await touch('touchMove', { x: start.x, y: start.y - 16 * i })
    await touch('touchEnd')
    await expect.poll(scroll).toBeGreaterThan(before)
    await settled
    await expect(done).toBeHidden()
    expect(writes).toEqual([])

    await home(page).evaluate(el => { el.scrollTop = 0 })
    await expect.poll(scroll).toBe(0)
    await saveWidget(page, () => holdWidget(page, firstCard, secondCard))
    await expect(titles(main)).toHaveText([second, first])
    await expect(done).toBeVisible()
    await expect(secondCard.getByTestId('widget-menu')).toBeEnabled()
    await touch('touchStart', center(await bounds(secondCard)))
    await touch('touchMove', center(await bounds(firstCard)))
    await expect(titles(main)).toHaveText([first, second])
    await page.keyboard.press('Escape')
    await touch('touchEnd')
    await expect(titles(main)).toHaveText([second, first])
    expect(writes).toHaveLength(1)
    const foreignSettings = await openWidgetSettings(page, card(group(page, neighbor), neighborCard), true)
    await expect(foreignSettings.getByRole('textbox', { name: 'Название' })).toHaveValue(neighborCard)
    await button(foreignSettings, 'Закрыть').tap()
    await expect(foreignSettings).toBeHidden()

    const handle = secondCard.getByTestId('widget-resize')
    await expect(handle).toBeEnabled()
    await handle.scrollIntoViewIfNeeded()
    const corner = center(await bounds(handle))
    const width = (await bounds(grid(main))).width
    await touch('touchStart', corner)
    await touch('touchMove', { x: corner.x - width / 2, y: corner.y })
    await expectWidth(secondCard, grid(main), 1 / 2)
    await saveWidget(page, () => touch('touchEnd'))
    expect(writes).toMatchObject([[{ op: 'moveHome' }], [{ op: 'resizeHome', size: 'small' }]])
    await done.tap()
    await expect(done).toBeHidden()
  }
  finally { await session.detach() }

  await page.reload()
  await expect(titles(main)).toHaveText([second, first])
  await expectWidth(secondCard, grid(main), 1 / 2)
  await expectWidth(firstCard, grid(main))
  await firstCard.getByTestId('widget-open').tap()
  await expect(page.getByTestId('records').getByText(record, { exact: true })).toBeVisible()
  await page.getByRole('tab', { name: 'Обзор', exact: true }).click()
  await expect(titles(overview(page))).toHaveText([first, second])
  await expectWidth(card(overview(page), first), grid(overview(page)), 1 / 2)
})

test('Число и фон, сохранённые на Главной, обновляются в обзоре другого окна', async ({ app, page, isMobile }) => {
  const refs = await seed(app)
  const other = await app.otherPage()
  await Promise.all([openApp(page, app), openApp(other, app)])
  await Promise.all([openSection(page, section), openSection(other, section)])
  const otherCard = card(overview(other), first)
  await expect(otherCard.getByText('5 шт.', { exact: true })).toBeVisible()
  await expect(card(overview(page), first).getByText('5 шт.', { exact: true })).toBeVisible()
  await openSection(page, 'Главная')
  const original = card(group(page), first)
  const writes = watchWidgets(page)
  const dialog = await openWidgetSettings(page, original, isMobile)
  const preview = dialog.getByTestId('widget-preview')
  await dialog.getByRole('combobox', { name: 'Число', exact: true }).selectOption({ label: 'Минуты' })
  await dialog.getByRole('combobox', { name: 'Способ расчёта' }).selectOption('max')
  await button(dialog, 'Сливовый').click()
  await expect(preview.getByText('13 мин', { exact: true })).toBeVisible()
  await expect(preview.getByTestId('widget')).toHaveAttribute('data-background', 'plum')
  await expect(original).toContainText('5 шт.')
  await expect(otherCard.getByText('5 шт.', { exact: true })).toBeVisible()
  expect(writes).toEqual([])
  await saveWidget(page, () => button(dialog, 'Сохранить').click())
  await expect(dialog).toBeHidden()
  expect(writes).toMatchObject([[{ op: 'configure', fieldId: refs.minutes, method: 'max', background: 'plum' }]])
  await expect(original.getByText('13 мин', { exact: true })).toBeVisible()
  await expect(original).toHaveAttribute('data-background', 'plum')
  await expect(otherCard.getByText('13 мин', { exact: true })).toBeVisible()
  await expect(otherCard).toHaveAttribute('data-background', 'plum')
  await openSection(page, section)
  const localCard = card(overview(page), first)
  await expect(localCard.getByText('13 мин', { exact: true })).toBeVisible()
  await expect(localCard).toHaveAttribute('data-background', 'plum')
})

test('Незакреплённую карточку можно убрать только с Главной, последняя остаётся, журнал возвращает снятую', async ({ app, page, isMobile }) => {
  const refs = await seed(app)
  expect((await listWidgets({ pool: app.pool, sectionId: refs.print! })).map(item => item.pinned)).toEqual([false, false])
  await openApp(page, app)
  const main = group(page)
  const firstCard = card(main, first)
  const secondCard = card(main, second)
  const dialog = settings(page)
  const remove = menuItem(page, 'Убрать с Главной')
  const earlier = menuItem(page, 'Переместить раньше')
  const later = menuItem(page, 'Переместить позже')
  const writes = watchWidgets(page)

  async function actions(widget: Locator) {
    if (isMobile) await openWidgetSettings(page, widget, true)
    else await widget.getByTestId('widget-menu').press('Enter')
    await expect(dialog).toBeVisible()
    await button(dialog, 'Действия с карточкой').press('Enter')
    await expect(menuItem(page, 'Убрать')).toHaveCount(0)
  }

  await expect(titles(main)).toHaveText([first, second])
  await actions(firstCard)
  await expect(earlier).toBeDisabled()
  await saveWidget(page, () => later.press('Enter'))
  await expect(dialog).toBeHidden()
  await expect(titles(main)).toHaveText([second, first])

  await actions(firstCard)
  await expect(earlier).toBeEnabled()
  await expect(later).toBeDisabled()
  await expect(remove).toBeEnabled()
  await saveWidget(page, () => remove.press('Enter'))
  await expect(dialog).toBeHidden()
  await expect(titles(main)).toHaveText([second])
  await expectWidth(secondCard, grid(main))

  await actions(secondCard)
  await expect(remove).toBeDisabled()
  await expect(earlier).toBeDisabled()
  await expect(later).toBeDisabled()
  await page.keyboard.press('Escape')
  await button(dialog, 'Закрыть').click()
  await expect(dialog).toBeHidden()
  expect(writes).toMatchObject([[{ op: 'moveHome' }], [{ op: 'removeHome' }]])

  await openSection(page, section)
  await expect(titles(overview(page))).toHaveText([first, second])
  await openJournal(page)
  const last = page.getByTestId('journal-entry').first()
  await expect(last).toContainText('Настройка Главной')
  await last.getByRole('button', { expanded: false }).click()
  await button(last, 'Отменить').click()
  await expect(last).toContainText('Отменено')
  await page.keyboard.press('Escape')
  await openSection(page, 'Главная')
  await expect(titles(main)).toHaveText([second, first])
})
