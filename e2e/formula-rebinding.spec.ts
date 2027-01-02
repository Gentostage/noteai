import { randomUUID } from 'node:crypto'
import { applyPlan, listWidgets } from '../server/engine'
import type { FormulaPreviewRequest } from '../shared/formula-preview'
import { headers } from './entries'
import { expect, login, openApp, openSection, test } from './server'

test('После переименования в другом окне формула карточки держит прежнюю запись', async ({ app, page }) => {
  const section = 'Изготовление'
  const { refs } = await applyPlan([
    { op: 'createSection', name: section, ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Партии', ref: 'table' },
    { op: 'addField', collectionId: '$table', name: 'Название', type: 'text', ref: 'name' },
    { op: 'setTitleField', collectionId: '$table', fieldId: '$name' },
    { op: 'addField', collectionId: '$table', name: 'Размер', type: 'integer', ref: 'size' },
    { op: 'createRecord', collectionId: '$table', values: { $name: 'Овал', $size: 12 }, ref: 'original' },
    { op: 'createRecord', collectionId: '$table', values: { $name: 'Заготовка', $size: 24 }, ref: 'other' },
  ], { pool: app.pool, source: 'Пример', clientId: randomUUID() })
  await openApp(page, app)
  await openSection(page, section)
  await page.getByRole('button', { name: 'Добавить в раздел' }).click()
  await page.getByRole('menuitem', { name: 'Карточка', exact: true }).click()
  const editor = page.getByRole('dialog', { name: 'Новая карточка', exact: true })
  const title = editor.getByRole('textbox', { name: 'Название', exact: true })
  const field = editor.getByRole('textbox', { name: 'Формула', exact: true })
  const preview = editor.getByTestId('widget-preview')
  await title.fill('Размер партии')
  await field.click()
  await page.keyboard.insertText('Партии.Овал.Размер+1')
  await expect(preview).toContainText('13')
  await title.click()
  await expect(field).toHaveText('Партии.Овал.Размер + 1')

  const other = await app.otherPage()
  await login(other.request, app)
  await expect(await other.request.post(app.origin + '/api/plan', { headers, data: {
    clientId: randomUUID(),
    commands: [
      { op: 'updateRecord', collectionId: refs.table, recordId: refs.original, expectedVersion: 1, values: { [refs.name!]: 'Контур' } },
      { op: 'updateRecord', collectionId: refs.table, recordId: refs.other, expectedVersion: 1, values: { [refs.name!]: 'Овал' } },
    ],
  } })).toBeOK()

  const newTitle = 'Уточнённый размер'
  const updated = page.waitForResponse((response) =>
    new URL(response.url()).pathname === '/api/formulas/preview'
    && (response.request().postDataJSON() as FormulaPreviewRequest).widget?.title === newTitle)
  await title.fill(newTitle)
  const response = await updated
  expect(response.status()).toBe(200)
  const body: FormulaPreviewRequest = response.request().postDataJSON()
  expect(body.document?.refs).toContainEqual(expect.objectContaining({ kind: 'record', id: refs.original }))
  await expect(field).toHaveText('Партии.Контур.Размер + 1')
  await expect(preview).toContainText('13')

  await field.click()
  await field.press('End')
  await page.keyboard.insertText(' + 2')
  await expect(preview).toContainText('15')
  await editor.getByRole('button', { name: 'Добавить', exact: true }).click()
  await expect(editor).toBeHidden()
  const [stored] = await listWidgets({ pool: app.pool, sectionId: refs.section! })
  const binding = stored?.bindings.value
  expect(binding?.kind === 'formula' && Object.values(binding.inputs)).toMatchObject([{ kind: 'record', recordId: refs.original }])
})
