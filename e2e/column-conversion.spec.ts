import { randomUUID } from 'node:crypto'
import type { Locator, Page } from '@playwright/test'
import { applyPlan, describeCatalog, runQuery } from '../server/engine'
import type { Plan } from '../shared/commands'
import { expect, openApp, openJournal, openSection, test, type App } from './server'

const button = (parent: Page | Locator, name: string) => parent.getByRole('button', { name, exact: true })
const dialog = (page: Page, name: string) => page.getByRole('dialog', { name, exact: true })
const typeSelect = (editor: Locator) => editor.getByRole('combobox', { name: 'Вид столбца', exact: true })

async function showTable(page: Page) {
  await openSection(page, 'Мастерская')
  await page.getByRole('tab', { name: 'Партии', exact: true }).click()
  await expect(page.getByTestId('records').getByText('Первая партия', { exact: true })).toBeVisible()
}

async function setup(page: Page, app: App) {
  const { pool } = app
  const write = (commands: Plan) => applyPlan(commands, { pool, clientId: randomUUID(), source: 'Тест смены вида' })
  const { refs } = await write([
    { op: 'createSection', name: 'Мастерская', ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Партии', ref: 'table' },
    { op: 'addField', collectionId: '$table', name: 'Название', type: 'text', ref: 'title' },
    { op: 'setTitleField', collectionId: '$table', fieldId: '$title' },
    { op: 'addField', collectionId: '$table', name: 'Объём', type: 'text', ref: 'volume' },
    { op: 'addField', collectionId: '$table', name: 'Материал', type: 'text', ref: 'material' },
    { op: 'addField', collectionId: '$table', name: 'Код', type: 'text', required: true, ref: 'code' },
    { op: 'createRecord', collectionId: '$table', values: { $title: 'Первая партия', $volume: '12,50', $material: 'Картон', $code: 'вручную' }, ref: 'first' },
    { op: 'createRecord', collectionId: '$table', values: { $title: 'Вторая партия', $volume: 'не указано', $material: 'Плёнка', $code: '2' }, ref: 'second' },
    { op: 'createRecord', collectionId: '$table', values: { $title: 'Третья партия', $volume: '6', $material: 'Картон', $code: '3' }, ref: 'third' },
    { op: 'createCollection', sectionId: '$section', name: 'Материалы', ref: 'existing' },
    { op: 'addField', collectionId: '$existing', name: 'Название', type: 'text', ref: 'existingTitle' },
    { op: 'setTitleField', collectionId: '$existing', fieldId: '$existingTitle' },
    { op: 'createRecord', collectionId: '$existing', values: { $existingTitle: 'Картон' }, ref: 'cardboard' },
  ])
  await openApp(page, app)
  await showTable(page)
  const catalog = () => describeCatalog({ pool })
  const meta = async (id: string) => (await catalog()).fields.find(field => field.id === id)!
  async function values(collectionId: string, fieldId: string) {
    const result = await runQuery({ collectionId, select: [{ key: 'value', field: { fieldId } }] }, { pool })
    return Object.fromEntries(result.rows.map(row => [String(row.id), row.value]))
  }
  async function edit(name: string) {
    await button(page, 'Действия с таблицей').click()
    await page.getByRole('menuitem', { name: 'Столбцы', exact: true }).click()
    await button(dialog(page, 'Столбцы'), name).click()
    return dialog(page, 'Столбец')
  }
  return { refs, write, catalog, meta, values, edit }
}

test('Смена текста на число показывает потери, перечитывает конфликт и отменяется после перезагрузки', async ({ app, page }) => {
  const { refs, write, meta, values, edit } = await setup(page, app)
  const fieldId = refs.volume!
  const source = () => values(refs.table!, fieldId)
  const editor = await edit('Объём')
  const name = editor.getByRole('textbox', { name: 'Название', exact: true })
  const conversion = dialog(page, 'Текст → Число')
  const pick = () => typeSelect(editor).selectOption('decimal')

  await name.fill('Уточнённый объём')
  await pick()
  await expect(editor).toContainText('Сначала сохраните остальные изменения столбца.')
  await expect(name).toHaveValue('Уточнённый объём')
  await expect(conversion).toBeHidden()
  await name.fill('Объём')
  await pick()
  const failures = conversion.getByRole('region', { name: 'Непереведённые значения' })
  await expect(failures.getByRole('listitem').filter({ hasText: 'Вторая партия' })).toContainText('не указано')
  await expect(conversion).toContainText('2 значения переведутся.')
  expect(await meta(fieldId)).toMatchObject({ type: 'text' })
  expect(await source()).toEqual({ [refs.first!]: '12,50', [refs.second!]: 'не указано', [refs.third!]: '6' })
  await button(conversion, 'Назад').click()
  await expect(conversion).toBeHidden()
  await expect(name).toHaveValue('Объём')
  await expect(typeSelect(editor)).toHaveValue('text')

  await pick()
  const confirm = button(conversion, 'Сменить вид')
  await expect(confirm).toBeEnabled()
  await write([{
    op: 'updateRecord', collectionId: refs.table!, recordId: refs.third!, expectedVersion: 1,
    values: { [fieldId]: 'требует уточнения' },
  }])
  app.allowApiFailure('/api/plan', 409)
  await confirm.click()
  await expect(conversion).toContainText('Данные изменились. Проверьте обновлённый просмотр.')
  await expect(failures.getByRole('listitem').filter({ hasText: 'Третья партия' })).toContainText('требует уточнения')
  expect(await meta(fieldId)).toMatchObject({ type: 'text' })
  expect(await source()).toMatchObject({ [refs.third!]: 'требует уточнения' })
  await confirm.click()
  await expect(conversion).toBeHidden()
  await expect(dialog(page, 'Столбец')).toBeHidden()
  await expect(dialog(page, 'Столбцы')).toBeHidden()
  expect(await meta(fieldId)).toMatchObject({ id: fieldId, type: 'decimal' })
  expect(await source()).toEqual({ [refs.first!]: expect.stringMatching(/^12\.50?$/), [refs.second!]: null, [refs.third!]: null })

  await page.reload()
  await showTable(page)
  const reopened = await edit('Объём')
  await expect(typeSelect(reopened)).toHaveValue('decimal')
  await button(reopened, 'Закрыть').click()
  await openJournal(page)
  const entry = page.getByTestId('journal-entry').first()
  await entry.getByRole('button', { expanded: false }).click()
  await expect(entry).toContainText('Вид столбца «Объём»')
  await expect(entry).toContainText('Текст → Число')
  await button(entry, 'Отменить').click()
  await expect(entry).toContainText('Отменено')
  expect(await meta(fieldId)).toMatchObject({ id: fieldId, type: 'text' })
  expect(await source()).toEqual({
    [refs.first!]: '12,50', [refs.second!]: 'не указано', [refs.third!]: 'требует уточнения',
  })
})

test('Связь показывает новые записи и повторяет тот же план при потере ответа', async ({ app, page }) => {
  const { refs, catalog, meta, edit } = await setup(page, app)
  const editor = await edit('Материал')
  await typeSelect(editor).selectOption('link')
  const conversion = dialog(page, 'Текст → Связь с таблицей')
  const table = conversion.getByRole('combobox', { name: 'Таблица', exact: true })
  await expect(table.getByRole('option', { name: 'Новая таблица «Материал»' })).toBeAttached()
  await expect(table.getByRole('option', { name: 'Партии', exact: true })).toHaveCount(0)
  const records = conversion.getByRole('region', { name: 'Новые записи', exact: true })
  await expect(records.getByRole('listitem')).toHaveCount(2)
  await table.selectOption(refs.existing!)
  await expect(records.getByRole('listitem')).toHaveText(['Плёнка'])
  expect((await catalog()).collections.filter(collection => collection.name === 'Материал')).toHaveLength(0)

  const requests: { clientId: string, commands: Plan }[] = []
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/plan') requests.push(request.postDataJSON())
  })
  app.allowApiFailure('/api/plan', 'ERR_FAILED')
  await page.route('**/api/plan', async (route) => {
    await expect(await route.fetch()).toBeOK()
    await route.abort()
  }, { times: 1 })
  await button(conversion, 'Сменить вид').click()
  await expect(conversion.getByRole('alert')).toContainText('Ответ о смене вида не получен')
  await expect(table).toHaveValue(refs.existing!)
  await button(conversion, 'Повторить смену вида').click()
  await expect(conversion).toBeHidden()
  expect(requests).toHaveLength(2)
  expect(requests[0]?.commands).toMatchObject([{ op: 'convertField', fieldId: refs.material, targetCollectionId: refs.existing }])
  expect(requests[1]).toEqual(requests[0])
  expect(await meta(refs.material!)).toMatchObject({ id: refs.material, type: 'link', targetCollectionId: refs.existing })
  const linked = await runQuery({
    collectionId: refs.existing, select: [{ key: 'name', field: { fieldId: refs.existingTitle } }],
  }, { pool: app.pool })
  expect(linked.rows.map(row => row.name).sort()).toEqual(['Картон', 'Плёнка'])
})

test('Обязательный столбец показывает неподходящую запись и блокирует смену вида', async ({ app, page }) => {
  const { refs, meta, edit } = await setup(page, app)
  const editor = await edit('Код')
  await typeSelect(editor).selectOption('decimal')
  const conversion = dialog(page, 'Текст → Число')
  await expect(conversion.getByRole('alert')).toContainText(/обязател/i)
  await expect(conversion.getByRole('listitem').filter({ hasText: 'Первая партия' })).toContainText('вручную')
  await expect(button(conversion, 'Сменить вид')).toBeDisabled()
  await button(conversion, 'Назад').click()
  await expect(editor.getByRole('checkbox', { name: 'Обязательный', exact: true })).toBeChecked()
  expect(await meta(refs.code!)).toMatchObject({ type: 'text', required: true })
})
