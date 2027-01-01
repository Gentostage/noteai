import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import { applyPlan, describeCatalog, runQuery } from '../server/engine'
import { expect, openApp, openSection, test, type App } from './server'

async function open(page: Page, app: App) {
  await openApp(page, app)
  await openSection(page, 'Дела мастерской')
  await page.getByRole('tab', { name: 'Эскизы', exact: true }).click()
  await expect(page.getByTestId('records').getByText('Витрина', { exact: true })).toBeVisible()
}

async function setup(page: Page, app: App) {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Дела мастерской', ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Цеха', ref: 'shops' },
    { op: 'addField', collectionId: '$shops', name: 'Название', type: 'text', ref: 'shop' },
    { op: 'setTitleField', collectionId: '$shops', fieldId: '$shop' },
    { op: 'addField', collectionId: '$shops', name: 'Адрес', type: 'text', ref: 'address' },
    { op: 'createRecord', collectionId: '$shops', values: { $shop: 'Клён', $address: 'Береговая' }, ref: 'firstShop' },
    { op: 'createRecord', collectionId: '$shops', values: { $shop: 'Клён', $address: 'Лесная' } },
    { op: 'createCollection', sectionId: '$s', name: 'Эскизы', ref: 'c' },
    { op: 'addField', collectionId: '$c', name: 'Название', type: 'text', ref: 'title' },
    { op: 'addField', collectionId: '$c', name: 'Листов', type: 'integer', required: true, ref: 'pages' },
    { op: 'addField', collectionId: '$c', name: 'Цена', type: 'money', ref: 'price' },
    { op: 'addField', collectionId: '$c', name: 'Этап', type: 'choice', ref: 'stage' },
    { op: 'addOption', fieldId: '$stage', name: 'Черновик', ref: 'option' },
    { op: 'addField', collectionId: '$c', name: 'Готов', type: 'boolean', ref: 'done' },
    { op: 'addField', collectionId: '$c', name: 'Описание', type: 'text', ref: 'text' },
    { op: 'addField', collectionId: '$c', name: 'Дата', type: 'date', ref: 'day' },
    { op: 'addField', collectionId: '$c', name: 'Цех', type: 'link', targetCollectionId: '$shops', ref: 'owner' },
    { op: 'createRecord', collectionId: '$c', ref: 'a', values: {
      $title: 'Витрина', $pages: 10, $price: { amount: '20', currency: 'USD' }, $stage: '$option', $day: '2026-04-04',
      $done: false, $text: 'Слева\nСправа',
    } },
    { op: 'createRecord', collectionId: '$c', ref: 'b', values: { $title: 'Вход', $pages: 12, $done: false, $day: '2026-04-03' } },
    { op: 'setColumns', collectionId: '$c', expectedVersion: 1,
      columns: ['title', 'pages', 'price', 'stage', 'done', 'text', 'day', 'owner'].map(id => ({ fieldId: '$' + id })) },
  ], { pool: app.pool, source: 'Редактор ячейки', clientId: randomUUID() })
  await open(page, app)
  const records = page.getByTestId('records')
  const cell = (row: 'a' | 'b', name: string) => records.locator(`[data-record-id="${refs[row]}"] [data-cell="${refs[name]}"]`)
  const editor = page.getByTestId('table-cell-editor')
  const plans: { clientId: string, commands: unknown[] }[] = []
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/plan') plans.push(request.postDataJSON())
  })
  return { cell, editor, input: editor.locator('input'), plans, refs, records }
}

async function holdSave(page: Page) {
  const gate = Promise.withResolvers<undefined>()
  await page.route('**/api/plan', async (route) => {
    const response = await route.fetch()
    await gate.promise
    await route.fulfill({ response })
  }, { times: 1 })
  return () => gate.resolve(undefined)
}

test('Ячейка сохраняет валюту и версию между Tab и Enter, не теряет текст и не уходит при ошибке @desktop', async ({ app, page }) => {
  const { cell, editor, input, plans, refs } = await setup(page, app)
  await cell('a', 'pages').click()
  await expect(input).toBeFocused()
  await input.press('Tab')
  await expect(input).toHaveAccessibleName('Цена')
  expect(plans).toHaveLength(0)
  const reads: unknown[] = []
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/query' && request.postDataJSON().collectionId === refs.c) {
      reads.push(request.postDataJSON())
    }
  })
  const release = await holdSave(page)
  try {
    await input.fill('17,25')
    await input.press('Shift+Tab')
    await page.keyboard.type('1')
  }
  finally { release() }
  await expect(cell('a', 'price')).toContainText('17,25')
  await expect(input).toHaveAccessibleName('Листов')
  await page.keyboard.type('7')
  await expect(input).toHaveValue('17')
  expect(reads).toHaveLength(0)
  expect(plans[0]?.commands).toEqual([expect.objectContaining({
    op: 'updateRecord', recordId: refs.a, expectedVersion: 1, values: { [refs.price!]: { amount: '17.25', currency: 'USD' } },
  })])
  await input.fill('')
  await input.press('Enter')
  await expect(editor.getByRole('alert')).toContainText('Заполните поле «Листов»')
  await page.getByRole('tab', { name: 'Обзор' }).click()
  await expect(input).toHaveValue('')
  expect(plans).toHaveLength(1)
  await input.fill('11')
  await input.press('Enter')
  await expect(input).toHaveValue('12')
  expect(reads).toHaveLength(0)
  expect(plans[1]?.commands).toMatchObject([{ expectedVersion: 2, values: { [refs.pages!]: 11 } }])
  await input.fill('83')
  await input.press('Escape')
  await expect(cell('b', 'pages')).toBeFocused()
  await expect(cell('b', 'pages')).toHaveText('12')
  await cell('a', 'done').click()
  await expect(cell('a', 'done')).toHaveAccessibleName('Готов: Да')
  await cell('b', 'text').click()
  await input.fill('Проверить размеры')
  await page.getByRole('tab', { name: 'Обзор' }).click()
  await expect(page.getByRole('tab', { name: 'Обзор' })).toHaveAttribute('aria-selected', 'true')
  await page.getByRole('tab', { name: 'Эскизы' }).click()
  await expect(cell('b', 'text')).toHaveText('Проверить размеры')
  await cell('a', 'text').click()
  const form = page.getByRole('dialog', { name: 'Изменить запись' })
  await expect(form.getByLabel('Описание', { exact: true })).toHaveValue('Слева\nСправа')
  expect(plans).toHaveLength(4)
})

test('Быстрый ввод по столбцу сохраняет обе строки до перечитывания таблицы @desktop', async ({ app, page }) => {
  const { cell, plans, refs } = await setup(page, app)
  const release = await holdSave(page)
  const read = Promise.withResolvers<undefined>()
  const reads: number[] = []
  await page.route('**/api/query', async (route) => {
    if (route.request().postDataJSON().collectionId === refs.c) {
      reads.push(plans.length)
      await read.promise
    }
    await route.continue()
  })
  try {
    await cell('a', 'pages').click()
    await page.keyboard.type('12')
    await page.keyboard.press('Enter')
    await page.keyboard.type('15')
    await page.keyboard.press('Enter')
    release()
    await expect.poll(() => plans.length).toBe(2)
    expect(plans.map(plan => plan.commands)).toMatchObject([
      [{ recordId: refs.a, expectedVersion: 1, values: { [refs.pages!]: 12 } }],
      [{ recordId: refs.b, expectedVersion: 1, values: { [refs.pages!]: 15 } }],
    ])
    await expect.poll(() => reads).toContain(2)
    expect(reads).not.toContain(1)
  }
  finally {
    release()
    read.resolve(undefined)
  }
  await expect(cell('a', 'pages')).toHaveText('12')
  await expect(cell('b', 'pages')).toHaveText('15')
  await page.reload()
  await openSection(page, 'Дела мастерской')
  await page.getByRole('tab', { name: 'Эскизы', exact: true }).click()
  await expect(cell('a', 'pages')).toHaveText('12')
  await expect(cell('b', 'pages')).toHaveText('15')
})

test('Быстрый ввод после Tab попадает в поиск варианта, после Enter в следующую строку @desktop', async ({ app, page }) => {
  const { cell, input } = await setup(page, app)
  await cell('a', 'price').click()
  await input.fill('42')
  const release = await holdSave(page)
  try {
    await input.press('Tab')
    await page.keyboard.insertText('Чист')
  }
  finally { release() }
  const search = page.getByRole('searchbox', { name: 'Найти или создать' })
  await expect(search).toHaveValue('Чист')
  await page.keyboard.insertText('овик')
  const next = await holdSave(page)
  try {
    await page.keyboard.press('Enter')
    await page.keyboard.insertText('Черновик')
    await page.keyboard.press('Enter')
  }
  finally { next() }
  await expect(cell('a', 'stage')).toHaveText('Чистовик')
  await expect(cell('b', 'stage')).toHaveText('Черновик')
})

test('После Tab изменённая строка остаётся на месте до выхода из неё @desktop', async ({ app, page }) => {
  const { cell, input, plans, records } = await setup(page, app)
  await page.getByRole('button', { name: 'Поиск и отбор', exact: true }).click()
  await records.getByRole('button', { name: 'Условие', exact: true }).click()
  const condition = page.getByRole('dialog')
  await condition.getByRole('button', { name: 'Листов', exact: true }).click()
  await condition.getByLabel('До', { exact: true }).fill('10')
  await page.keyboard.press('Escape')
  const totals = records.getByTestId('table-filter-totals')
  await expect(totals).toContainText('1 запись')
  await cell('a', 'pages').click()
  await input.fill('16')
  await input.press('Tab')
  await expect(input).toHaveAccessibleName('Цена')
  await expect(cell('a', 'pages')).toHaveText('16')
  await input.press('Escape')
  await expect(totals).toHaveText('0 записей')
  await expect(cell('a', 'pages')).toHaveCount(0)
  expect(plans).toHaveLength(1)
})

test('Потерянный ответ при создании варианта повторяется тем же планом. Одинаковые подписи связей требуют выбора @desktop', async ({ app, page }) => {
  const { cell, editor, plans, refs } = await setup(page, app)
  app.allowApiFailure('/api/plan', 'ERR_FAILED')
  await page.route('**/api/plan', async (route) => {
    await expect(await route.fetch()).toBeOK()
    await route.abort()
  }, { times: 1 })
  await cell('a', 'stage').click()
  const search = page.getByRole('searchbox', { name: 'Найти или создать' })
  await search.fill('Чистовик')
  await search.press('Enter')
  await expect(editor.getByRole('alert')).toContainText('Нет ответа сервера')
  await expect(search).toHaveValue('Чистовик')
  await page.getByRole('button', { name: 'Повторить', exact: true }).click()
  await expect(cell('a', 'stage')).toHaveText('Чистовик')
  expect(plans).toHaveLength(2)
  expect(plans[1]).toEqual(plans[0])
  expect(plans[0]?.commands).toMatchObject([{ op: 'addOption', name: 'Чистовик' }, { op: 'updateRecord', expectedVersion: 1 }])
  const catalog = await describeCatalog({ pool: app.pool })
  expect(catalog.options.filter(item => item.name === 'Чистовик')).toHaveLength(1)
  await cell('a', 'owner').click()
  const link = page.getByRole('searchbox', { name: 'Найти запись' })
  await link.fill('Клён')
  const choices = page.getByRole('group', { name: 'Цех', exact: true })
  await expect(choices.getByRole('button', { name: /Клён/ })).toHaveCount(2)
  await link.press('Enter')
  await expect(link).toBeFocused()
  await choices.getByRole('button', { name: /Береговая/ }).click()
  await expect(cell('a', 'owner')).toHaveText('Клён')
  expect(plans[2]?.commands).toMatchObject([{ op: 'updateRecord', values: { [refs.owner!]: refs.firstShop } }])
})

test('Правка в другом окне доходит по SSE, сохраняет черновик и даёт конфликт вместо перезаписи @desktop', async ({ app, page }) => {
  const { cell, input, editor, refs } = await setup(page, app)
  const other = await app.otherPage()
  await open(other, app)
  await cell('a', 'pages').click()
  await input.fill('45')
  await other.getByTestId('record').filter({ hasText: 'Витрина' }).tap()
  const form = other.getByRole('dialog', { name: 'Изменить запись' })
  await form.getByLabel('Листов', { exact: true }).fill('27')
  await form.getByRole('button', { name: 'Сохранить', exact: true }).tap()
  await expect(form).toBeHidden()
  await expect(input).toHaveValue('45')
  app.allowApiFailure('/api/plan', 409)
  await input.press('Enter')
  await expect(editor.getByRole('alert')).toContainText('уже изменили')
  await expect(input).toHaveValue('45')
  await input.press('Escape')
  await expect(cell('a', 'pages')).toHaveText('27')
  const current = await runQuery({ collectionId: refs.c, recordIds: [refs.a], select: [{ key: 'value', field: { fieldId: refs.pages } }] }, { pool: app.pool })
  expect(current.rows[0]?.value).toBe(27)
})
