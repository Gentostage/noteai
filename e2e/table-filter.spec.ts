import { randomUUID } from 'node:crypto'
import type { Locator, Page, Request } from '@playwright/test'
import type { Pool } from 'pg'
import { applyPlan, saveChart } from '../server/engine'
import type { Query, TableFilter } from '../shared/query'
import { expect, test } from './server'

const title = 'Плитка для наружной отделки и реконструкции выставочного павильона'
const money = { amount: '9007199254740993.19', currency: 'RUB' }
const day = '2020-03-31'
const current = new Date('2020-04-04T12:00:00Z')
const dateHeader = 'Дата фактической приёмки материалов на складе'
const amountHeader = 'Стоимость'
const areaHeader = 'Площадь покрытия'
const weightHeader = 'Масса упаковки'
const noteHeader = 'Примечание при получении и последующем хранении'
const note = 'Нужна проверка защитной упаковки'

async function seedReceipts(pool: Pool) {
  const context = () => ({ pool, clientId: randomUUID(), now: current, source: 'Тест приёмки' })
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Поставки', ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Приёмка', ref: 'receipts' },
    { op: 'createCollection', sectionId: '$section', name: 'Поставщики', ref: 'suppliers' },
    { op: 'addField', collectionId: '$suppliers', name: 'Название', type: 'text', ref: 'supplierName' },
    { op: 'setTitleField', collectionId: '$suppliers', fieldId: '$supplierName' },
    { op: 'addField', collectionId: '$suppliers', name: areaHeader, type: 'decimal', unit: 'м²', aggregates: ['sum'], ref: 'catalogArea' },
    { op: 'addField', collectionId: '$suppliers', name: weightHeader, type: 'decimal', unit: 'кг', aggregates: ['sum'], ref: 'catalogWeight' },
    {
      op: 'createRecord', collectionId: '$suppliers', ref: 'studio',
      values: { $supplierName: 'Мастерская «Контур»', $catalogArea: '53', $catalogWeight: '65.75' },
    },
    { op: 'createRecord', collectionId: '$suppliers', ref: 'store', values: { $supplierName: 'Склад «Спектр»' } },
    { op: 'addField', collectionId: '$receipts', name: 'Название', type: 'text', ref: 'title' },
    { op: 'addField', collectionId: '$receipts', name: 'Поставщик', type: 'link', targetCollectionId: '$suppliers', ref: 'supplier' },
    { op: 'addField', collectionId: '$receipts', name: dateHeader, type: 'datetime', ref: 'date' },
    { op: 'addField', collectionId: '$receipts', name: amountHeader, type: 'money', ref: 'amount' },
    { op: 'addField', collectionId: '$receipts', name: areaHeader, type: 'decimal', unit: 'м²', ref: 'area' },
    { op: 'addField', collectionId: '$receipts', name: weightHeader, type: 'decimal', unit: 'кг', ref: 'weight' },
    { op: 'addField', collectionId: '$receipts', name: noteHeader, type: 'text', ref: 'note' },
    { op: 'setTitleField', collectionId: '$receipts', fieldId: '$title' },
    { op: 'setEvent', collectionId: '$receipts', event: { dateFieldId: '$date', valueFieldId: '$amount', labelFieldId: '$title' } },
    {
      op: 'createRecord', collectionId: '$receipts', values: {
        $title: title, $date: '2020-03-31T20:59:00Z', $amount: money, $area: '50.5',
        $weight: '62.5', $supplier: '$studio', $note: note,
      },
    },
    {
      op: 'createRecord', collectionId: '$receipts', values: {
        $title: 'Плитка декоративная', $date: '2020-03-30T21:00:00Z',
        $amount: { amount: '25.125', currency: 'USD' }, $area: '2.5', $weight: '3.25', $supplier: '$studio',
      },
    },
    {
      op: 'createRecord', collectionId: '$receipts', values: {
        $title: 'Плитка для балкона', $date: '2020-03-31T21:00:00Z', $amount: { amount: '10', currency: 'RUB' }, $supplier: '$studio',
      },
    },
    {
      op: 'createRecord', collectionId: '$receipts', values: {
        $title: 'Керамика ручной работы', $date: '2020-03-31T12:00:00Z', $amount: { amount: '45', currency: 'RUB' }, $supplier: '$store',
      },
    },
    {
      op: 'createRecord', collectionId: '$receipts', values: {
        $title: 'Краска для стен', $date: '2020-03-20T08:30:00Z', $amount: { amount: '5800', currency: 'RUB' }, $supplier: '$store',
      },
    },
    {
      op: 'createRecord', collectionId: '$receipts', values: {
        $title: 'Краска для фасада', $date: '2020-03-23T12:20:00Z', $amount: { amount: '12400.5', currency: 'RUB' }, $supplier: '$store',
      },
    },
    ...Array.from({ length: 31 }, (_, index) => ({
      op: 'createRecord', collectionId: '$receipts', values: {
        $title: `Плитка резервная №${index + 1}`, $date: '2020-04-02T09:30:00Z',
        $amount: { amount: '5', currency: 'RUB' }, $area: '1', $weight: '2', $supplier: '$studio',
      },
    })),
  ], context())
  const widgetFilters = [{ field: { fieldId: refs.note! }, op: 'eq', value: note }]
  await saveChart({
    sectionId: refs.section, title: 'Проверка упаковки', type: 'number',
    query: { collectionId: refs.receipts, filters: widgetFilters, aggregates: [{ key: 'total', op: 'count' }] },
  }, context())
  return { collectionId: refs.receipts!, titleFieldId: refs.title!, widgetFilters }
}

async function openReceipts(page: Page, origin: string, password: string) {
  // Дата воспроизводима, но время между всплытием событий и обработчиками Vue должно идти.
  await page.clock.install({ time: current })
  await page.goto(origin)
  await page.getByLabel('Пароль', { exact: true }).fill(password)
  await page.getByRole('button', { name: 'Войти', exact: true }).click()
  await page.getByRole('button', { name: 'Поставки', exact: true }).click()
  await page.getByRole('tab', { name: 'Приёмка', exact: true }).click()
  return page.getByTestId('records')
}

type TableRequest = Query & { tableFilter?: TableFilter }

function tableRequest(request: Request, collectionId: string): TableRequest | undefined {
  if (request.method() !== 'POST' || new URL(request.url()).pathname !== '/api/query') return
  const body = request.postDataJSON() as TableRequest
  if (body.collectionId === collectionId) return body
}

async function overflow(target: Locator) {
  return target.evaluate(element => element.scrollWidth - element.clientWidth)
}

async function enterDate(control: Locator, iso: string) {
  const [year, month, day] = iso.split('-')
  for (const [part, digits] of Object.entries({ year, month, day })) {
    const segment = control.locator(`[data-segment="${part}"]`)
    await segment.focus()
    await segment.pressSequentially(digits!)
  }
}

test('поиск, период, итоги, страницы и фильтр виджета', async ({ app, page, isMobile }) => {
  const { collectionId, titleFieldId, widgetFilters } = await seedReceipts(app.pool)
  const records = await openReceipts(page, app.origin, app.password)
  const rows = isMobile ? records.getByTestId('record') : records.getByRole('row').filter({ has: page.getByTestId('record-actions') })
  const totals = records.getByTestId('table-filter-totals')
  const toggle = page.getByRole('button', { name: 'Поиск и период', exact: true })
  const search = records.getByRole('searchbox', { name: 'Поиск по тексту и связям', exact: true })
  const from = records.getByLabel('Дата начала периода', { exact: true })
  const to = records.getByLabel('Дата конца периода', { exact: true })

  await expect(rows).toHaveCount(30)
  await expect(totals).toHaveCount(0)
  await expect(search).toHaveCount(0)
  await toggle.press('Enter')
  await expect(search).toBeFocused()

  await search.fill('  ПЛИТКА  ')
  await expect(totals).toContainText('34 записи')
  await expect(rows).toHaveCount(30)
  const append = page.waitForRequest(request => tableRequest(request, collectionId)?.offset === 30)
  await records.getByRole('button', { name: 'Загрузить ещё' }).click()
  expect(tableRequest(await append, collectionId)?.tableFilter).toEqual({ text: 'ПЛИТКА' })
  await expect(rows).toHaveCount(34)
  await expect(totals).toContainText('34 записи')

  const sorted = page.waitForRequest(request => tableRequest(request, collectionId)?.orderBy?.[0]?.key === titleFieldId)
  if (isMobile) {
    await page.getByRole('button', { name: 'Настройки', exact: true }).tap()
    await page.getByRole('menuitem', { name: 'Сортировка', exact: true }).tap()
    await page.getByRole('menuitem', { name: 'Название ↑', exact: true }).tap()
  }
  else {
    await records.getByRole('button', { name: 'Название', exact: true }).click()
  }
  expect(tableRequest(await sorted, collectionId)).toMatchObject({
    tableFilter: { text: 'ПЛИТКА' }, offset: 0, orderBy: [{ key: titleFieldId, direction: 'asc' }],
  })
  await expect(rows).toHaveCount(30)
  await expect(totals).toContainText('34 записи')

  await search.fill('мастерск')
  await enterDate(from, '2020-04-01')
  await enterDate(to, day)
  await expect(records.getByRole('alert')).toHaveText('Конец периода раньше начала.')
  await expect(totals).toHaveCount(0)
  const period = page.waitForRequest(request => {
    const filter = tableRequest(request, collectionId)?.tableFilter
    return filter?.from === day && filter.to === day
  })
  await enterDate(from, day)
  expect(tableRequest(await period, collectionId)?.tableFilter).toEqual({ text: 'мастерск', from: day, to: day })
  await expect(rows).toHaveCount(2)
  await expect(totals).toContainText('2 записи')
  await expect(totals).toContainText('Стоимость 9 007 199 254 740 993,19 ₽')
  await expect(totals).toContainText('Стоимость 25,125 $')
  await expect(rows.getByText('Плитка декоративная', { exact: true })).toBeVisible()
  await expect(rows.getByText(title, { exact: true })).toBeVisible()

  const viewport = page.viewportSize()!
  if (isMobile) {
    await page.setViewportSize({ width: 360, height: 800 })
    await expect.poll(() => overflow(records)).toBeLessThanOrEqual(1)
    await expect(from).toBeVisible()
    await expect(to).toBeVisible()
  }
  const calendar = records.getByRole('button', { name: 'Календарь: Дата начала периода', exact: true })
  if (isMobile) await calendar.tap()
  else await calendar.press('Enter')
  const firstDay = page.locator('[data-value="2020-03-01"]')
  await expect(firstDay).toBeInViewport({ ratio: 1 })
  if (isMobile) await firstDay.tap()
  else await firstDay.press('Enter')
  await expect(firstDay).toBeHidden()
  await expect(from.locator('[data-segment="day"]')).toHaveText('01')
  if (isMobile) await page.setViewportSize(viewport)
  await search.fill('Краска')
  await search.focus()
  await expect(totals).toContainText('Стоимость 18 200,5 ₽')
  await expect(rows).toHaveCount(2)
  await page.evaluate(async () => { await document.fonts.ready })
  for (const theme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: theme })
    await expect.poll(() => page.locator('html').evaluate(html => html.classList.contains('dark'))).toBe(theme === 'dark')
    await expect.poll(() => overflow(records)).toBeLessThanOrEqual(1)
    await totals.scrollIntoViewIfNeeded()
    await page.screenshot({
      path: `.data/screenshots/table-filter/${viewport.width}/${theme}.png`, animations: 'disabled', caret: 'hide',
    })
  }
  await search.press('Escape')
  await expect(toggle).toBeFocused()
  await expect(search).toBeHidden()
  await expect(totals).toContainText('2 записи')
  await toggle.click()
  await records.getByRole('button', { name: 'Сбросить отбор', exact: true }).click()
  await expect(search).toBeFocused()
  await expect(from.locator('[data-segment="day"]')).toHaveAttribute('data-placeholder', '')
  await expect(to.locator('[data-segment="day"]')).toHaveAttribute('data-placeholder', '')
  await expect(totals).toHaveCount(0)

  const release = Promise.withResolvers<undefined>()
  const started = Promise.withResolvers<undefined>()
  const finished = Promise.withResolvers<undefined>()
  let simulateError = true
  await page.route('**/api/query', async (route) => {
    const filter = tableRequest(route.request(), collectionId)?.tableFilter
    if (filter?.text === 'декоративная') {
      try {
        const response = await route.fetch()
        expect(response.ok()).toBe(true)
        started.resolve(undefined)
        await release.promise
        await route.fulfill({ response }).catch(() => undefined)
      }
      catch (error) {
        started.reject(error)
        throw error
      }
      finally {
        finished.resolve(undefined)
      }
      return
    }
    if (filter?.text === 'неизвестный материал' && simulateError) {
      simulateError = false
      await route.fulfill({ status: 503, json: { error: { code: 'UNAVAILABLE', message: 'Запрос временно недоступен.' } } })
      return
    }
    await route.continue()
  })
  try {
    await search.fill('декоративная')
    await started.promise
    await search.fill('неизвестный материал')
    await expect(records.getByText('Запрос временно недоступен.', { exact: true })).toBeVisible()
    await expect(totals).toHaveCount(0)
    await records.getByRole('button', { name: 'Повторить', exact: true }).click()
    await expect(totals).toHaveText('0 записей')
    await expect(records.getByText('По этому отбору записей нет.')).toBeVisible()
    release.resolve(undefined)
    await finished.promise
    await expect(totals).toHaveText('0 записей')
  }
  finally { release.resolve(undefined) }

  await page.getByRole('tab', { name: 'Поставщики', exact: true }).click()
  await expect(search).toHaveCount(0)
  await toggle.click()
  await expect(search).toHaveValue('')
  await expect(records.getByRole('group', { name: 'Период', exact: true })).toHaveCount(0)
  await search.fill('контур')
  await expect(totals).toContainText('1 запись')
  await expect(totals).toContainText(`${areaHeader} 53 м²`)
  await expect(totals).toContainText(`${weightHeader} 65,75 кг`)
  await page.getByRole('tab', { name: 'Обзор', exact: true }).click()
  await page.getByRole('article', { name: 'Проверка упаковки', exact: true }).getByTestId('widget-open').click()
  await expect(page.getByTestId('widget-filters')).toContainText('Проверка упаковки')
  await expect(rows).toHaveCount(1)
  await expect(search).toHaveCount(0)
  await toggle.click()
  const combined = page.waitForRequest(request => tableRequest(request, collectionId)?.tableFilter?.text === 'мастерская')
  await search.fill('мастерская')
  expect(tableRequest(await combined, collectionId)?.filters).toEqual(widgetFilters)
  await expect(totals).toContainText('1 запись')
  await page.getByTestId('widget-filters').getByRole('button', { name: 'Сбросить фильтры', exact: true }).click()
  await expect(totals).toContainText('34 записи')
  await expect(search).toHaveValue('мастерская')
})

test('полная запись из узкой карточки и таблицы шириной 480–900 px при открытом чате', async ({ app, page, isMobile }) => {
  const { collectionId } = await seedReceipts(app.pool)
  const records = await openReceipts(page, app.origin, app.password)
  const search = records.getByRole('searchbox')
  await page.getByRole('button', { name: 'Поиск и период', exact: true }).click()
  const matching = page.waitForRequest(request => tableRequest(request, collectionId)?.tableFilter?.text === 'реконструкции')
  await search.fill('реконструкции')
  await matching
  await expect(records.getByTestId('table-filter-totals')).toContainText('1 запись')
  await search.press('Escape')
  await page.evaluate(async () => { await document.fonts.ready })

  const row = isMobile ? records.getByTestId('record') : records.getByRole('row').filter({ has: page.getByTestId('record-actions') })
  const date = row.getByText('31 марта, 23:59', { exact: true })
  const amount = row.getByText('9 007 199 254 740 993,19 ₽', { exact: true })
  if (isMobile) {
    for (const width of [390, 360]) {
      await page.setViewportSize({ width, height: 800 })
      await expect(row.getByText(title, { exact: true })).toBeVisible()
      await expect(date).toBeVisible()
      await expect(amount).toBeVisible()
      await expect(row).not.toContainText('62,5 кг')
      await expect.poll(() => overflow(row)).toBeLessThanOrEqual(1)
    }
    await row.tap()
  }
  else {
    const optional = records.getByRole('columnheader', { name: weightHeader, exact: true })

    for (const [viewportWidth, recordsWidth] of [[1040, 480], [1440, 728], [1661, 900]] as const) {
      await page.setViewportSize({ width: viewportWidth, height: 960 })
      await expect(page.getByTestId('chat-pane').getByRole('textbox', { name: 'Сообщение', exact: true })).toBeVisible()
      await expect.poll(async () => Math.abs((await records.boundingBox())!.width - recordsWidth)).toBeLessThanOrEqual(2)
      if (recordsWidth === 480) await expect(optional).toHaveCount(0)
      else await expect(optional).toBeVisible()
      await expect(records.getByRole('columnheader', { name: dateHeader, exact: true })).toBeVisible()
      await expect(records.getByRole('columnheader', { name: amountHeader, exact: true })).toBeVisible()
      await expect(row.getByText(title, { exact: true })).toBeVisible()
      await expect.poll(() => overflow(records.getByRole('table').locator('..'))).toBeLessThanOrEqual(1)
      const values = recordsWidth === 480 ? [date, amount] : [date, amount, row.getByText('62,5 кг', { exact: true })]
      for (const value of values) {
        await expect(value).toBeVisible()
        const geometry = await value.evaluate((element) => {
          const text = document.createRange()
          text.selectNodeContents(element)
          const lines = [...text.getClientRects()]
          const cell = element.closest('td')!.getBoundingClientRect()
          return { count: lines.length, inside: lines.every(line => line.left >= cell.left && line.right <= cell.right + 1) }
        })
        expect(geometry).toEqual({ count: 1, inside: true })
      }
    }

    await page.setViewportSize({ width: 1040, height: 960 })
    await expect(optional).toHaveCount(0)
    await amount.click()
  }
  const dialog = page.getByRole('dialog', { name: 'Изменить запись', exact: true })
  await expect(dialog.getByLabel(noteHeader, { exact: true })).toHaveValue(note)
  await expect(dialog.getByLabel(weightHeader, { exact: true })).toHaveValue('62.5')
  await page.keyboard.press('Escape')
  await expect(row).toBeFocused()
  await row.press('Enter')
  await expect(dialog.getByLabel('Название', { exact: true })).toHaveValue(title)
})
