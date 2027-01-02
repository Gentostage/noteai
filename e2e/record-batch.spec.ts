import { randomUUID } from 'node:crypto'
import type { Locator, Page } from '@playwright/test'
import { applyPlan, readRecordSelection, runQuery } from '../server/engine'
import type { Plan } from '../shared/commands'
import type { RecordBatch } from '../shared/record-batch'
import { button, headers } from './entries'
import { expect, openApp, openJournal, openSection, test, type App } from './server'

async function open(page: Page) {
  await openSection(page, 'Переплёт')
  await page.getByRole('tab', { name: 'Тетради', exact: true }).click()
  await expect(page.getByTestId('records').locator('[data-record-id]').first()).toBeVisible()
}

async function setup(page: Page, app: App, many = false) {
  const extra: Plan = many ? Array.from({ length: 31 }, (_, i) => ({
    op: 'createRecord', collectionId: '$c', values: { $title: 'Образец ' + i, $kind: '$gray', $pages: 24 },
  })) : []
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Переплёт', ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Тетради', ref: 'c' },
    { op: 'addField', collectionId: '$c', name: 'Название', type: 'text', ref: 'title' },
    { op: 'addField', collectionId: '$c', name: 'Цвет', type: 'choice', ref: 'kind' },
    { op: 'addOption', fieldId: '$kind', name: 'Серый', ref: 'gray' },
    { op: 'addField', collectionId: '$c', name: 'Листов', type: 'integer', required: true, ref: 'pages' },
    ...extra,
    { op: 'createRecord', collectionId: '$c', ref: 'a', values: { $title: 'Блокнот', $kind: '$gray', $pages: 12 } },
    { op: 'createRecord', collectionId: '$c', ref: 'b', values: { $title: 'Брошюра', $pages: 16 } },
    { op: 'createCollection', sectionId: '$s', name: 'Вкладыши', ref: 'parts' },
    { op: 'addField', collectionId: '$parts', name: 'Тетрадь', type: 'link', targetCollectionId: '$c', ref: 'parent' },
    { op: 'addField', collectionId: '$parts', name: 'Номер', type: 'integer', ref: 'number' },
    { op: 'setInside', fieldId: '$parent', inside: {} },
    { op: 'createRecord', collectionId: '$parts', values: { $parent: '$a', $number: 7 } },
  ], { pool: app.pool, clientId: randomUUID(), source: 'Тест выбора' })
  await openApp(page, app)
  await open(page)
  const records = page.getByTestId('records')
  const rows = records.locator('[data-record-id]')
  const row = (key: 'a' | 'b') => records.locator(`[data-record-id="${refs[key]}"]`)
  const bar = page.getByRole('toolbar', { name: 'Выбранные записи' })
  const menu = async (label: string) => {
    await button(page, 'Действия с таблицей').click()
    await page.getByRole('menuitem', { name: label, exact: true }).click()
  }
  const choose = async (key: 'a' | 'b') => {
    const target = row(key)
    if (await target.getAttribute('data-testid') === 'record') await target.tap()
    else await target.getByRole('checkbox').click()
  }
  const current = async () => (await runQuery({
    collectionId: refs.c, select: [{ key: 'pages', field: { fieldId: refs.pages } }],
  }, { pool: app.pool })).rows.map(row => row.pages).sort()
  return { refs, rows, row, records, bar, menu, choose, current }
}

async function hold(page: Page, row: Locator, bar: Locator) {
  const bounds = await row.boundingBox()
  if (!bounds) throw new Error('Запись должна быть на экране.')
  const session = await page.context().newCDPSession(page)
  try {
    await session.send('Input.dispatchTouchEvent', {
      type: 'touchStart', touchPoints: [{ x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 }],
    })
    await expect(bar).toBeVisible()
    await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  }
  finally { await session.detach() }
}

test('Выбор, копия без сохранения и единая правка двух записей после потери ответа', async ({ app, page, isMobile }) => {
  const { row, rows, bar, menu, choose, current } = await setup(page, app)
  if (isMobile) {
    await hold(page, row('a'), bar)
    await expect(page.getByRole('textbox', { name: 'Сообщение' })).toBeHidden()
  }
  else await choose('a')
  await expect(bar).toContainText('Выбрано 1')
  await button(bar, 'Копия').click()
  const copy = page.getByRole('dialog', { name: 'Копия записи', exact: true })
  await expect(copy.getByLabel('Название', { exact: true })).toHaveValue('Блокнот')
  await expect(button(copy, '7')).toBeVisible()
  await button(copy, 'Закрыть').click()
  await button(copy, 'Не сохранять').click()
  await expect(copy).toBeHidden()
  await expect(rows).toHaveCount(2)
  expect(await current()).toEqual([12, 16])

  await menu('Выбрать записи')
  await choose('a')
  await choose('b')
  await expect(bar).toContainText('Выбрано 2')
  await expect(button(bar, 'Копия')).toHaveCount(0)
  await button(bar, 'Изменить').click()
  const edit = page.getByRole('dialog')
  await expect(button(edit, 'Название')).toHaveCount(0)
  await button(edit, 'Листов').click()
  const input = edit.getByLabel('Листов', { exact: true })
  await button(edit, 'Изменить').click()
  await expect(edit.getByRole('alert')).toContainText('обязательное')
  const requests: { clientId: string, batch: RecordBatch }[] = []
  app.allowApiFailure('/api/records/batch', 'ERR_FAILED')
  await page.route('**/api/records/batch', async (route) => {
    requests.push(route.request().postDataJSON())
    const response = await route.fetch()
    expect(response.ok()).toBe(true)
    if (requests.length === 1) return route.abort()
    await route.fulfill({ response })
  })
  await input.fill('32')
  await button(edit, 'Изменить').click()
  await expect(edit.getByRole('alert')).toContainText('Нет ответа')
  await expect(input).toHaveValue('32')
  await button(edit, 'Изменить').click()
  await expect(bar).toBeHidden()
  expect(requests).toHaveLength(2)
  expect(requests[0]).toEqual(requests[1])
  expect(requests[0]?.batch.records).toHaveLength(2)
  expect(await current()).toEqual([32, 32])
  await expect(row('a')).toContainText('32')
  if (isMobile) await expect(page.getByRole('textbox', { name: 'Сообщение' })).toBeVisible()
  await openJournal(page)
  const entry = page.getByTestId('journal-entry').first()
  await entry.getByRole('button', { expanded: false }).click()
  await button(entry, 'Отменить').click()
  await expect(entry).toContainText('Отменено')
  expect(await current()).toEqual([12, 16])
})

test('Уточняет число строк после конфликта, удаляет только после повторного подтверждения', async ({ app, page }) => {
  const { refs, bar, menu, choose, rows } = await setup(page, app)
  await menu('Выбрать записи')
  await choose('a')
  await choose('b')
  await button(bar, 'Удалить').click()
  const confirm = page.getByRole('dialog', { name: 'Удалить 2 записи и 1 строку внутри?' })
  await expect(confirm).toBeVisible()
  await expect(await page.request.post(app.origin + '/api/plan', { headers, data: {
    clientId: randomUUID(), commands: [{
      op: 'createRecord', collectionId: refs.parts, values: { [refs.parent!]: refs.b, [refs.number!]: 8 },
    }],
  } })).toBeOK()
  app.allowApiFailure('/api/records/batch', 409)
  await button(confirm, 'Удалить').click()
  const updated = page.getByRole('dialog', { name: 'Удалить 2 записи и 2 строки внутри?' })
  await expect(updated.getByRole('alert')).toContainText('изменились')
  const selection = () => readRecordSelection({ collectionId: refs.c, recordIds: [refs.a, refs.b] }, { pool: app.pool })
  expect((await selection()).total).toBe(2)
  await button(updated, 'Удалить').click()
  await expect(rows).toHaveCount(0)
  await expect(bar).toBeHidden()
  expect(await selection()).toMatchObject({ records: [], total: 0 })
  await openJournal(page)
  const entry = page.getByTestId('journal-entry').first()
  await entry.getByRole('button', { expanded: false }).click()
  await button(entry, 'Отменить').click()
  await expect(entry).toContainText('Отменено')
  expect((await selection()).total).toBe(2)
})

test('Выбор переживает догрузку, сворачивание и SSE, снимается при смене отбора и группировки', async ({ app, page }) => {
  const { refs, rows, menu, bar, records, choose } = await setup(page, app, true)
  await menu('Выбрать записи')
  await choose('a')
  await menu('Группы')
  await page.getByRole('menuitemcheckbox', { name: 'Цвет', exact: true }).click()
  const gray = records.getByTestId('table-group').filter({ hasText: 'Серый' })
  await expect(gray).toBeVisible()
  await expect(bar).toBeHidden()
  await menu('Выбрать записи')
  const id = await rows.filter({ hasText: 'Образец' }).first().getAttribute('data-record-id')
  if (!id) throw new Error('В таблице нет записей.')
  const first = records.locator(`[data-record-id="${id}"]`)
  const check = (target: Locator) => target.getByRole('checkbox').or(target.and(page.getByRole('checkbox')))
  await check(first).click()
  await button(records, 'Загрузить ещё').click()
  await expect(rows).toHaveCount(33)
  await expect(check(first)).toBeChecked()
  await choose('b')
  await expect(bar).toContainText('Выбрано 2')
  await gray.click()
  await expect(rows).toHaveCount(1)
  await expect(button(bar, 'Удалить')).toBeEnabled()
  await expect(bar).toContainText('Выбрано 2')
  const other = await app.otherPage()
  await openApp(other, app)
  const write = async (command: unknown) => {
    await expect(await other.request.post(app.origin + '/api/plan', { headers, data: { clientId: randomUUID(), commands: [command] } })).toBeOK()
  }
  await write({ op: 'updateRecord', collectionId: refs.c, recordId: refs.b, expectedVersion: 1, values: { [refs.title!]: 'Второе окно' } })
  await expect(rows).toContainText('Второе окно')
  await expect(bar).toContainText('Выбрано 2')
  await write({ op: 'deleteRecord', collectionId: refs.c, recordId: id, expectedVersion: 1 })
  await expect(bar).toContainText('Выбрано 1')
  await expect(button(bar, 'Копия')).toBeVisible()
  await button(page, 'Поиск и отбор').click()
  await records.getByRole('searchbox').fill('окно')
  await expect(bar).toBeHidden()
})

test('Конфликт одного выбранного значения не меняет соседнюю запись и не снимает выбор', async ({ app, page }) => {
  const { refs, menu, choose, row, bar, current } = await setup(page, app)
  await menu('Выбрать записи')
  await choose('a')
  await choose('b')
  await expect(await page.request.post(app.origin + '/api/plan', { headers, data: {
    clientId: randomUUID(), commands: [{
      op: 'updateRecord', collectionId: refs.c, recordId: refs.a, expectedVersion: 1, values: { [refs.pages!]: 46 },
    }],
  } })).toBeOK()
  await expect(row('a')).toContainText('46')
  await button(bar, 'Изменить').click()
  const edit = page.getByRole('dialog')
  await button(edit, 'Цвет').click()
  const search = edit.getByRole('searchbox')
  await search.fill('Лиловый')
  app.allowApiFailure('/api/records/batch', 409)
  await edit.getByRole('button', { name: /Создать.*Лиловый/ }).click()
  await expect(edit.getByRole('alert')).toContainText('изменил')
  await expect(search).toHaveValue('Лиловый')
  await page.keyboard.press('Escape')
  await expect(edit).toBeHidden()
  await expect(bar).toContainText('Выбрано 2')
  expect(await current()).toEqual([16, 46])
  await button(bar, 'Изменить').click()
  await button(edit, 'Цвет').click()
  await expect(button(edit, 'Лиловый')).toHaveCount(0)
})

test('Перед выбором ячейка сохраняется, ошибка оставляет её открытой @desktop', async ({ app, page }) => {
  const { row, bar, refs, current, choose } = await setup(page, app)
  const pages = row('a').locator(`[data-cell="${refs.pages}"]`)
  await pages.click()
  const input = page.getByTestId('table-cell-editor').locator('input')
  await input.fill('')
  await choose('a')
  await expect(page.getByTestId('table-cell-editor').getByRole('alert')).toContainText('Листов')
  await expect(bar).toBeHidden()
  await input.fill('17')
  await choose('a')
  await expect(bar).toContainText('Выбрано 1')
  await expect(pages).toHaveText('17')
  expect(await current()).toEqual([16, 17])
  await button(bar, 'Изменить').click()
  const edit = page.getByRole('dialog')
  await button(edit, 'Цвет').click()
  await edit.getByRole('searchbox').fill('Охра')
  await edit.getByRole('button', { name: /Создать.*Охра/ }).click()
  await expect(bar).toBeHidden()
  await expect(row('a')).toContainText('Охра')
})
