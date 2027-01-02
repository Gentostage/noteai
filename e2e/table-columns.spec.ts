import { randomUUID } from 'node:crypto'
import type { Locator, Page } from '@playwright/test'
import { applyPlan, describeCatalog } from '../server/engine'
import { headers } from './entries'
import { expect, openApp, openSection, test, type App } from './server'

async function openTable(page: Page, app: App) {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Походы', ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Снаряжение', ref: 'table' },
    { op: 'addField', collectionId: '$table', name: 'Название', type: 'text', ref: 'title' },
    { op: 'addField', collectionId: '$table', name: 'Назначение', type: 'choice', ref: 'kind' },
    { op: 'addOption', fieldId: '$kind', name: 'Посуда', color: 'orange', ref: 'option' },
    { op: 'addField', collectionId: '$table', name: 'Вес', type: 'decimal', ref: 'weight' },
    { op: 'addField', collectionId: '$table', name: 'Комментарий', type: 'text', ref: 'note' },
    {
      op: 'createRecord', collectionId: '$table',
      values: { $title: 'Кружка', $kind: '$option', $weight: '0.2', $note: 'В боковом кармане' },
    },
    {
      op: 'setColumns', collectionId: '$table', expectedVersion: 1,
      columns: [{ fieldId: '$title' }, { fieldId: '$kind' }, { fieldId: '$weight', width: 140 }, { fieldId: '$note' }],
    },
    { op: 'setEvent', collectionId: '$table', event: { valueFieldId: '$weight', labelFieldId: '$note' } },
  ], { pool: app.pool, clientId: randomUUID(), source: 'Тест столбцов' })
  await openApp(page, app)
  await openSection(page, 'Походы')
  await page.getByRole('tab', { name: 'Снаряжение', exact: true }).click()
  await expect(page.getByTestId('records').getByText('Кружка', { exact: true })).toBeVisible()
  return refs
}

function controls(page: Page, isMobile: boolean) {
  const act = (locator: Locator) => isMobile ? locator.tap() : locator.click()
  const more = page.getByRole('button', { name: 'Действия с таблицей', exact: true })
  const list = page.getByRole('dialog', { name: 'Столбцы', exact: true })
  const edit = page.getByRole('dialog', { name: 'Столбец', exact: true })
  const button = (container: Locator, name: string) => container.getByRole('button', { name, exact: true })
  async function openColumns() {
    await act(more)
    await act(page.getByRole('menuitem', { name: 'Столбцы', exact: true }))
    await expect(list).toBeVisible()
  }
  return { act, more, list, edit, button, openColumns }
}

test('скрытые и переставленные столбцы, настройка вариантов, создание и возврат из архива', async ({ app, page, isMobile }) => {
  const refs = await openTable(page, app)
  const { act, more, list, edit, button, openColumns } = controls(page, isMobile)
  const records = page.getByTestId('records')
  const row = records.getByTestId(isMobile ? 'record' : 'record-actions')
  const record = page.getByRole('dialog', { name: 'Изменить запись', exact: true })
  const names = list.locator('[data-column-settings]')
  await openColumns()
  await expect(button(list, 'Скрыть «Название»')).toHaveCount(0)
  if (isMobile) {
    await act(button(list, 'Переставить «Вес»'))
    await act(button(list, 'Выше'))
  }
  else {
    await button(list, 'Переставить «Вес»').press('Enter')
    await button(list, 'Выше').press('Enter')
  }
  await expect(names).toHaveText(['Название', 'Вес', 'Назначение', 'Комментарий'])
  await act(button(list, 'Скрыть «Комментарий»'))
  await expect(button(list, 'Показать «Комментарий»')).toBeVisible()
  await act(button(list, 'Закрыть'))
  if (!isMobile) await expect(more).toBeFocused()
  await expect(records.getByText('В боковом кармане', { exact: true })).toHaveCount(0)

  await act(row)
  await expect(record.getByLabel('Комментарий', { exact: true })).toHaveValue('В боковом кармане')
  await expect(record.locator('form [data-slot=label]')).toHaveText(['Название', 'Вес', 'Назначение', 'Комментарий'])
  await act(button(record, 'Закрыть'))

  await openColumns()
  await act(button(list, 'Показать «Комментарий»'))
  await expect(button(list, 'Скрыть «Комментарий»')).toBeVisible()
  await act(button(list, 'Вес'))
  const width = edit.getByLabel('Ширина, px', { exact: true })
  if (isMobile) await expect(width).toHaveCount(0)
  else await expect(width).toBeVisible()
  await edit.getByLabel('Название', { exact: true }).fill('Масса')
  await edit.getByLabel('Обязательный', { exact: true }).check()
  await act(button(edit, 'Сохранить'))
  await expect(button(list, 'Масса')).toBeVisible()
  await act(button(list, 'Назначение'))
  await act(button(edit, 'Цвет варианта «Посуда»'))
  await act(page.getByRole('button', { name: 'Красный', exact: true }))
  await act(button(edit, 'Вариант'))
  await edit.getByLabel('Название варианта 2', { exact: true }).fill('Приборы')
  await act(button(edit, 'Сохранить'))
  await expect(list).toBeVisible()

  await act(button(list, 'Столбец'))
  const create = page.getByRole('dialog', { name: 'Новый столбец', exact: true })
  await create.getByLabel('Название', { exact: true }).fill('Количество')
  await act(button(create, 'Число'))
  await create.getByLabel('Единица измерения', { exact: true }).fill('шт')
  await act(button(create, 'Создать'))
  await expect(names).toHaveText(['Название', 'Масса', 'Назначение', 'Комментарий', 'Количество'])
  await act(button(list, 'Комментарий'))
  await act(button(edit, 'Убрать в архив'))
  await expect(edit.getByText('Убрать «Комментарий» в архив? Данные сохранятся.', { exact: true })).toBeVisible()
  await act(button(edit, 'Убрать в архив'))
  await expect(button(list, 'Комментарий')).toHaveCount(0)
  await act(button(list, 'Закрыть'))
  // Схема вернулась раньше значений. Открывать старую строку с пустым полем нельзя.
  const resume = Promise.withResolvers<undefined>()
  const restored = page.waitForRequest(request => new URL(request.url()).pathname === '/api/query'
    && request.postDataJSON().select?.some(({ key }: { key: string }) => key === refs.note))
  await page.route('**/api/query', async (route) => {
    await resume.promise
    await route.continue()
  })
  try {
    await act(page.getByRole('button', { name: 'Вернуть', exact: true }))
    await restored
    await expect(records.getByRole('status', { name: 'Загрузка записей' })).toBeVisible()
    await expect(row).toHaveCount(0)
  }
  finally { resume.resolve(undefined) }
  await act(row)
  await expect(record.getByLabel('Комментарий', { exact: true })).toHaveValue('В боковом кармане')
  await expect(record.getByLabel('Масса', { exact: true })).toHaveAttribute('aria-required', 'true')
  const choice = record.getByRole('combobox', { name: 'Назначение', exact: true })
  await expect(choice.locator('span[style*="background-color"]')).toHaveCSS('background-color', 'rgb(200, 64, 76)')
  await act(choice)
  await expect(page.getByRole('option', { name: 'Приборы', exact: true })).toBeVisible()
})

test('перенос и ширина столбца мышью @desktop', async ({ app, page }) => {
  const refs = await openTable(page, app)
  const { list, edit, button, openColumns } = controls(page, false)
  const records = page.getByTestId('records')
  const header = (fieldId: string) => records.locator(`th[data-field-id="${fieldId}"]`)
  const weight = header(refs.weight!)
  const grip = await weight.locator('[data-column-resize]').boundingBox()
  const before = await weight.boundingBox()
  expect(grip).toBeTruthy()
  expect(before).toBeTruthy()
  const start = { x: grip!.x + grip!.width / 2, y: grip!.y + grip!.height / 2 }
  await page.mouse.move(start.x, start.y)
  await page.mouse.down()
  await page.mouse.move(start.x + 64, start.y, { steps: 5 })
  await page.mouse.up()

  await openColumns()
  await button(list, 'Вес').click()
  const width = edit.getByLabel('Ширина, px', { exact: true })
  const resized = Math.min(640, Math.round(before!.width + 64))
  await expect(width).toHaveValue(String(resized))
  await expect(weight).toHaveCSS('width', resized + 'px')
  await width.fill('88')
  await button(edit, 'Сохранить').click()
  await expect(list).toBeVisible()
  await button(list, 'Закрыть').click()
  await expect(weight).toHaveCSS('width', '88px')
  await weight.locator('[data-column-name]').hover()
  const target = await header(refs.kind!).boundingBox()
  const source = await weight.locator('[data-column-name]').boundingBox()
  expect(target).toBeTruthy()
  expect(source).toBeTruthy()
  await page.mouse.move(source!.x + source!.width / 2, source!.y + source!.height / 2)
  await page.mouse.down()
  await page.mouse.move(target!.x + target!.width / 4, target!.y + target!.height / 2, { steps: 5 })
  await page.mouse.up()
  await expect(records.locator('th[data-field-id] [data-column-name]')).toHaveText(['Название', 'Вес', 'Назначение', 'Комментарий'])
  await weight.hover()
  await button(weight, 'Действия со столбцом «Вес»').click()
  await page.getByRole('menuitem', { name: 'Настроить', exact: true }).click()
  await expect(edit.getByLabel('Название', { exact: true })).toHaveValue('Вес')
  await button(edit, 'Закрыть').click()
  await expect(button(weight, 'Действия со столбцом «Вес»')).toBeFocused()
})

test('Архив столбца снимает название и подпись, дату защищает до подтверждения', async ({ app, page, isMobile }) => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Пробные оттиски', ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Партии', ref: 'c' },
    { op: 'addField', collectionId: '$c', name: 'Код', type: 'text', ref: 'code' },
    { op: 'addField', collectionId: '$c', name: 'Подпись', type: 'text', ref: 'label' },
    { op: 'addField', collectionId: '$c', name: 'День', type: 'date', ref: 'date' },
    { op: 'setTitleField', collectionId: '$c', fieldId: '$label' },
    { op: 'setEvent', collectionId: '$c', event: { dateFieldId: '$date', labelFieldId: '$label' } },
    { op: 'createRecord', collectionId: '$c', values: { $code: 'БО-13', $label: 'Проба на льне', $date: '2026-03-28' } },
  ], { pool: app.pool, clientId: randomUUID(), source: 'Тест столбцов' })
  const table = async () => (await describeCatalog({ pool: app.pool })).collections.find(c => c.id === refs.c)
  await openApp(page, app)
  await openSection(page, 'Пробные оттиски')
  await page.getByRole('tab', { name: 'Партии', exact: true }).click()
  const { act, list, edit, button, openColumns } = controls(page, isMobile)
  const archive = button(edit, 'Убрать в архив')
  await openColumns()
  await act(button(list, 'День'))
  await expect(edit.getByRole('status')).toContainText('чате раздела')
  await expect(edit.getByRole('status')).toContainText(/дат/iu)
  await expect(archive).toHaveCount(0)
  await act(button(edit, 'К столбцам'))
  const writes: string[] = []
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/plan') writes.push(request.method())
  })
  await act(button(list, 'Подпись'))
  await act(archive)
  await expect(edit.getByText('Записи будут называться по другому столбцу.')).toBeVisible()
  expect(writes).toEqual([])
  await act(button(edit, 'Отмена'))
  await expect(edit.getByLabel('Название', { exact: true })).toHaveValue('Подпись')
  expect(writes).toEqual([])
  await act(archive)
  await act(archive)
  await expect(list).toBeVisible()
  await expect(button(list, 'Подпись')).toHaveCount(0)
  expect(writes).toEqual(['POST'])
  expect(await table()).toMatchObject({ titleFieldId: null, event: { dateFieldId: refs.date } })
  expect((await table())?.event?.labelFieldId).toBeUndefined()
  await act(button(list, 'Закрыть'))
  await act(page.getByRole('button', { name: 'Вернуть', exact: true }))
  await expect(page.getByTestId('records')).toContainText('Проба на льне')
  expect(await table()).toMatchObject({
    titleFieldId: refs.label, event: { dateFieldId: refs.date, labelFieldId: refs.label },
  })

  await openColumns()
  await act(button(list, 'Подпись'))
  await act(archive)
  await expect(edit.getByText('Записи будут называться по другому столбцу.')).toBeVisible()
  await expect(await page.request.post(app.origin + '/api/plan', { headers, data: {
    clientId: randomUUID(), commands: [{ op: 'setTitleField', collectionId: refs.c, fieldId: refs.code }],
  } })).toBeOK()
  app.allowApiFailure('/api/plan', 409)
  await act(archive)
  await expect(edit.getByRole('alert')).toContainText('Таблицу уже изменили')
  expect(await table()).toMatchObject({ titleFieldId: refs.code, event: { labelFieldId: refs.label } })
})
