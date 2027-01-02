import { randomUUID } from 'node:crypto'
import { today } from '@internationalized/date'
import type { Locator, Page } from '@playwright/test'
import { applyPlan, changeWidgets, listWidgets } from '../server/engine'
import { expect, openApp, openJournal, openSection, test, type App } from './server'
import { holdWidget, openWidgetSettings } from './ui-assertions'

const section = 'Мастерская'
const first = 'Выпуск'
const second = 'Время'
const third = 'Всего'
const list = 'Последние партии'
const cards = (page: Page) => page.getByTestId('widget-grid').getByTestId('widget')
const card = (page: Page, name: string) => cards(page).filter({ has: page.getByRole('heading', { name, exact: true }) })
const button = (parent: Locator, name: string) => parent.getByRole('button', { name, exact: true })

async function seed(app: App, extra = false) {
  const ctx = () => ({ pool: app.pool, clientId: randomUUID(), source: 'Пример обзора' })
  const day = today('Europe/Moscow')
  const { refs: r } = await applyPlan([
    { op: 'createSection', name: section, ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Партии', ref: 't' },
    { op: 'addField', collectionId: '$t', name: 'Дата', type: 'date', ref: 'day' },
    { op: 'addField', collectionId: '$t', name: 'Название', type: 'text', ref: 'name' },
    { op: 'addField', collectionId: '$t', name: 'Объём', type: 'integer', unit: 'шт.', ref: 'n' },
    { op: 'addField', collectionId: '$t', name: 'Минуты', type: 'integer', unit: 'мин', ref: 'm' },
    { op: 'setTitleField', collectionId: '$t', fieldId: '$name' },
    ...[54, 46, 37, 26, 19, 14, 9, 4, 0].map((days, i) => ({
      op: 'createRecord', collectionId: '$t', values: {
        $day: day.subtract({ days }).toString(), $name: ['Бумага', 'Рамки', 'Листы', 'Картон', 'Альбомы', 'Этикетки', 'Блоки', 'Папки', 'Обложки'][i],
        $n: [20, 25, 30, 28, 35, 40, 37, 45, 50][i], $m: [20, 32, 24, 28, 32, 30, 25, 35, 40][i],
      },
    })),
  ], ctx())
  const date = { fieldId: r.day }
  const last = (title: string, fieldId: string, background: string, view: string) => ({
    op: 'create', sectionId: r.s, title, style: { background, size: 'small' },
    root: { id: 'root', kind: 'stack', children: [
      { id: 'title', kind: 'title' }, { id: 'value', kind: 'value', slot: 'value', view, comparison: true },
    ] },
    bindings: { value: { kind: 'query', key: 'total', query: {
      collectionId: r.t, groupBy: [{ key: 'day', field: date, period: 'day' }],
      aggregates: [{ key: 'total', op: 'max', field: { fieldId } }], orderBy: [{ key: 'day', direction: 'desc' }], limit: 1,
    } } },
  })
  const total = { op: 'create', sectionId: r.s, title: third, template: 'number', bindings: { value: {
    kind: 'query', query: { collectionId: r.t, aggregates: [{ key: 'sum', op: 'sum', field: { fieldId: r.n } }] },
  } } }
  await changeWidgets([
    last(first, r.n!, 'green', 'line'), last(second, r.m!, 'blue', 'bar'), total,
    { op: 'create', sectionId: r.s, title: list, template: 'list', bindings: { data: { kind: 'query', query: {
      collectionId: r.t, select: [{ key: 'name', field: { fieldId: r.name } }, { key: 'n', field: { fieldId: r.n } },
        { key: 'day', field: date }], orderBy: [{ key: 'day', direction: 'desc' }], limit: 5,
    } } } },
    ...extra ? Array.from({ length: 5 }, (_, i) => ({ ...total, title: 'Партия ' + i, style: { size: 'full' } })) : [],
  ], ctx())
  return r
}

async function overview(page: Page, app: App) {
  await openApp(page, app)
  await openSection(page, section)
  await expect(card(page, first)).toBeVisible()
}

function watchRequests(page: Page) {
  const writes: { clientId: string, commands: { op: string }[] }[] = []
  const previews: unknown[] = []
  page.on('request', request => {
    if (request.url().endsWith('/api/widgets')) writes.push(request.postDataJSON())
    if (request.url().endsWith('/api/widgets/preview')) previews.push(request.postDataJSON())
  })
  return { writes, previews }
}

test('Перестановка, отмена и угол меняют только выбранное свойство. Щелчок по-прежнему открывает записи', async ({ app, page, isMobile }) => {
  await seed(app)
  await overview(page, app)
  const { writes } = watchRequests(page)
  const a = card(page, first)
  const b = card(page, second)
  const titles = cards(page).getByRole('heading')
  const before = [first, second, third, list]
  const after = [second, first, third, list]
  const bounds = await a.boundingBox()
  const end = await b.boundingBox()
  if (!bounds || !end) throw new Error('Нет соседних карточек')
  const start = () => page.mouse.move(bounds.x + 45, bounds.y + 55)
  const width = await page.getByTestId('widget-grid').evaluate(el => el.clientWidth)
  const columns = isMobile ? 2 : 3
  expect(Math.abs(bounds.width * columns + (columns - 1) * 12 - width)).toBeLessThan(1)
  const drag = async () => {
    await start()
    await page.mouse.down()
    await page.mouse.move(end.x + 40, end.y + 50, { steps: 10 })
    await expect(titles).toHaveText(after)
  }
  await drag()
  await page.keyboard.press('Escape')
  await page.mouse.up()
  await expect(titles).toHaveText(before)
  expect(writes).toHaveLength(0)
  await drag()
  await a.dispatchEvent('pointercancel', { pointerId: 1, pointerType: 'mouse' })
  await page.mouse.up()
  await expect(titles).toHaveText(before)
  await start()
  await page.mouse.down()
  await page.mouse.move(bounds.x + 58, bounds.y + 70)
  await page.mouse.up()
  await expect(titles).toHaveText(before)
  expect(writes).toHaveLength(0)
  if (isMobile) await holdWidget(page, a, b)
  else {
    await drag()
    await page.mouse.up()
  }
  const notice = page.getByTestId('section-overview').locator('[aria-live="polite"]')
  await expect(notice).toContainText('Виджет перемещён')
  await expect(titles).toHaveText(after)
  expect(writes).toHaveLength(1)
  await b.hover()
  const corner = await b.getByTestId('widget-resize').boundingBox()
  if (!corner) throw new Error('Нет угла карточки')
  const resize = async () => {
    await page.mouse.move(corner.x + 36, corner.y + 36)
    await page.mouse.down()
    await page.mouse.move(corner.x + 36 + bounds.width, corner.y + 36, { steps: 8 })
  }
  const size = isMobile ? 'full' : 'wide'
  await resize()
  await expect(b).toHaveAttribute('data-widget-size', size)
  await page.keyboard.press('Escape')
  await page.mouse.up()
  await expect(b).toHaveAttribute('data-widget-size', 'small')
  expect(writes).toHaveLength(1)
  await resize()
  await page.mouse.up()
  await expect(notice).toContainText('Размер изменён')
  expect(writes.map(r => r.commands.map(c => c.op))).toEqual([['move'], ['resize']])
  await page.reload()
  await openSection(page, section)
  await expect(titles).toHaveText(after)
  await expect(b).toHaveAttribute('data-widget-size', size)
  await b.getByTestId('widget-open').click()
  await expect(page.getByRole('tab', { name: 'Партии' })).toHaveAttribute('aria-selected', 'true')
})

test('Прокрутка с карточки не включает настройку, удержание позволяет сразу тянуть к краю @touch', async ({ app, page }) => {
  await seed(app, true)
  await overview(page, app)
  const { writes } = watchRequests(page)
  const session = await page.context().newCDPSession(page)
  const body = page.getByTestId('section-data')
  const scroll = () => body.evaluate(el => el.scrollTop)
  const done = page.getByTestId('overview-edit-done')
  const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', y?: number) =>
    session.send('Input.dispatchTouchEvent', { type, touchPoints: y ? [{ x: 85, y }] : [] })
  try {
    const pos = await card(page, third).boundingBox()
    if (!pos) throw new Error('Нет карточки для прокрутки')
    // Следующее касание при инерционной прокрутке браузер забирает для её остановки.
    const settled = body.evaluate(el => new Promise<void>(resolve => {
      el.addEventListener('scrollend', () => resolve(), { once: true })
    }))
    await touch('touchStart', pos.y + 65)
    for (let i = 1; i <= 8; i++) await touch('touchMove', pos.y + 65 - 16 * i)
    await touch('touchEnd')
    await expect.poll(scroll).toBeGreaterThan(0)
    await expect(done).toBeHidden()
    expect(writes).toHaveLength(0)
    await settled
    await body.evaluate(el => { el.scrollTop = 0 })
    await expect.poll(scroll).toBe(0)
    const begin = await card(page, first).boundingBox()
    const area = await body.boundingBox()
    if (!begin || !area) throw new Error('Нет области для перетаскивания')
    await touch('touchStart', area.y + area.height - 32)
    await expect(done).toBeVisible()
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    await touch('touchEnd')
    expect(await scroll()).toBe(0)
    expect(writes).toHaveLength(0)
    await done.tap()
    await expect(done).toBeHidden()

    await touch('touchStart', begin.y + 70)
    await expect(done).toBeVisible()
    await touch('touchMove', area.y + area.height - 12)
    await expect.poll(scroll).toBeGreaterThan(70)
    await touch('touchEnd')
    await expect.poll(() => writes.length).toBe(1)
    await done.tap()
    await expect(done).toBeHidden()
  }
  finally { await session.detach() }
})

test('Настройка числа с просмотром, перезагрузкой и отменой одной правки в журнале', async ({ app, page, isMobile }) => {
  const r = await seed(app)
  await overview(page, app)
  const { writes, previews } = watchRequests(page)
  const plain = card(page, third)
  const settings = await openWidgetSettings(page, plain, isMobile)
  const save = button(settings, 'Сохранить')
  await save.click()
  await expect(settings).toBeHidden()
  expect({ writes, previews }).toEqual({ writes: [], previews: [] })
  await openWidgetSettings(page, card(page, list), isMobile)
  await expect(settings.getByRole('combobox')).toHaveCount(0)
  await expect(settings.getByRole('group', { name: 'Цвет' })).toBeVisible()
  await expect(settings.getByTestId('widget-preview').getByRole('listitem', { includeHidden: true })).toHaveCount(5)
  await page.keyboard.press('Escape')
  await expect(settings).toBeHidden()
  await openWidgetSettings(page, plain, isMobile)
  const history = settings.getByTestId('widget-preview').locator('.widget-history')
  await button(settings, 'Зелёный').click()
  await expect(history).toBeVisible()
  await expect(button(settings, 'Линия')).toHaveAttribute('aria-pressed', 'true')
  await button(settings, 'Число').click()
  await expect(history).toHaveCount(0)
  const title = settings.getByRole('textbox', { name: 'Название' })
  await title.fill('Проверка')
  await settings.getByRole('combobox', { name: 'Число' }).selectOption({ label: 'Минуты' })
  await settings.getByRole('combobox', { name: 'Способ расчёта' }).selectOption('max')
  await button(settings, '30 дней').click()
  await button(settings, 'Столбики').click()
  await settings.getByRole('switch').click()
  await button(settings, 'Сливовый').click()
  const preview = settings.getByTestId('widget-preview')
  await expect(preview.getByTestId('widget-comparison')).toHaveText('+8 к прошлым 30 дням')
  await expect(preview.locator('svg.widget-history rect')).toHaveCount(6)
  await expect(preview.getByText('40 мин')).toBeVisible()
  expect(writes).toHaveLength(0)
  expect((await listWidgets({ pool: app.pool, sectionId: r.s! }))[2]?.title).toBe(third)
  await save.click()
  await expect(settings).toBeHidden()
  expect(writes).toHaveLength(1)
  expect(writes[0]!.commands).toMatchObject([{ op: 'configure', fieldId: r.m, method: 'max', period: '30',
    comparison: true, view: 'bar', background: 'plum', title: 'Проверка', expectedVersion: 1 }])
  await page.reload()
  await openSection(page, section)
  const edited = card(page, 'Проверка')
  await expect(edited.getByTestId('widget-comparison')).toHaveText('+8 к прошлым 30 дням')
  await expect(edited).toHaveAttribute('data-background', 'plum')
  await expect(edited.locator('svg.widget-history rect')).toHaveCount(6)
  await openJournal(page)
  const last = page.getByTestId('journal-entry').first()
  await expect(last.getByTestId('journal-section')).toHaveText(section)
  await expect(last).toContainText('Настройка обзора')
  await last.getByRole('button', { expanded: false }).click()
  await button(last, 'Отменить').click()
  await expect(last).toContainText('Отменено')
  await page.keyboard.press('Escape')
  await openSection(page, section)
  await expect(plain).toBeVisible()
  await expect(plain.getByTestId('widget-comparison')).toHaveCount(0)
  await expect(plain).toHaveAttribute('data-background', 'surface')
})

test('Ошибка просмотра и потеря ответа сохраняют выбор, повтор использует прежний clientId', async ({ app, page, isMobile }) => {
  await seed(app)
  await overview(page, app)
  const { writes } = watchRequests(page)
  const settings = await openWidgetSettings(page, card(page, first), isMobile)
  const started = Promise.withResolvers<undefined>()
  const release = Promise.withResolvers<undefined>()
  const done = Promise.withResolvers<undefined>()
  await page.route('**/api/widgets/preview', async (route) => {
    const response = await route.fetch()
    started.resolve(undefined)
    await release.promise
    if (!route.request().failure()) await route.fulfill({ response })
    done.resolve(undefined)
  }, { times: 1 })
  await button(settings, 'Столбики').click()
  await started.promise
  app.allowApiFailure('/api/widgets/preview', 503)
  await page.route('**/api/widgets/preview', route => route.fulfill({ status: 503, json: {} }), { times: 1 })
  await button(settings, 'Число').click()
  await expect(settings).toContainText('Не удалось обновить просмотр')
  await expect(button(settings, 'Число')).toHaveAttribute('aria-pressed', 'true')
  await button(settings, 'Повторить').click()
  await expect(settings.getByTestId('widget-preview').getByRole('img', { includeHidden: true })).toHaveCount(0)
  await expect(button(settings, 'Повторить')).toBeHidden()
  release.resolve(undefined)
  await done.promise
  await expect(settings.getByTestId('widget-preview').locator('.widget-history')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(button(settings, 'Не сохранять')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(button(settings, 'Не сохранять')).toBeHidden()
  app.allowApiFailure('/api/widgets', 'ERR_FAILED')
  const loseResponse = () => page.route('**/api/widgets', async route => {
    await expect(await route.fetch()).toBeOK()
    await route.abort()
  }, { times: 1 })
  await loseResponse()
  await button(settings, 'Сохранить').click()
  await expect(settings).toContainText('Не удалось сохранить')
  await expect(button(settings, 'Число')).toHaveAttribute('aria-pressed', 'true')
  await button(settings, 'Закрыть').click()
  await button(settings, 'Сохранить').click()
  await expect(settings).toBeHidden()
  expect(writes).toHaveLength(2)
  expect(writes[0]).toEqual(writes[1])
  await expect(card(page, first).getByRole('img')).toHaveCount(0)

  await openWidgetSettings(page, card(page, first), isMobile)
  await loseResponse()
  await button(settings, 'Действия с карточкой').click()
  await page.getByRole('menuitem', { name: 'Переместить позже' }).click()
  await expect(settings).toContainText('Не удалось сохранить')
  await button(settings, 'Повторить').click()
  await expect(settings).toBeHidden()
  expect(writes).toHaveLength(4)
  expect(writes[2]).toEqual(writes[3])
  await expect(cards(page).getByRole('heading')).toHaveText([second, first, third, list])
})

test('Сохранение отменяет таймер и начатый просмотр, после отказа просмотр догоняет правки', async ({ app, page, isMobile }) => {
  await seed(app)
  await overview(page, app)
  const settings = await openWidgetSettings(page, card(page, first), isMobile)
  const input = settings.getByRole('textbox', { name: 'Название' })
  const preview = settings.getByTestId('widget-preview')
  const { previews } = watchRequests(page)
  const release = Promise.withResolvers<undefined>()
  app.allowApiFailure('/api/widgets', 503)
  await page.route('**/api/widgets', async (route) => {
    await release.promise
    await route.fulfill({ status: 503, json: {} })
  }, { times: 1 })
  await page.clock.install()
  await page.clock.pauseAt(new Date(Date.now() + 2000))
  try {
    await input.fill('Первая правка')
    const saving = page.waitForRequest('**/api/widgets')
    await button(settings, 'Сохранить').click()
    await saving
    await page.clock.runFor(250)
    await expect(preview).toHaveAttribute('aria-busy', 'false')
    expect(previews).toHaveLength(0)
  }
  finally {
    release.resolve(undefined)
    await page.clock.resume()
  }
  await expect(preview).toContainText('Первая правка')
  await expect(input).toHaveValue('Первая правка')
  const held = Promise.withResolvers<undefined>()
  const started = Promise.withResolvers<undefined>()
  await page.route('**/api/widgets/preview', async (route) => {
    const response = await route.fetch()
    started.resolve(undefined)
    await held.promise
    if (!route.request().failure()) await route.fulfill({ response })
  }, { times: 1 })
  const committed = Promise.withResolvers<undefined>()
  await page.route('**/api/widgets', async (route) => {
    const response = await route.fetch()
    await committed.promise
    await route.fulfill({ response })
  }, { times: 1 })
  try {
    const pending = page.waitForRequest('**/api/widgets/preview')
    await input.fill('Вторая правка')
    const request = await pending
    await started.promise
    await button(settings, 'Сохранить').click()
    await expect.poll(() => request.failure()?.errorText).toContain('ERR_ABORTED')
    await expect(settings).toBeVisible()
  }
  finally {
    held.resolve(undefined)
    committed.resolve(undefined)
  }
  await expect(settings).toBeHidden()
  await expect(card(page, 'Вторая правка')).toBeVisible()
  expect(previews).toHaveLength(2)
})

test('Правка из другого окна не вытесняет набранное название и не перезаписывается', async ({ app, page, isMobile }) => {
  await seed(app)
  const other = await app.otherPage()
  await overview(page, app)
  await overview(other, app)
  const local = await openWidgetSettings(page, card(page, first), isMobile)
  const input = local.getByRole('textbox', { name: 'Название' })
  await input.fill('Черновик')
  await expect(local.getByTestId('widget-preview')).toContainText('Черновик')
  const remote = await openWidgetSettings(other, card(other, first), !isMobile)
  await remote.getByRole('textbox', { name: 'Название' }).fill('Сохранённое')
  await button(remote, 'Сохранить').click()
  await expect(remote).toBeHidden()
  await expect(local).toContainText('Карточку уже изменили')
  await expect(input).toHaveValue('Черновик')
  app.allowApiFailure('/api/widgets', 409)
  const rejected = page.waitForResponse('**/api/widgets')
  await button(local, 'Сохранить').click()
  expect((await rejected).status()).toBe(409)
  await expect(button(local, 'Закрыть')).toBeEnabled()
  await expect(local).toContainText('Карточку уже изменили')
  await expect(input).toHaveValue('Черновик')
  await page.keyboard.press('Escape')
  await button(local, 'Не сохранять').click()
  await expect(local).toBeHidden()
  const changed = card(page, 'Сохранённое')
  await expect(changed).toBeVisible()

  await test.step('Обновление по SSE не прерывает жест, сервер отклоняет перенос устаревшей версии', async () => {
    await openWidgetSettings(other, card(other, 'Сохранённое'), !isMobile)
    await remote.getByRole('textbox', { name: 'Название' }).fill('Новое имя')
    const destination = await card(page, second).boundingBox()
    if (!destination) throw new Error('Нет соседней карточки')
    await changed.hover({ position: { x: 35, y: 58 } })
    await page.mouse.down()
    await page.mouse.move(destination.x + 55, destination.y + 58, { steps: 10 })
    const headings = cards(page).getByRole('heading')
    await expect(headings).toHaveText([second, 'Сохранённое', third, list])
    const update = page.waitForResponse('**/api/overview?*')
    await button(remote, 'Сохранить').click()
    expect((await update).status()).toBe(200)
    await expect(headings).toHaveText([second, 'Сохранённое', third, list])
    const move = page.waitForResponse('**/api/widgets')
    await page.mouse.up()
    expect((await move).status()).toBe(409)
    await expect(page.getByTestId('section-overview')).toContainText('Карточку уже изменили')
    await expect(headings).toHaveText(['Новое имя', second, third, list])
  })
})
