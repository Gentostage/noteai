import { randomUUID } from 'node:crypto'
import { today } from '@internationalized/date'
import type { Locator, Page } from '@playwright/test'
import { applyPlan, listWidgets } from '../server/engine'
import { expect, openApp, openSection, test, type App } from './server'
import { openWidgetSettings } from './ui-assertions'

const section = 'Изготовление'
const input = (dialog: Locator) => dialog.getByRole('textbox', { name: 'Формула', exact: true })
const item = (page: Page, name: string) => page.getByTestId('widget-grid').getByTestId('widget')
  .filter({ has: page.getByRole('heading', { name, exact: true }) })

async function open(page: Page, app: App, title: string) {
  const values = { $day: today('Europe/Moscow').toString(), $name: 'Овал' }
  const { refs } = await applyPlan([
    { op: 'createSection', name: section, ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Партии', ref: 't' },
    { op: 'addField', collectionId: '$t', name: 'Название', type: 'text', ref: 'name' },
    { op: 'addField', collectionId: '$t', name: 'Размер', type: 'integer', ref: 'n' },
    { op: 'addField', collectionId: '$t', name: 'Дата', type: 'date', ref: 'day' },
    { op: 'addField', collectionId: '$t', name: 'Цена', type: 'money', ref: 'price' },
    { op: 'setTitleField', collectionId: '$t', fieldId: '$name' },
    { op: 'createRecord', collectionId: '$t', values: { ...values, $n: 12, $price: { amount: '20', currency: 'EUR' } }, ref: 'first' },
    { op: 'createRecord', collectionId: '$t', values: { ...values, $n: 24 } },
  ], { pool: app.pool, source: 'Пример', clientId: randomUUID() })
  await openApp(page, app)
  await openSection(page, section)
  await page.getByRole('button', { name: 'Добавить в раздел' }).click()
  await page.getByRole('menuitem', { name: 'Карточка' }).click()
  const dialog = page.getByRole('dialog', { name: 'Новая карточка' })
  await dialog.getByRole('textbox', { name: 'Название' }).fill(title)
  await input(dialog).click()
  return { dialog, refs }
}

async function paste(field: Locator, text: string) {
  await field.evaluate((element, value) => {
    const data = new DataTransfer()
    data.setData('text/plain', value)
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
  }, text)
}

test('Сумму можно собрать с подсказками, поменять период и дописать деление и полосу', async ({ app, page, isMobile }) => {
  const name = 'Средний выпуск'
  const { dialog, refs } = await open(page, app, name)
  const field = input(dialog)
  const sum = dialog.getByRole('option').filter({ hasText: 'СУММ' })
  await expect(sum).toBeVisible()
  if (isMobile) await sum.tap()
  else {
    await page.keyboard.insertText('сум')
    await expect(dialog.getByRole('option')).toHaveCount(1)
    await field.press('Enter')
  }
  await expect(field).toHaveText('СУММ(')
  await paste(field, 'Партии.Размер)')
  await expect(dialog.getByTestId('widget-preview')).toContainText('36')
  await dialog.getByRole('button', { name: 'Добавить', exact: true }).click()
  await expect(dialog).toBeHidden()
  const card = item(page, name)
  await expect(card).toContainText('36')
  const settings = await openWidgetSettings(page, card, isMobile)
  const edited = input(settings)
  await expect(edited).toHaveText('СУММ(Партии.Размер)')
  await settings.getByRole('button', { name: 'Этот месяц', exact: true }).click()
  await expect(edited).toContainText('этот месяц')
  await edited.click()
  await edited.press('ControlOrMeta+End')
  await page.keyboard.insertText(' / 12')
  await expect(settings.getByTestId('widget-preview')).toContainText('3')
  await expect(settings.getByRole('group', { name: 'Период' })).toHaveCount(0)
  await settings.getByRole('textbox', { name: 'Полоса до' }).fill('10')
  await settings.getByRole('button', { name: 'Сохранить', exact: true }).click()
  await expect(settings).toBeHidden()
  await page.reload()
  await openSection(page, section)
  await expect(card).toContainText('3')
  const [stored] = await listWidgets({ pool: app.pool, sectionId: refs.s! })
  expect(stored?.bindings.value).toMatchObject({ kind: 'formula', formula: { op: 'divide' } })
  expect(stored?.bindings.limit).toMatchObject({ formula: { op: 'value', value: '10' } })
  await openWidgetSettings(page, card, isMobile)
  await expect(edited).toHaveText('СУММ(Партии.Размер; этот месяц) / 12')
  await expect(settings.getByRole('textbox', { name: 'Полоса до' })).toHaveValue('10')
})

test('Одинаковые названия после вставки требуют выбора. Поправка с IME сохраняет выбранную запись', async ({ app, page, isMobile }) => {
  const { dialog, refs } = await open(page, app, 'Поправка')
  const field = input(dialog)
  const add = dialog.getByRole('button', { name: 'Добавить', exact: true })
  await paste(field, 'Партии.Овал.Размер')
  await dialog.getByRole('textbox', { name: 'Название' }).click()
  const choice = dialog.getByRole('group', { name: 'Варианты формулы' }).getByRole('button').filter({ hasText: '12' })
  await expect(choice).toBeVisible()
  await expect(add).toBeDisabled()
  if (isMobile) await choice.tap()
  else await choice.click()
  await expect(dialog.getByTestId('widget-preview')).toContainText('12')
  await field.press('ControlOrMeta+End')
  const ime = await page.context().newCDPSession(page)
  try {
    await ime.send('Input.imeSetComposition', { text: ' + 1', selectionStart: 4, selectionEnd: 4 })
    await ime.send('Input.insertText', { text: ' + 2' })
  }
  finally { await ime.detach() }
  await expect(dialog.getByTestId('widget-preview')).toContainText('14')
  await add.click()
  await expect(dialog).toBeHidden()
  const [card] = await listWidgets({ pool: app.pool, sectionId: refs.s! })
  const binding = card?.bindings.value
  expect(binding?.kind === 'formula' && Object.values(binding.inputs)).toMatchObject([{ kind: 'record', recordId: refs.first }])
})

test('Выбор из таблицы и запоздалый просмотр оставляют последний ввод и его ID', async ({ app, page, isMobile }) => {
  const { dialog, refs } = await open(page, app, 'Живой просмотр')
  const field = input(dialog)
  await page.keyboard.insertText('Партии.Ов')
  const hint = dialog.getByRole('option').filter({ hasText: '12' })
  await expect(hint).toBeVisible()
  if (isMobile) await hint.tap()
  else {
    if (await hint.getAttribute('aria-selected') !== 'true') await field.press('ArrowDown')
    await field.press('Tab')
  }
  await expect(field).toContainText('Овал')
  let release!: () => void
  const pause = new Promise<void>((resolve) => { release = resolve })
  await page.route('**/api/formulas/preview', async (route) => {
    const response = await route.fetch()
    await pause
    await route.fulfill({ response })
  }, { times: 1 })
  const pending = page.waitForRequest('**/api/formulas/preview')
  await page.keyboard.insertText('.Размер')
  await pending
  const add = dialog.getByRole('button', { name: 'Добавить', exact: true })
  try {
    await expect(add).toBeDisabled()
    await page.keyboard.insertText(' + 5')
    await expect(dialog.getByTestId('widget-preview')).toContainText('17')
  }
  finally { release() }
  await add.click()
  await expect(dialog).toBeHidden()
  const [stored] = await listWidgets({ pool: app.pool, sectionId: refs.s! })
  expect(stored?.bindings.value).toMatchObject({ formula: { op: 'add' } })
  await expect(item(page, 'Живой просмотр')).toContainText('17')
})

test('Цельный блок последнего значения при дописывании не превращается в прежнюю сумму', async ({ app, page, isMobile }) => {
  const name = 'Размер партии'
  const { dialog } = await open(page, app, name)
  await paste(input(dialog), 'СУММ(Партии.Размер)')
  await dialog.getByRole('button', { name: 'Добавить', exact: true }).click()
  const settings = await openWidgetSettings(page, item(page, name), isMobile)
  const field = input(settings)
  await expect(field).toHaveText('СУММ(Партии.Размер)')
  await field.click()
  await field.press('ControlOrMeta+End')
  await page.keyboard.insertText(' ')
  await settings.getByRole('combobox', { name: 'Способ расчёта' }).selectOption('last')
  await expect(field).toContainText('с группировкой')
  await expect(settings.getByTestId('widget-preview')).toContainText('24')
  await field.press('ControlOrMeta+End')
  await page.keyboard.insertText(' + 1')
  await expect(settings).toContainText('без группировки')
  const save = settings.getByRole('button', { name: 'Сохранить', exact: true })
  await expect(save).toBeDisabled()
  await field.press('ControlOrMeta+z')
  await expect(field).not.toContainText('+ 1')
  await expect(save).toBeEnabled()
  await save.click()
  await expect(settings).toBeHidden()
  await expect(item(page, name)).toContainText('24')
})

test('Валюту подставленного числа видно при вводе и можно заменить, даже если исходные данные в другой валюте', async ({ app, page, isMobile }) => {
  const { dialog } = await open(page, app, 'С надбавкой')
  const field = input(dialog)
  const formula = 'СУММ(Партии.Цена) + 5'
  await paste(field, formula)
  await expect(field).toContainText('5 RUB')
  await expect(field).toBeFocused()
  await page.keyboard.type('0')
  await expect(field).toContainText('50 RUB')
  await expect(dialog.getByRole('listbox', { name: 'Подсказки' })).toBeVisible()
  await field.press('Escape')
  await expect(dialog.getByRole('status')).toContainText('одной валюте')
  await expect(dialog.getByRole('button', { name: 'Добавить', exact: true })).toBeDisabled()
  if (isMobile) {
    await field.getByText('RUB', { exact: true }).tap()
    await page.keyboard.type('EUR')
  }
  else await page.keyboard.type(' EUR')
  await expect(field).toContainText('50 EUR')
  await expect(field).not.toContainText('RUB')
  await expect(dialog.getByRole('status')).toContainText(/70\s*€/)
  await expect(dialog.getByRole('button', { name: 'Добавить', exact: true })).toBeEnabled()
})
