import { randomUUID } from 'node:crypto'
import type { Locator, Request } from '@playwright/test'
import type { Pool } from 'pg'
import { applyPlan, saveChart } from '../server/engine'
import type { Query, TableFilter } from '../shared/query'
import { expect, openApp, openSection, test } from './server'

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
  return { collectionId: refs.receipts!, titleFieldId: refs.title!, dateFieldId: refs.date!, widgetFilters }
}

type TableRequest = Query & { tableFilter?: TableFilter }

function tableRequest(request: Request, collectionId: string): TableRequest | undefined {
  if (request.method() !== 'POST' || new URL(request.url()).pathname !== '/api/query') return
  const body = request.postDataJSON() as TableRequest
  if (body.collectionId === collectionId) return body
}

async function enterDate(control: Locator, iso: string) {
  const [year, month, day] = iso.split('-')
  for (const [part, digits] of Object.entries({ year, month, day })) {
    const segment = control.locator(`[data-segment="${part}"]`)
    await segment.focus()
    await segment.pressSequentially(digits!)
  }
}

test('поиск, период, итоги, страницы, полная запись и фильтр виджета', async ({ app, page, isMobile }) => {
  const { collectionId, titleFieldId, dateFieldId, widgetFilters } = await seedReceipts(app.pool)
  await page.clock.install({ time: current })
  await openApp(page, app)
  await openSection(page, 'Поставки')
  await page.getByRole('tab', { name: 'Приёмка', exact: true }).click()
  const records = page.getByTestId('records')
  const rows = isMobile ? records.getByTestId('record') : records.getByRole('row').filter({ has: page.getByTestId('record-actions') })
  const totals = records.getByTestId('table-filter-totals')
  const toggle = page.getByRole('button', { name: 'Поиск и отбор', exact: true })
  const search = records.getByRole('searchbox', { name: 'Поиск по тексту и связям', exact: true })
  const clearSearch = records.getByRole('button', { name: 'Очистить поиск', exact: true })
  const reset = records.getByRole('button', { name: 'Сбросить', exact: true })
  const from = page.getByLabel('Дата начала периода', { exact: true })
  const to = page.getByLabel('Дата конца периода', { exact: true })
  const dateChip = records.getByRole('group', { name: 'Условия отбора' }).getByRole('button', { name: new RegExp(`^${dateHeader}:`) })
  const dateFilter = async () => {
    await records.getByRole('button', { name: 'Условие', exact: true }).click()
    await page.getByRole('dialog').getByRole('button', { name: dateHeader, exact: true }).click()
  }

  await expect(rows).toHaveCount(30)
  await expect(totals).toHaveCount(0)
  await expect(search).toHaveCount(0)
  await toggle.press('Enter')
  await expect(search).toBeFocused()
  await expect(clearSearch).toHaveCount(0)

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
    await page.getByRole('button', { name: 'Действия с таблицей', exact: true }).tap()
    await page.getByRole('menuitem', { name: 'Порядок', exact: true }).tap()
    await page.getByRole('menuitemcheckbox', { name: 'Название ↑', exact: true }).tap()
  }
  else {
    await records.getByRole('button', { name: 'Название', exact: true }).click()
  }
  expect(tableRequest(await sorted, collectionId)).toMatchObject({
    tableFilter: { text: 'ПЛИТКА' }, offset: 0, orderBy: [{ key: titleFieldId, direction: 'asc' }],
  })
  await expect(rows).toHaveCount(30)
  await expect(totals).toContainText('34 записи')
  await expect(rows.first().getByText('Плитка декоративная', { exact: true })).toBeVisible()

  await search.fill('мастерск')
  await dateFilter()
  await enterDate(from, '2020-04-01')
  await enterDate(to, day)
  await expect(page.getByRole('dialog').getByRole('alert')).toHaveText('Конец периода раньше начала.')
  await expect(totals).toHaveCount(0)
  const period = page.waitForRequest(request => {
    const date = tableRequest(request, collectionId)?.tableFilter?.conditions?.[0]
    return date?.op === 'dates' && date.from === day && date.to === day
  })
  await enterDate(from, day)
  expect(tableRequest(await period, collectionId)?.tableFilter).toEqual({
    text: 'мастерск', conditions: [{ field: { fieldId: dateFieldId }, op: 'dates', from: day, to: day }],
  })
  await expect(rows).toHaveCount(2)
  await expect(totals).toContainText('2 записи')
  await expect(totals).toContainText('Стоимость 9 007 199 254 740 993,19 ₽')
  await expect(totals).toContainText('Стоимость 25,125 $')
  await expect(rows.getByText('Плитка декоративная', { exact: true })).toBeVisible()
  await expect(rows.getByText(title, { exact: true })).toBeVisible()

  await page.keyboard.press('Escape')
  await expect(from).toBeHidden()

  const receipt = rows.filter({ has: page.getByText(title, { exact: true }) })
  const amount = receipt.getByText('9 007 199 254 740 993,19 ₽', { exact: true })
  await expect(receipt.getByText('31 марта, 23:59', { exact: true })).toBeVisible()
  await expect(amount).toBeVisible()
  if (isMobile) {
    await expect(receipt).not.toContainText('62,5 кг')
    await receipt.tap()
  } else {
    await expect(page.getByTestId('chat-messages')).toBeVisible()
    await receipt.getByTestId('record-actions').click()
  }
  const dialog = page.getByRole('dialog', { name: 'Изменить запись', exact: true })
  await expect(dialog.getByLabel(noteHeader, { exact: true })).toHaveValue(note)
  await expect(dialog.getByLabel(weightHeader, { exact: true })).toHaveValue('62.5')
  await page.keyboard.press('Escape')
  const reopenRecord = isMobile ? receipt : receipt.getByTestId('record-actions')
  await expect(reopenRecord).toBeFocused()
  await reopenRecord.press('Enter')
  await expect(dialog.getByLabel('Название', { exact: true })).toHaveValue(title)
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()

  await dateChip.click()
  const calendar = page.getByRole('button', { name: 'Календарь: Дата начала периода', exact: true })
  if (isMobile) await calendar.tap()
  else await calendar.press('Enter')
  const firstDay = page.locator('[data-value="2020-03-01"]')
  await expect(firstDay).toBeVisible()
  if (isMobile) await firstDay.tap()
  else await firstDay.press('Enter')
  await expect(firstDay).toBeHidden()
  await expect(from.locator('[data-segment="day"]')).toHaveText('01')
  await page.keyboard.press('Escape')
  await search.fill('Краска')
  await search.focus()
  await expect(totals).toContainText('Стоимость 18 200,5 ₽')
  await expect(rows).toHaveCount(2)
  await search.press('Escape')
  await expect(toggle).toBeFocused()
  await expect(search).toBeHidden()
  await expect(totals).toContainText('2 записи')
  await toggle.click()
  await expect(reset).toHaveCount(0)
  await clearSearch.click()
  await expect(search).toBeFocused()
  await expect(search).toHaveValue('')
  await expect(clearSearch).toHaveCount(0)
  await expect(dateChip).toBeVisible()
  await expect(totals).toContainText('5 записей')
  await records.getByRole('button', { name: `Убрать условие: ${dateHeader}`, exact: true }).click()
  await dateFilter()
  await expect(from.locator('[data-segment="day"]')).toHaveAttribute('data-placeholder', '')
  await expect(to.locator('[data-segment="day"]')).toHaveAttribute('data-placeholder', '')
  await page.keyboard.press('Escape')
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
        try { await route.fulfill({ response }) }
        catch (error) {
          if (route.request().failure()?.errorText !== 'net::ERR_ABORTED') throw error
        }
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
      app.allowApiFailure('/api/query', 503)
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
  const source = records.getByRole('group', { name: 'Условия отбора' }).getByTestId('table-source-chip')
  await expect(source).toHaveText('Из карточки «Проверка упаковки»')
  await expect(rows).toHaveCount(1)
  await expect(search).toHaveCount(0)
  await toggle.click()
  const combined = page.waitForRequest(request => tableRequest(request, collectionId)?.tableFilter?.text === 'мастерская')
  await search.fill('мастерская')
  expect(tableRequest(await combined, collectionId)?.filters).toEqual(widgetFilters)
  await expect(totals).toContainText('1 запись')
  await expect(reset).toHaveCount(0)
  await source.getByRole('button', { name: 'Убрать источник «Проверка упаковки»', exact: true }).click()
  await expect(source).toHaveCount(0)
  await expect(totals).toContainText('34 записи')
  await expect(search).toHaveValue('мастерская')
})
