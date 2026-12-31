import { randomUUID } from 'node:crypto'
import type { Locator, Page } from '@playwright/test'
import { applyPlan, readRecordParts, runQuery } from '../server/engine'
import { type App, expect, openApp, openJournal, openSection, test } from './server'

async function setup(app: App) {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Мастерская', ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Макеты', ref: 'models' },
    { op: 'addField', collectionId: '$models', name: 'Название', type: 'text', required: true, ref: 'title' },
    { op: 'setTitleField', collectionId: '$models', fieldId: '$title' },
    { op: 'addField', collectionId: '$models', name: 'Описание', type: 'text', ref: 'body' },
    { op: 'createCollection', sectionId: '$s', name: 'Материалы', ref: 'materials' },
    { op: 'addField', collectionId: '$materials', name: 'Название', type: 'text', ref: 'name' },
    { op: 'setTitleField', collectionId: '$materials', fieldId: '$name' },
    { op: 'createCollection', sectionId: '$s', name: 'Детали', ref: 'parts' },
    { op: 'addField', collectionId: '$parts', name: 'Макет', type: 'link', targetCollectionId: '$models', ref: 'model', required: true },
    { op: 'addField', collectionId: '$parts', name: 'Материал', type: 'link', targetCollectionId: '$materials', ref: 'material' },
    { op: 'addField', collectionId: '$parts', name: 'Номер', type: 'integer', ref: 'position' },
    { op: 'addField', collectionId: '$parts', name: 'Длина', type: 'decimal', unit: 'см', required: true, ref: 'length' },
    { op: 'addField', collectionId: '$parts', name: 'Штук', type: 'integer', ref: 'count' },
    { op: 'addField', collectionId: '$parts', name: 'Цена', type: 'money', ref: 'price' },
    { op: 'setInside', fieldId: '$model', inside: { groupFieldId: '$material', orderFieldId: '$position' } },
    { op: 'createRecord', collectionId: '$materials', ref: 'maple', values: { $name: 'Клён' } },
    { op: 'createRecord', collectionId: '$materials', ref: 'ash', values: { $name: 'Ясень' } },
    { op: 'createRecord', collectionId: '$materials', ref: 'birch', values: { $name: 'Берёза' } },
    { op: 'createRecord', collectionId: '$models', ref: 'bridge', values: {
      $title: 'Пешеходный мост', $body: 'Вырезать стойки по шаблону и проверить длину пролёта перед сборкой.',
    } },
    { op: 'createRecord', collectionId: '$parts', ref: 'first', values: { $model: '$bridge', $material: '$maple', $position: 1, $length: '12', $count: 2 } },
    { op: 'createRecord', collectionId: '$parts', ref: 'last', values: { $model: '$bridge', $material: '$maple', $position: 3, $length: '15', $count: 4 } },
    { op: 'createRecord', collectionId: '$parts', ref: 'other', values: { $model: '$bridge', $material: '$ash', $position: 2, $length: '24', $count: 6 } },
  ], { pool: app.pool, clientId: randomUUID(), source: 'Сборка макета' })
  return refs
}

const button = (where: Page | Locator, name: string) => where.getByRole('button', { name, exact: true })
const record = (page: Page, name = 'Пешеходный мост') => page.getByTestId('records').getByText(name, { exact: true })
const form = (page: Page) => page.getByRole('dialog')
const group = (page: Page, name: string) => form(page).getByRole('group', { name, exact: true })
const field = (where: Locator, name: string) => where.getByLabel(name, { exact: true })

async function table(page: Page, app: App) {
  await openApp(page, app)
  await openModels(page)
}

async function openModels(page: Page) {
  await openSection(page, 'Мастерская')
  await page.getByRole('tab', { name: 'Макеты', exact: true }).click()
  await expect(record(page)).toBeVisible()
}

async function newGroup(page: Page, name: string) {
  await button(form(page), 'Добавить группу: Материал').click()
  await page.getByRole('option', { name, exact: true }).click()
  await expect(button(form(page), 'Добавить группу: Материал')).toHaveText('+ Материал')
  return group(page, name)
}

test('Состав записи меняется и отменяется вместе с её полями', async ({ app, page, isMobile }) => {
  const refs = await setup(app)
  await table(page, app)
  const records = page.getByTestId('records')
  await expect(records.getByText('Клён, Ясень', { exact: true })).toBeVisible()
  if (!isMobile) {
    await expect(records.getByRole('columnheader').nth(1)).toHaveText('Детали')
    await expect(button(records, 'Детали')).toHaveCount(0)
  }
  await record(page).click()
  const dialog = form(page)
  const maple = group(page, 'Клён')
  const ash = group(page, 'Ясень')
  const save = button(dialog, 'Сохранить')
  await button(maple, '12 см · 2').click()
  await expect(save).toBeHidden()
  await expect(field(dialog, 'Номер')).toHaveCount(0)
  await expect(field(maple, 'Цена')).toHaveCount(0)
  await field(maple, 'Длина').fill('13,5')
  await button(maple, 'Все поля').click()
  await field(maple, 'Цена').fill('128,50')
  await button(maple, 'Добавить строку: Клён').click()
  await expect(field(maple, 'Длина')).toHaveValue('15')
  await expect(field(maple, 'Штук')).toHaveValue('4')
  await field(maple, 'Штук').fill('7')
  await button(ash, '24 см · 6').click()
  await button(ash, 'Убрать строку').click()
  await expect(ash).toBeHidden()

  const birch = await newGroup(page, 'Берёза')
  await expect(field(birch, 'Цена')).toBeVisible()
  await button(maple, '15 см · 4').click()
  await save.click()
  await expect(field(birch, 'Длина')).toBeFocused()
  await expect(field(birch, 'Длина')).toHaveAccessibleDescription(/Заполните поле «Длина»/)
  await field(birch, 'Длина').fill('18')
  const body = field(dialog, 'Описание')
  await body.fill('Новые размеры')
  if (isMobile) {
    await page.evaluate(() => {
      Object.defineProperty(visualViewport, 'offsetTop', { configurable: true, value: 55 })
      Object.defineProperty(visualViewport, 'height', { configurable: true, value: 385 })
      visualViewport!.dispatchEvent(new Event('resize'))
    })
    await expect.poll(async () => {
      const field = await body.boundingBox()
      const button = await save.boundingBox()
      return field && button && field.y >= 55 && field.y + field.height <= button.y && button.y + button.height <= 440
    }).toBe(true)
  }
  await body.press('Enter')
  await body.pressSequentially('Проверить чертёж')
  await expect(body).toHaveValue('Новые размеры\nПроверить чертёж')
  const request = page.waitForRequest('**/api/plan')
  await body.press('ControlOrMeta+Enter')
  await expect(dialog).toBeHidden()
  const { commands } = (await request).postDataJSON()
  expect(commands).toMatchObject([
    { op: 'updateRecord', recordId: refs.bridge, expectedVersion: 1 },
    { op: 'updateRecord', recordId: refs.first, expectedVersion: 1 },
    { op: 'deleteRecord', recordId: refs.other, expectedVersion: 1 },
    { op: 'createRecord', values: { [refs.position!]: 4, [refs.material!]: refs.maple } },
    { op: 'createRecord', values: { [refs.position!]: 1, [refs.material!]: refs.birch } },
  ])
  await page.reload()
  await openModels(page)
  await expect(records.getByText('Клён, Берёза', { exact: true })).toBeVisible()
  await record(page).click()
  await expect(maple).toContainText('13,5 см · 2 · 128,5 ₽')
  await expect(button(maple, '15 см · 7')).toBeVisible()
  await expect(button(birch, '18 см')).toBeVisible()
  await expect(body).toHaveValue('Новые размеры\nПроверить чертёж')
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()

  await openJournal(page)
  const change = page.getByTestId('journal-entry').first()
  await expect(change.getByTestId('journal-section')).toHaveText('Мастерская')
  await expect(change.getByText('Макеты', { exact: true })).toBeVisible()
  await change.getByRole('button', { expanded: false }).click()
  await button(change, 'Отменить').click()
  await expect(change).toContainText('Отменено')
  const result = await readRecordParts({ collectionId: refs.models, recordId: refs.bridge }, { pool: app.pool })
  expect(result.rows.map(item => item.row.id)).toEqual([refs.first, refs.other, refs.last])
  expect(result.rows[0]!.row[refs.length!]).toBe('12')
  const original = await runQuery({ collectionId: refs.models, select: [{ key: 'text', field: { fieldId: refs.body } }] }, { pool: app.pool })
  expect(original.rows[0]?.text).toMatch(/^Вырезать стойки/)
})

test('Новая запись и строки создаются один раз при потере ответа и удаляются целиком', async ({ app, page }) => {
  const refs = await setup(app)
  await table(page, app)
  await button(page.getByTestId('section-data'), 'Добавить запись').click()
  const dialog = form(page)
  const save = button(dialog, 'Сохранить')
  await field(dialog, 'Название').fill('Лодочная станция')
  const ash = await newGroup(page, 'Ясень')
  await field(ash, 'Длина').fill('8')
  await button(ash, 'Добавить строку: Ясень').click()
  await field(ash, 'Длина').fill('16')

  app.allowApiFailure('/api/plan', 'ERR_FAILED')
  const requests: string[] = []
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/plan') requests.push(request.postDataJSON().clientId)
  })
  await page.route('**/api/plan', async (route) => {
    const { commands } = route.request().postDataJSON()
    expect(commands).toMatchObject([
      { op: 'createRecord', ref: 'parent' },
      { op: 'createRecord', values: { [refs.model!]: '$parent', [refs.position!]: 1 } },
      { op: 'createRecord', values: { [refs.model!]: '$parent', [refs.position!]: 2 } },
    ])
    await expect(await route.fetch()).toBeOK()
    await route.abort()
  }, { times: 1 })
  await save.click()
  await expect(dialog).toContainText('Нет ответа сервера')
  await save.click()
  await expect(dialog).toBeHidden()
  expect(requests).toEqual([expect.any(String), requests[0]])
  await record(page, 'Лодочная станция').click()
  await expect(button(ash, '8 см')).toBeVisible()
  await expect(button(ash, '16 см')).toBeVisible()
  await button(dialog, 'Действия с записью').click()
  await page.getByRole('menuitem', { name: 'Удалить запись' }).click()
  await expect(dialog).toContainText('Внутри 2 строки.')
  await button(dialog, 'Удалить').click()
  await expect(dialog).toBeHidden()
  await expect(record(page, 'Лодочная станция')).toBeHidden()
  const remaining = await runQuery({ collectionId: refs.parts }, { pool: app.pool })
  expect(remaining.rows).toHaveLength(3)
})

test('Загрузка строк повторяется, внешняя правка обновляет окно и не вытесняет черновик', async ({ app, page, isMobile }) => {
  const refs = await setup(app)
  await table(page, app)
  app.allowApiFailure('/api/record-parts', 503)
  await page.route('**/api/record-parts', route => route.fulfill({ status: 503, json: {} }), { times: 1 })
  await record(page).click()
  const dialog = form(page)
  await expect(dialog).toContainText('Не удалось загрузить строки')
  await expect(field(dialog, 'Описание')).toBeEditable()
  await button(dialog, 'Повторить').click()
  await expect(button(dialog, '24 см · 6')).toBeVisible()

  const other = await app.otherPage()
  await table(other, app)
  async function changeLength(value: string) {
    await record(other).click()
    await button(form(other), '12 см · 2').click()
    await field(form(other), 'Длина').fill(value)
    await button(form(other), 'Сохранить').click()
    await expect(form(other)).toBeHidden()
  }
  await record(other).click()
  await button(form(other), '24 см · 6').click()
  await button(form(other), 'Убрать строку').click()
  await button(form(other), 'Сохранить').click()
  await expect(form(other)).toBeHidden()
  await expect(group(page, 'Ясень')).toBeHidden()
  await expect(page.getByTestId('records').getByText('Клён', { exact: true })).toBeVisible()
  await button(dialog, '12 см · 2').click()
  const length = field(dialog, 'Длина')
  await length.fill('19')
  if (isMobile) await page.goBack()
  else await page.keyboard.press('Escape')
  await expect(dialog).toContainText('Закрыть без сохранения?')
  await button(dialog, 'Отмена').click()
  await expect(length).toHaveValue('19')
  await changeLength('17')
  await expect(dialog).toContainText('Запись или строки внутри неё изменились')
  app.allowApiFailure('/api/plan', 409)
  const rejected = page.waitForResponse('**/api/plan')
  await button(dialog, 'Сохранить').click()
  expect((await rejected).status()).toBe(409)
  await expect(length).toHaveValue('19')
  await page.keyboard.press('Escape')
  await button(dialog, 'Не сохранять').click()
  await expect(dialog).toBeHidden()
  const saved = await readRecordParts({ collectionId: refs.models, recordId: refs.bridge }, { pool: app.pool })
  expect(saved.rows[0]!.row[refs.length!]).toBe('17')
})
