import { randomUUID } from 'node:crypto'
import { today } from '@internationalized/date'
import type { Locator, Page } from '@playwright/test'
import type { Pool } from 'pg'
import { applyPlan, changeWidgets } from '../server/engine'
import type { Query, TableFilter } from '../shared/query'
import { expect, openApp, openSection, test } from './server'

const distribution = 'Объём за месяц по цехам'
const barChart = 'Будущий тираж по районам'
const tableChart = 'Проверка партий без цеха'
const timeZone = 'Europe/Moscow'

async function seedProduction(pool: Pool) {
  const context = () => ({ pool, clientId: randomUUID(), timeZone, source: 'Тест переходов из виджетов' })
  const day = today(timeZone)
  const current = day.toString()
  const past = day.set({ day: 1 }).subtract({ days: 1 }).toString()
  const future = day.add({ days: 2 }).toString()
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Производство', ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Цеха', ref: 'shops' },
    { op: 'addField', collectionId: '$shops', name: 'Название', type: 'text', ref: 'shopName' },
    { op: 'addField', collectionId: '$shops', name: 'Район', type: 'text', ref: 'district' },
    { op: 'setTitleField', collectionId: '$shops', fieldId: '$shopName' },
    { op: 'createRecord', collectionId: '$shops', ref: 'north', values: { $shopName: 'Сосна', $district: 'Север' } },
    { op: 'createCollection', sectionId: '$section', name: 'Партии', ref: 'batches' },
    { op: 'addField', collectionId: '$batches', name: 'Название', type: 'text', ref: 'title' },
    { op: 'addField', collectionId: '$batches', name: 'Дата', type: 'date', ref: 'date' },
    { op: 'addField', collectionId: '$batches', name: 'Объём', type: 'integer', aggregates: ['sum'], ref: 'size' },
    { op: 'addField', collectionId: '$batches', name: 'Цех', type: 'link', targetCollectionId: '$shops', ref: 'shop' },
    { op: 'addField', collectionId: '$batches', name: 'Проверено', type: 'boolean', ref: 'checked' },
    { op: 'setTitleField', collectionId: '$batches', fieldId: '$title' },
    { op: 'setEvent', collectionId: '$batches', event: { dateFieldId: '$date', valueFieldId: '$size' } },
    { op: 'createRecord', collectionId: '$batches', values: { $title: 'Рамка из рейки', $date: current, $size: 20, $shop: '$north', $checked: true } },
    { op: 'createRecord', collectionId: '$batches', values: { $title: 'Полка из фанеры', $date: current, $size: 15, $shop: '$north', $checked: true } },
    { op: 'createRecord', collectionId: '$batches', values: { $title: 'Возврат за рейку', $date: current, $size: -4, $shop: '$north', $checked: false } },
    { op: 'createRecord', collectionId: '$batches', values: { $title: 'Прошлый заказ', $date: past, $size: 80, $shop: '$north' } },
    { op: 'createRecord', collectionId: '$batches', values: { $title: 'Будущий тираж', $date: future, $size: 100, $shop: '$north' } },
    { op: 'createRecord', collectionId: '$batches', values: { $title: 'Клей для пробника', $date: current, $size: 7 } },
    { op: 'createRecord', collectionId: '$batches', values: { $title: 'Черновик без цеха', $date: current, $size: 8, $checked: false } },
  ], context())
  const sectionId = refs.section!
  const collectionId = refs.batches!
  const size = { fieldId: refs.size! }
  const shop = { fieldId: refs.shop! }
  const district = { fieldId: refs.district!, via: refs.shop! }
  const checked = { fieldId: refs.checked! }
  const positive = { field: size, op: 'gt', value: 0 } as const
  const month = { field: { fieldId: refs.date! }, op: 'inDateRange', value: { kind: 'thisMonth' } } as const
  const planned = { field: { fieldId: refs.title! }, op: 'eq', value: 'Будущий тираж' } as const
  const sum = { key: 'total', op: 'sum', field: size } as const
  const { refs: widgets } = await changeWidgets([
    {
      op: 'create', sectionId, title: barChart, template: 'chart', chartType: 'bar', bindings: {
        data: { kind: 'query', query: {
          collectionId, timeline: 'all', filters: [planned], groupBy: [{ key: 'district', field: district }], aggregates: [sum],
        } },
      },
    },
    {
      op: 'create', sectionId, title: tableChart, template: 'chart', chartType: 'table', bindings: {
        data: { kind: 'query', query: {
          collectionId, filters: [{ field: shop, op: 'isNull' }], groupBy: [{ key: 'checked', field: checked }],
          aggregates: [{ key: 'count', op: 'count' }],
        } },
      },
    },
    {
      op: 'create', sectionId, title: distribution, template: 'list', bindings: {
        data: { kind: 'query', query: {
          collectionId, timeline: 'current', filters: [month, positive], groupBy: [{ key: 'shop', field: shop }], aggregates: [sum],
        } },
      },
    },
  ], context())
  await changeWidgets([{ op: 'pin', sectionId, widgetId: widgets.widget, expectedVersion: 1, pinned: true }], context())
  return { collectionId, shop, checked, district, size, month, positive, planned, north: refs.north! }
}

function nextDetail(page: Page, collectionId: string) {
  return page.waitForRequest((request) => {
    if (request.method() !== 'POST' || new URL(request.url()).pathname !== '/api/query') return false
    const query = request.postDataJSON() as Query & { tableFilter?: TableFilter }
    return query.collectionId === collectionId && Boolean(query.tableFilter?.metric)
  })
}

async function barPosition(canvas: Locator) {
  // При смене вкладки ECharts сначала рисует на узком canvas, а затем подгоняет его под карточку.
  await canvas.click({ trial: true })
  const point = () => canvas.evaluate((element) => {
    if (!(element instanceof HTMLCanvasElement)) return
    if (element.clientWidth !== element.closest('[role="img"]')?.clientWidth) return
    const width = element.width
    const height = element.height
    const data = element.getContext('2d')?.getImageData(0, 0, width, height).data
    if (!data) return
    // В графике одна синяя полоса. Берём её центр из отрисованного canvas с учётом масштаба устройства.
    let left = width
    let right = 0
    let top = height
    let bottom = 0
    for (let y = 0; y < height; y += 2) {
      for (let x = 0; x < width; x += 2) {
        const offset = (y * width + x) * 4
        const red = data[offset]!
        const green = data[offset + 1]!
        const blue = data[offset + 2]!
        if (data[offset + 3] !== 255 || blue <= red + 60 || blue <= green + 35) continue
        left = Math.min(left, x)
        right = Math.max(right, x)
        top = Math.min(top, y)
        bottom = Math.max(bottom, y)
      }
    }
    if (right <= left || bottom <= top) return
    return { x: (left + right) * element.clientWidth / (2 * width), y: (top + bottom) * element.clientHeight / (2 * height) }
  })
  let position: Awaited<ReturnType<typeof point>>
  await expect.poll(async () => {
    position = await point()
    return Boolean(position)
  }).toBe(true)
  return position!
}

test('строка распределения, столбик и строка сводной таблицы открывают записи с тем же итогом', async ({ app, page, isMobile }) => {
  const { collectionId, shop, checked, district, size, month, positive, planned, north } = await seedProduction(app.pool)
  await openApp(page, app)
  const article = (title: string) => page.getByRole('article', { name: title, exact: true })
  const tab = (name: string) => page.getByRole('tab', { name, exact: true })
  const records = page.getByTestId('records')
  const rows = isMobile ? records.getByTestId('record') : records.getByRole('row').filter({ has: page.getByTestId('record-actions') })
  const totals = records.getByTestId('table-filter-totals')
  const conditions = records.getByRole('group', { name: 'Условия отбора' })
  const source = conditions.getByTestId('table-source-chip')
  const chip = (name: string) => conditions.getByRole('button', { name, exact: true })
  const reset = chip('Сбросить')
  const activate = (item: Locator) => isMobile ? item.tap() : item.click()

  await test.step('Строка распределения открывает цех, сохраняет период и ограничение по знаку', async () => {
    await openSection(page, 'Производство')
    const item = article(distribution).getByRole('listitem').filter({ hasText: 'Сосна' })
    await expect(item.getByText('35', { exact: true })).toBeVisible()
    const request = nextDetail(page, collectionId)
    await activate(item.getByRole('button', { name: 'Открыть записи · Сосна · 35', exact: true }))
    expect((await request).postDataJSON()).toMatchObject({
      timeline: 'current', filters: [positive], tableFilter: { conditions: [{ field: shop, op: 'in', values: [north] }, month] },
    })
    await expect(tab('Партии')).toHaveAttribute('aria-selected', 'true')
    await expect(chip('Цех: Сосна')).toBeVisible()
    await expect(chip('Дата: Этот месяц')).toBeVisible()
    await expect(source).toHaveText(`Из карточки «${distribution}»`)
    await expect(conditions.getByRole('button').first()).toHaveAccessibleName(`Убрать источник «${distribution}»`)
    await expect(conditions.getByRole('button').last()).toHaveAccessibleName('Сбросить')
    await expect(totals).toContainText('2 записи')
    await expect(totals).toContainText('Объём 35')
    await expect(rows).toHaveCount(2)
    for (const name of ['Рамка из рейки', 'Полка из фанеры']) await expect(rows.getByText(name, { exact: true })).toBeVisible()

    await activate(chip(`Убрать источник «${distribution}»`))
    await expect(source).toBeHidden()
    await expect(chip('Цех: Сосна')).toBeVisible()
    await expect(chip('Дата: Этот месяц')).toBeVisible()
    await expect(rows.getByText('Возврат за рейку', { exact: true })).toBeVisible()
    await expect(rows.getByText('Прошлый заказ', { exact: true })).toHaveCount(0)
  })

  await test.step('На Главной пустая группа открывает партии без цеха', async () => {
    await openSection(page, 'Главная')
    const item = article(distribution).getByRole('listitem').filter({ hasText: '—' })
    await expect(item.getByText('15', { exact: true })).toBeVisible()
    const request = nextDetail(page, collectionId)
    await activate(item.getByRole('button', { name: 'Открыть записи · — · 15', exact: true }))
    expect((await request).postDataJSON()).toMatchObject({
      timeline: 'current', filters: [positive], tableFilter: { conditions: [{ field: shop, op: 'isNull' }, month] },
    })
    await expect(tab('Партии')).toHaveAttribute('aria-selected', 'true')
    await expect(chip('Цех: Пусто')).toBeVisible()
    await expect(chip('Дата: Этот месяц')).toBeVisible()
    await expect(totals).toContainText('2 записи')
    await expect(totals).toContainText('Объём 15')
    await expect(rows).toHaveCount(2)
    for (const name of ['Клей для пробника', 'Черновик без цеха']) await expect(rows.getByText(name, { exact: true })).toBeVisible()

    await activate(reset)
    await expect(source).toHaveCount(0)
    await expect(conditions).toHaveCount(0)
    await expect(totals).toHaveCount(0)
    await expect(rows).toHaveCount(7)
  })

  await test.step('Столбик открывает будущую партию и показывает путь связанного поля', async () => {
    await tab('Обзор').click()
    const canvas = article(barChart).getByRole('img', { name: barChart, exact: true }).locator('canvas').first()
    const position = await barPosition(canvas)
    const request = nextDetail(page, collectionId)
    if (isMobile) await canvas.tap({ position })
    else await canvas.click({ position })
    expect((await request).postDataJSON()).toMatchObject({
      timeline: 'all', filters: [planned],
      tableFilter: { conditions: [{ field: district, op: 'eq', value: 'Север' }], metric: { op: 'sum', field: size } },
    })
    await expect(tab('Партии')).toHaveAttribute('aria-selected', 'true')
    await expect(chip('Цех → Район: «Север»')).toBeVisible()
    await expect(source).toHaveText(`Из карточки «${barChart}»`)
    await expect(totals).toContainText('1 запись')
    await expect(totals).toContainText('Объём 100')
    await expect(rows).toHaveCount(1)
    await expect(rows.getByText('Будущий тираж', { exact: true })).toBeVisible()
    await expect(rows.getByRole('img', { name: 'План', exact: true }).first()).toBeVisible()
  })

  await test.step('Сводная таблица открывает пустую группу с прежним ограничением по цеху', async () => {
    await tab('Обзор').click()
    const table = article(tableChart).getByTestId('chart-table')
    const item = table.getByRole('row').filter({ has: page.getByRole('cell', { name: '—', exact: true }) })
    await expect(item.getByRole('cell', { name: '1', exact: true })).toBeVisible()
    const request = nextDetail(page, collectionId)
    if (isMobile) await item.getByRole('cell', { name: '—', exact: true }).tap()
    else await item.press('Enter')
    expect((await request).postDataJSON()).toMatchObject({
      tableFilter: { conditions: [{ field: checked, op: 'isNull' }, { field: shop, op: 'isNull' }], metric: { op: 'count' } },
    })
    await expect(tab('Партии')).toHaveAttribute('aria-selected', 'true')
    await expect(chip('Проверено: Пусто')).toBeVisible()
    await expect(chip('Цех: Пусто')).toBeVisible()
    await expect(totals).toHaveText('1 запись')
    await expect(rows).toHaveCount(1)
    await expect(rows.getByText('Клей для пробника', { exact: true })).toBeVisible()
  })

  await test.step('«Все» сбрасывает источник, условия, группы и поиск после сохранения отбора', async () => {
    const search = conditions.getByRole('searchbox', { name: 'Поиск по тексту и связям', exact: true })
    const groups = records.getByTestId('table-group')
    const dialog = page.getByRole('dialog')
    await activate(page.getByRole('button', { name: 'Поиск и отбор', exact: true }))
    await search.fill('пробника')
    await activate(page.getByRole('button', { name: 'Действия с таблицей', exact: true }))
    await activate(page.getByRole('menuitem', { name: 'Группы', exact: true }))
    await activate(page.getByRole('menuitemcheckbox', { name: 'Цех', exact: true }))
    await expect(groups).toHaveCount(1)
    await activate(chip('Сохранить'))
    await dialog.getByRole('textbox', { name: 'Название отбора' }).fill('Непроверенные')
    await activate(dialog.getByRole('button', { name: 'Сохранить', exact: true }))
    const saved = records.getByRole('group', { name: 'Сохранённые отборы' })
    const all = saved.getByRole('button', { name: 'Все', exact: true })
    const unchecked = saved.getByRole('button', { name: 'Непроверенные', exact: true })
    await expect(unchecked).toHaveAttribute('aria-pressed', 'true')
    await expect(source).toHaveText(`Из карточки «${tableChart}»`)
    await expect(search).toHaveValue('пробника')
    await expect(reset).toHaveCount(0)
    await activate(all)
    await expect(all).toHaveAttribute('aria-pressed', 'true')
    await expect(search).toHaveValue('')
    await expect(source).toHaveCount(0)
    await expect(chip('Проверено: Пусто')).toHaveCount(0)
    await expect(chip('Цех: Пусто')).toHaveCount(0)
    await expect(groups).toHaveCount(0)
    await expect(rows).toHaveCount(7)
    await activate(unchecked)
    await expect(unchecked).toHaveAttribute('aria-pressed', 'true')
    await expect(chip('Проверено: Пусто')).toBeVisible()
    await expect(chip('Цех: Пусто')).toBeVisible()
    await expect(groups).toHaveCount(1)
    await expect(source).toHaveCount(0)
    await expect(search).toHaveValue('')
  })
})
