import { randomUUID } from 'node:crypto'
import type { Locator, Page } from '@playwright/test'
import { applyPlan, readRecordParts, runQuery } from '../server/engine'
import type { Plan } from '../shared/commands'
import type { ExpectedParts } from '../shared/record-parts'
import { type App, expect, openApp, openJournal, openSection, test } from './server'

const originalDescription = 'Вырезать стойки по шаблону и проверить длину пролёта перед сборкой.'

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
    { op: 'addField', collectionId: '$parts', name: 'Примечание', type: 'text', ref: 'note' },
    { op: 'setInside', fieldId: '$model', inside: { groupFieldId: '$material', orderFieldId: '$position' } },
    { op: 'addComputedField', collectionId: '$models', name: 'Всего штук', computed: {
      sourceCollectionId: '$parts', linkFieldId: '$model', aggregate: 'sum', fieldId: '$count',
    } },
    { op: 'createRecord', collectionId: '$materials', ref: 'maple', values: { $name: 'Клён' } },
    { op: 'createRecord', collectionId: '$materials', ref: 'ash', values: { $name: 'Ясень' } },
    { op: 'createRecord', collectionId: '$materials', ref: 'birch', values: { $name: 'Берёза' } },
    { op: 'createRecord', collectionId: '$models', ref: 'bridge', values: {
      $title: 'Пешеходный мост', $body: originalDescription,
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
const saveLine = (where: Locator) => button(where, 'Сохранить строку')
const deleteLine = (where: Locator) => button(where, 'Удалить строку')

type PlanRequest = { clientId: string, commands: Plan, expectedParts?: ExpectedParts }

function watchPlans(page: Page) {
  const plans: PlanRequest[] = []
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/plan') {
      plans.push(request.postDataJSON())
    }
  })
  return plans
}

async function keyboard(page: Page, open: boolean) {
  await page.evaluate((open) => {
    const viewport = window.visualViewport!
    if (open) {
      Object.defineProperties(viewport, {
        offsetTop: { configurable: true, value: 55 },
        height: { configurable: true, value: 385 },
      })
    }
    else {
      Reflect.deleteProperty(viewport, 'offsetTop')
      Reflect.deleteProperty(viewport, 'height')
    }
    viewport.dispatchEvent(new Event('resize'))
  }, open)
}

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

test('Строка сохраняется по кнопке и с клавиатуры, свод обновляется в открытой записи', async ({ app, page, isMobile }) => {
  const refs = await setup(app)
  await table(page, app)
  const plans = watchPlans(page)
  const records = page.getByTestId('records')
  await expect(records.getByText('Клён, Ясень', { exact: true })).toBeVisible()
  if (!isMobile) {
    await expect(records.getByRole('columnheader').nth(1)).toHaveText('Детали')
    await expect(button(records, 'Детали')).toHaveCount(0)
  }
  await record(page).click()
  const dialog = form(page)
  const maple = group(page, 'Клён')
  const body = field(dialog, 'Описание')
  const count = field(maple, 'Штук')
  const saved = maple.getByRole('status', { name: 'Сохранено', exact: true })
  await expect(button(dialog, 'Всего штук: 12')).toBeVisible()
  await button(maple, '12 см · 2').click()
  await expect(button(dialog, 'Сохранить')).toBeHidden()
  await expect(field(dialog, 'Номер')).toHaveCount(0)
  await expect(field(maple, 'Цена')).toHaveCount(0)
  await saveLine(maple).click()
  await expect(count).toBeHidden()
  expect(plans).toHaveLength(0)

  await body.fill('Новые размеры')
  await button(maple, '12 см · 2').click()
  await field(maple, 'Длина').fill('13,5')
  await count.fill('3')
  if (isMobile) {
    await keyboard(page, true)
    await expect.poll(async () => {
      const boxes = await Promise.all([count.boundingBox(), saveLine(maple).boundingBox()])
      return boxes.every(box => box && box.y >= 55 && box.y + box.height <= 440 && box.x >= 0 && box.x + box.width <= 390)
    }).toBe(true)
  }
  await saveLine(maple).click()
  await expect(saved).toBeVisible()
  if (isMobile) await keyboard(page, false)
  await expect(dialog).toBeVisible()
  await expect(count).toBeHidden()
  await expect(body).toHaveValue('Новые размеры')
  await expect(button(dialog, 'Сохранить')).toBeVisible()
  await expect(button(dialog, 'Всего штук: 13')).toBeVisible()
  expect(plans).toMatchObject([{
    expectedParts: {
      collectionId: refs.models, recordId: refs.bridge, expectedVersion: 1,
      revision: expect.stringMatching(/^[a-f0-9]{32}$/),
    },
    commands: [{
      op: 'updateRecord', collectionId: refs.parts, recordId: refs.first, expectedVersion: 1,
      values: { [refs.length!]: '13.5', [refs.count!]: 3 },
    }],
  }])
  await expect(saved).toBeHidden()

  await button(maple, '13,5 см · 3').click()
  await count.fill('4')
  await count.press('Enter')
  await expect(count).toBeHidden()
  await expect(button(dialog, 'Всего штук: 14')).toBeVisible()
  expect(plans[1]?.expectedParts?.revision).not.toBe(plans[0]?.expectedParts?.revision)
  expect(plans[1]?.commands).toEqual([
    { op: 'updateRecord', collectionId: refs.parts, recordId: refs.first, expectedVersion: 2, values: { [refs.count!]: 4 } },
  ])

  await maple.getByRole('button', { name: /^13,5 см · 4/ }).click()
  await button(maple, 'Все поля').click()
  await field(maple, 'Цена').fill('128,50')
  const note = field(maple, 'Примечание')
  await note.fill('Новые размеры')
  await note.press('End')
  await note.press('Enter')
  await note.pressSequentially('Проверить чертёж')
  await expect(note).toHaveValue('Новые размеры\nПроверить чертёж')
  expect(plans).toHaveLength(2)
  await note.press('ControlOrMeta+Enter')
  await expect(note).toBeHidden()
  expect(plans).toHaveLength(3)
  await expect(body).toHaveValue('Новые размеры')
  await body.fill(originalDescription)
  await expect(button(dialog, 'Сохранить')).toBeHidden()
  await button(dialog, 'Закрыть').click()
  await expect(dialog).toBeHidden()

  await page.reload()
  await openModels(page)
  await record(page).click()
  await expect(button(dialog, 'Всего штук: 14')).toBeVisible()
  await expect(body).toHaveValue(originalDescription)
  await expect(button(maple, '15 см · 4')).toBeVisible()
  await maple.getByRole('button', { name: /^13,5 см · 4 · 128,5 ₽/ }).click()
  await expect(note).toHaveValue('Новые размеры\nПроверить чертёж')
})

test('Переходы сохраняют открытую строку, удаление требует подтверждения для записанной строки', async ({ app, page }) => {
  const refs = await setup(app)
  await table(page, app)
  const plans = watchPlans(page)
  await record(page).click()
  const dialog = form(page)
  const maple = group(page, 'Клён')
  const ash = group(page, 'Ясень')
  const length = field(maple, 'Длина')
  const count = field(maple, 'Штук')
  const last = button(maple, '15 см · 4')
  await button(maple, '12 см · 2').click()
  await length.fill('')
  await count.fill('5')
  await last.click()
  await expect(length).toBeFocused()
  await expect(length).toHaveAccessibleDescription(/Заполните поле «Длина»/)
  await expect(length).toHaveValue('')
  await expect(count).toHaveValue('5')
  await expect(button(dialog, 'Сохранить')).toBeHidden()
  expect(plans).toHaveLength(0)

  await length.fill('13')
  await button(maple, 'Добавить строку: Клён').click()
  await expect(length).toHaveValue('15')
  await expect(count).toHaveValue('4')
  await length.fill('16')
  await last.click()
  await expect(length).toHaveValue('15')
  await count.fill('7')
  const birch = await newGroup(page, 'Берёза')
  await expect(field(birch, 'Цена')).toBeVisible()
  await field(birch, 'Длина').fill('18')
  await deleteLine(birch).click()
  await expect(birch).toBeHidden()
  expect(plans).toHaveLength(3)

  await button(ash, '24 см · 6').click()
  await deleteLine(ash).click()
  await expect(ash.getByText('Удалить?', { exact: true })).toBeVisible()
  await button(ash, 'Отмена').click()
  await expect(field(ash, 'Длина')).toHaveValue('24')
  expect(plans).toHaveLength(3)
  await deleteLine(ash).click()
  await button(ash, 'Удалить').click()
  await expect(ash).toBeHidden()
  expect(plans.map(plan => plan.commands)).toEqual([
    [{
      op: 'updateRecord', collectionId: refs.parts, recordId: refs.first, expectedVersion: 1,
      values: { [refs.length!]: '13', [refs.count!]: 5 },
    }],
    [{
      op: 'createRecord', collectionId: refs.parts, ref: 'line',
      values: { [refs.model!]: refs.bridge, [refs.material!]: refs.maple, [refs.position!]: 4, [refs.length!]: '16', [refs.count!]: 4 },
    }],
    [{ op: 'updateRecord', collectionId: refs.parts, recordId: refs.last, expectedVersion: 1, values: { [refs.count!]: 7 } }],
    [{ op: 'deleteRecord', collectionId: refs.parts, recordId: refs.other, expectedVersion: 1 }],
  ])
  for (const plan of plans) {
    expect(plan.expectedParts).toMatchObject({ collectionId: refs.models, recordId: refs.bridge, expectedVersion: 1 })
  }
  await expect(maple.getByRole('button', { name: /см ·/ })).toHaveText(['13 см · 5', '15 см · 7', '16 см · 4'])
  await expect(button(dialog, 'Сохранить')).toBeHidden()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await expect(page.getByTestId('records').getByText('Клён', { exact: true })).toBeVisible()
})

test('Общее сохранение полей и строки отменяется одним действием', async ({ app, page, isMobile }) => {
  const refs = await setup(app)
  await table(page, app)
  const plans = watchPlans(page)
  await record(page).click()
  const dialog = form(page)
  const maple = group(page, 'Клён')
  const body = field(dialog, 'Описание')
  const save = button(dialog, 'Сохранить')
  await button(maple, '12 см · 2').click()
  await field(maple, 'Длина').fill('13,5')
  await expect(save).toBeHidden()
  const changedText = 'Новые размеры\nПроверить чертёж'
  await body.fill('Новые размеры')
  await body.press('Enter')
  await body.pressSequentially('Проверить чертёж')
  await expect(body).toHaveValue(changedText)
  if (isMobile) {
    await keyboard(page, true)
    await expect.poll(async () => {
      const field = await body.boundingBox()
      const button = await save.boundingBox()
      return field && button && field.y >= 55 && field.y + field.height <= button.y && button.y + button.height <= 440
    }).toBe(true)
  }
  await save.click()
  await expect(dialog).toBeHidden()
  if (isMobile) await keyboard(page, false)
  expect(plans.map(plan => plan.commands)).toEqual([
    [
      { op: 'updateRecord', collectionId: refs.models, recordId: refs.bridge, expectedVersion: 1, values: { [refs.body!]: changedText } },
      { op: 'updateRecord', collectionId: refs.parts, recordId: refs.first, expectedVersion: 1, values: { [refs.length!]: '13.5' } },
    ],
  ])
  expect(plans[0]?.expectedParts).toMatchObject({ collectionId: refs.models, recordId: refs.bridge, expectedVersion: 1 })
  await record(page).click()
  await expect(button(maple, '13,5 см · 2')).toBeVisible()
  await expect(body).toHaveValue(changedText)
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
  expect(original.rows[0]?.text).toBe(originalDescription)
})

test('Повтор сохранения строки после потери ответа использует тот же запрос и создаёт одну строку', async ({ app, page }) => {
  const refs = await setup(app)
  await table(page, app)
  const plans = watchPlans(page)
  await record(page).click()
  const dialog = form(page)
  const maple = group(page, 'Клён')
  const length = field(maple, 'Длина')
  await button(maple, 'Добавить строку: Клён').click()
  await length.fill('16')

  app.allowApiFailure('/api/plan', 'ERR_FAILED')
  const clicked = Promise.withResolvers<undefined>()
  await page.route('**/api/plan', async (route) => {
    await clicked.promise
    await expect(await route.fetch()).toBeOK()
    await route.abort()
  }, { times: 1 })
  try { await saveLine(maple).dblclick() }
  finally { clicked.resolve(undefined) }

  await expect(dialog).toContainText('Нет ответа сервера')
  await expect(length).toHaveValue('16')
  expect(plans).toHaveLength(1)
  expect(plans[0]).toMatchObject({
    clientId: expect.any(String),
    expectedParts: { collectionId: refs.models, recordId: refs.bridge, expectedVersion: 1 },
    commands: [{ op: 'createRecord', collectionId: refs.parts, values: { [refs.model!]: refs.bridge, [refs.position!]: 4 } }],
  })
  await saveLine(maple).click()
  await expect(length).toBeHidden()
  await expect(dialog).toBeVisible()
  await expect(button(maple, '16 см · 4')).toHaveCount(1)
  expect(plans).toEqual([plans[0], plans[0]])
  const result = await readRecordParts({ collectionId: refs.models, recordId: refs.bridge }, { pool: app.pool })
  expect(result.total).toBe(4)
  expect(result.rows.filter(({ row }) => row[refs.length!] === '16')).toHaveLength(1)
})

test('Строка за пределами первой страницы сразу доступна для правки и не повторяется при догрузке', async ({ app, page }) => {
  const refs = await setup(app)
  await applyPlan(Array.from({ length: 205 }, (_, i) => ({
    op: 'createRecord', collectionId: refs.parts, values: {
      [refs.model!]: refs.bridge, [refs.material!]: refs.maple, [refs.position!]: 4 + i, [refs.length!]: String(100 + i), [refs.count!]: 7,
    },
  })), { pool: app.pool, clientId: randomUUID(), source: 'Длинный список' })
  await table(page, app)
  await record(page).click()
  const maple = group(page, 'Клён')
  const length = field(maple, 'Длина')
  const more = button(form(page), 'Показать ещё')
  await button(maple, 'Добавить строку: Клён').click()
  await expect(length).toHaveValue('304')
  await length.fill('305')
  await saveLine(maple).click()
  await expect(maple.getByRole('status', { name: 'Сохранено' })).toBeVisible()
  await button(maple, '305 см · 7').click()
  await length.fill('306')
  await length.press('Enter')
  await expect(length).toBeHidden()
  await more.click()
  await expect(more).toBeHidden()
  await expect(button(maple, '306 см · 7')).toHaveCount(1)
  await expect(maple.getByRole('button', { name: /см ·/ })).toHaveCount(208)
})

test('Новая запись и строки создаются один раз при потере ответа и удаляются целиком', async ({ app, page }) => {
  const refs = await setup(app)
  await table(page, app)
  const plans = watchPlans(page)
  await button(page.getByTestId('section-data'), 'Добавить запись').click()
  const dialog = form(page)
  const save = button(dialog, 'Сохранить')
  await field(dialog, 'Название').fill('Лодочная станция')
  const ash = await newGroup(page, 'Ясень')
  const length = field(ash, 'Длина')
  await length.fill('8')
  await saveLine(ash).click()
  await expect(length).toBeHidden()
  await expect(button(ash, '8 см')).toBeVisible()
  await expect(ash.getByRole('status', { name: 'Сохранено', exact: true })).toBeHidden()
  await button(ash, 'Добавить строку: Ясень').click()
  await length.fill('16')
  await length.press('Enter')
  await expect(length).toBeHidden()
  await expect(button(ash, '16 см')).toBeVisible()
  expect(plans).toHaveLength(0)

  app.allowApiFailure('/api/plan', 'ERR_FAILED')
  await page.route('**/api/plan', async (route) => {
    await expect(await route.fetch()).toBeOK()
    await route.abort()
  }, { times: 1 })
  await field(dialog, 'Название').press('ControlOrMeta+Enter')
  await expect(dialog).toContainText('Нет ответа сервера')
  await save.click()
  await expect(dialog).toBeHidden()
  expect(plans[0]).toMatchObject({
    clientId: expect.any(String),
    commands: [
      { op: 'createRecord', collectionId: refs.models, ref: 'parent', values: { [refs.title!]: 'Лодочная станция' } },
      { op: 'createRecord', collectionId: refs.parts, values: { [refs.model!]: '$parent', [refs.position!]: 1, [refs.length!]: '8' } },
      { op: 'createRecord', collectionId: refs.parts, values: { [refs.model!]: '$parent', [refs.position!]: 2, [refs.length!]: '16' } },
    ],
  })
  expect(plans[0]?.expectedParts).toBeUndefined()
  expect(plans).toEqual([plans[0], plans[0]])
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

test('Окно обновляется с другого устройства и сохраняет черновик при закрытии и конфликте', async ({ app, page, isMobile }) => {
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
  await record(other).click()
  const otherAsh = group(other, 'Ясень')
  const otherMaple = group(other, 'Клён')
  await button(otherAsh, '24 см · 6').click()
  await deleteLine(otherAsh).click()
  await button(otherAsh, 'Удалить').click()
  await expect(otherAsh).toBeHidden()
  await expect(group(page, 'Ясень')).toBeHidden()
  await expect(page.getByTestId('records').getByText('Клён', { exact: true })).toBeVisible()

  await button(dialog, '12 см · 2').click()
  const length = field(dialog, 'Длина')
  const discard = button(dialog, 'Не сохранять')
  const close = button(dialog, 'Закрыть')
  await length.fill('19')
  if (isMobile) await page.goBack()
  else await page.keyboard.press('Escape')
  await expect(discard).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(discard).toBeHidden()
  await expect(length).toHaveValue('19')
  await length.fill('')
  await close.click()
  await button(dialog, 'Сохранить').click()
  await expect(length).toBeFocused()
  await expect(length).toHaveAccessibleDescription(/Заполните поле «Длина»/)
  await length.fill('19')
  await close.click()
  await expect(discard).toBeVisible()
  await close.click()
  await expect(discard).toBeHidden()
  await expect(length).toHaveValue('19')

  await button(otherMaple, '12 см · 2').click()
  await field(otherMaple, 'Длина').fill('17')
  await saveLine(otherMaple).click()
  await expect(field(otherMaple, 'Длина')).toBeHidden()
  const conflict = 'Запись или строки внутри неё изменились'
  await expect(dialog).toContainText(conflict)
  app.allowApiFailure('/api/plan', 409)
  const rejected = page.waitForResponse('**/api/plan')
  await saveLine(dialog).click()
  expect((await rejected).status()).toBe(409)
  await expect(dialog).toContainText(conflict)
  await expect(length).toHaveValue('19')
  await expect(close).toBeVisible()
  await page.keyboard.press('Escape')
  await discard.click()
  await expect(dialog).toBeHidden()
  const saved = await readRecordParts({ collectionId: refs.models, recordId: refs.bridge }, { pool: app.pool })
  expect(saved.rows[0]!.row[refs.length!]).toBe('17')

  await record(page).click()
  await button(dialog, '17 см · 2').click()
  await length.fill('20')
  const save = button(dialog, 'Сохранить')
  await expect(save).toBeHidden()
  await close.click()
  await expect(discard).toBeVisible()
  await save.click()
  await expect(dialog).toBeHidden()
  await record(page).click()
  await expect(button(dialog, '20 см · 2')).toBeVisible()
})
