import { randomUUID } from 'node:crypto'
import type { Locator, Page } from '@playwright/test'
import { applyPlan } from '../server/engine'
import type { Plan } from '../shared/commands'
import { png } from '../tests/image-fixtures'
import { button } from './entries'
import { expect, openApp, openJournal, openSection, test, type App } from './server'

const recordName = 'Подставка для чертежей'
const originalDescription = 'Проверить сборку.'
const firstPhoto = 'Общий вид.png'
const secondPhoto = 'Место крепления.png'
const documentName = 'Размеры.txt'

async function seed(app: App) {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Мастерская', ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Изделия', ref: 'products' },
    { op: 'addField', collectionId: '$products', name: 'Название', type: 'text', required: true, ref: 'name' },
    { op: 'setTitleField', collectionId: '$products', fieldId: '$name' },
    { op: 'addField', collectionId: '$products', name: 'Описание', type: 'text', ref: 'body' },
    { op: 'createCollection', sectionId: '$section', name: 'Детали', ref: 'parts' },
    { op: 'addField', collectionId: '$parts', name: 'Изделие', type: 'link', targetCollectionId: '$products', ref: 'parent' },
    { op: 'addField', collectionId: '$parts', name: 'Длина', type: 'integer', ref: 'length' },
    { op: 'setInside', fieldId: '$parent', inside: {} },
    { op: 'createRecord', collectionId: '$products', ref: 'original', values: { $name: recordName, $body: originalDescription } },
    { op: 'createRecord', collectionId: '$parts', ref: 'part', values: { $parent: '$original', $length: 8 } },
  ], { pool: app.pool, clientId: randomUUID(), source: 'Сборка подставки' })
  return refs
}

async function openProducts(page: Page) {
  await openSection(page, 'Мастерская')
  await page.getByRole('tab', { name: 'Изделия', exact: true }).click()
}

const row = (page: Page, name: string) => page.getByTestId('records').getByText(name, { exact: true })
const editDialog = (page: Page) => page.getByRole('dialog', { name: 'Изменить запись', exact: true })
const files = (dialog: Locator) => dialog.getByRole('group', { name: 'Файлы записи', exact: true })
const photo = (name: string) => ({ name, mimeType: 'image/png', buffer: png() })
const document = { name: documentName, mimeType: 'text/plain', buffer: Buffer.from('Стойка 35 см') }

async function chooseFiles(page: Page, dialog: Locator, mobile: boolean, selection: ReturnType<typeof photo>[]) {
  const chooser = page.waitForEvent('filechooser')
  await button(files(dialog), 'Файл').click()
  if (mobile) {
    await expect(page.getByRole('menuitem', { name: 'Снять фото', exact: true })).toBeVisible()
    await page.getByRole('menuitem', { name: 'Выбрать файлы', exact: true }).click()
  }
  await (await chooser).setFiles(selection)
}

function watchPlans(page: Page, app: App) {
  const plans: { clientId: string, commands: Plan }[] = []
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url() === app.origin + '/api/plan') plans.push(request.postDataJSON())
  })
  return plans
}

test('Загрузка и сохранение файлов повторяются после потери ответа, отдельная правка строки оставляет черновик', async ({ app, page, isMobile }) => {
  const refs = await seed(app)
  await openApp(page, app)
  await openProducts(page)
  await row(page, recordName).click()
  const dialog = editDialog(page)
  const attachments = files(dialog)
  const save = button(dialog, 'Сохранить')
  const description = dialog.getByLabel('Описание', { exact: true })
  await description.fill('Черновик описания')
  const plans = watchPlans(page, app)
  const uploads = new Map<string, string[]>()
  page.on('request', (request) => {
    if (request.method() !== 'POST' || request.url() !== app.origin + '/api/files') return
    const headers = request.headers()
    const name = decodeURIComponent(headers['x-noteai-file-name']!)
    uploads.set(name, [...uploads.get(name) ?? [], headers['x-noteai-client-id']!])
  })
  app.allowApiFailure('/api/files', 'ERR_FAILED')
  await page.route('**/api/files', async (route) => {
    await expect(await route.fetch()).toBeOK()
    await route.abort()
  }, { times: 1 })
  await chooseFiles(page, dialog, isMobile, [photo(firstPhoto), photo(secondPhoto), document])
  await expect(attachments.getByRole('alert')).toHaveText('Не удалось загрузить файл. Проверьте подключение.')
  await expect(description).toHaveValue('Черновик описания')
  await expect(save).toBeDisabled()
  await button(attachments, 'Повторить').click()
  await expect(button(attachments, `Открыть ${firstPhoto}`)).toBeVisible()
  await expect(button(attachments, `Открыть ${secondPhoto}`)).toBeVisible()
  await expect(attachments.getByRole('link', { name: documentName, exact: true })).toBeVisible()
  expect(uploads.get(firstPhoto)).toEqual([expect.any(String), uploads.get(firstPhoto)?.[0]])
  expect(plans).toHaveLength(0)

  const parts = dialog.getByRole('group', { name: 'Детали', exact: true })
  await button(parts, '8').click()
  await parts.getByLabel('Длина', { exact: true }).fill('9')
  await button(parts, 'Сохранить строку').click()
  await expect(parts.getByLabel('Длина', { exact: true })).toBeHidden()
  expect(plans[0]?.commands).toEqual([{ op: 'updateRecord', collectionId: refs.parts, recordId: refs.part, expectedVersion: 1, values: { [refs.length!]: 9 } }])
  await expect(description).toHaveValue('Черновик описания')
  await expect(button(attachments, `Открыть ${firstPhoto}`)).toBeVisible()
  await description.fill(originalDescription)

  await button(attachments, `Открыть ${firstPhoto}`).click()
  const viewer = page.getByRole('dialog', { name: firstPhoto, exact: true })
  await expect(viewer.getByRole('img', { name: firstPhoto })).toBeVisible()
  await button(viewer, 'Следующее изображение').click()
  const next = page.getByRole('dialog', { name: secondPhoto, exact: true })
  await expect(next.getByRole('img', { name: secondPhoto })).toBeVisible()
  await button(next, 'Закрыть').click()
  await expect(dialog).toBeVisible()

  app.allowApiFailure('/api/plan', 'ERR_FAILED')
  await page.route('**/api/plan', async (route) => {
    await expect(await route.fetch()).toBeOK()
    await route.abort()
  }, { times: 1 })
  await save.click()
  await expect(dialog.getByText('Нет ответа сервера. Повторите сохранение.', { exact: true })).toBeVisible()
  await expect(attachments.getByRole('link', { name: documentName, exact: true })).toBeVisible()
  await save.click()
  await expect(dialog).toBeHidden()
  expect(plans).toHaveLength(3)
  expect(plans[1]?.commands).toEqual([{
    op: 'updateRecord', collectionId: refs.products, recordId: refs.original, expectedVersion: 1,
    values: {}, fileIds: [expect.any(String), expect.any(String), expect.any(String)],
  }])
  expect(plans[2]).toEqual(plans[1])

  await row(page, recordName).click()
  const reopened = files(editDialog(page))
  await expect(reopened.getByRole('button', { name: /^Открыть / }).first()).toHaveAccessibleName(`Открыть ${firstPhoto}`)
  await expect(reopened.getByRole('button', { name: /^Открыть / }).last()).toHaveAccessibleName(`Открыть ${secondPhoto}`)
  const downloaded = page.waitForEvent('download')
  await reopened.getByRole('link', { name: documentName, exact: true }).click()
  expect((await downloaded).suggestedFilename()).toBe(documentName)
})

test('Новая запись сохраняет файл, удаление и отмена возвращают его, «Убрать» меняет только привязку', async ({ app, page, isMobile }) => {
  const refs = await seed(app)
  await openApp(page, app)
  await openProducts(page)
  const newName = 'Деревянная рамка'
  await button(page.getByTestId('section-data'), 'Добавить запись').click()
  const adding = page.getByRole('dialog', { name: 'Добавить запись', exact: true })
  await adding.getByLabel('Название', { exact: true }).fill(newName)
  await chooseFiles(page, adding, isMobile, [photo(firstPhoto)])
  await expect(button(files(adding), `Открыть ${firstPhoto}`)).toBeVisible()
  const plans = watchPlans(page, app)
  await button(adding, 'Сохранить').click()
  await expect(adding).toBeHidden()
  expect(plans[0]?.commands).toEqual([{
    op: 'createRecord', collectionId: refs.products, values: { [refs.name!]: newName }, fileIds: [expect.any(String)],
  }])

  await row(page, newName).click()
  const dialog = editDialog(page)
  const attachments = files(dialog)
  await expect(button(attachments, `Открыть ${firstPhoto}`)).toBeVisible()
  await button(dialog, 'Действия с записью').click()
  await page.getByRole('menuitem', { name: 'Удалить запись', exact: true }).click()
  await button(page.getByRole('dialog', { name: 'Удалить запись', exact: true }), 'Удалить').click()
  await expect(row(page, newName)).toBeHidden()

  await openJournal(page)
  const deletion = page.getByTestId('journal-entry').first()
  await deletion.getByRole('button', { expanded: false }).click()
  await button(deletion, 'Отменить').click()
  await expect(deletion).toContainText('Отменено')
  await button(page.getByRole('dialog', { name: 'Журнал', exact: true }), 'Закрыть').click()
  await openProducts(page)
  await row(page, newName).click()
  await expect(button(attachments, `Открыть ${firstPhoto}`)).toBeVisible()
  await button(attachments, `Убрать ${firstPhoto}`).click()
  await button(dialog, 'Сохранить').click()
  await expect(dialog).toBeHidden()
  expect(plans.at(-1)?.commands).toMatchObject([{ op: 'updateRecord', collectionId: refs.products, values: {}, fileIds: [] }])
  await row(page, newName).click()
  await expect(button(attachments, `Открыть ${firstPhoto}`)).toHaveCount(0)
  const creation = plans[0]?.commands[0]
  const id = creation?.op === 'createRecord' && creation.fileIds?.[0]
  await expect(await page.request.get(`${app.origin}/api/files/${id}`)).toBeOK()
})
