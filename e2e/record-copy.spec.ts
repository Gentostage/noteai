import { randomUUID } from 'node:crypto'
import { applyPlan, readRecordParts, runQuery } from '../server/engine'
import { saveFile } from '../server/files'
import { filesFor } from '../server/files/storage'
import type { Plan } from '../shared/commands'
import { png } from '../tests/image-fixtures'
import { button, headers } from './entries'
import { expect, openApp, openSection, test, type App } from './server'

const sourceTitle = 'Контрольная партия'
const sourceTime = '2026-03-17T09:32:10.123456Z'
const copyTime = '2027-01-02T22:35:47.000Z'
const amount = { amount: '94.50', currency: 'EUR' }
const partCount = 201

async function seed(app: App) {
  const file = await saveFile(app.pool, filesFor(app.pool), randomUUID(), 'Снимок.png', (async function* () { yield png() })(), new AbortController().signal)
  const parts: Plan = Array.from({ length: partCount }, (_, index) => ({
    op: 'createRecord', collectionId: '$parts', ref: `part${index + 1}`,
    values: { $parentLink: '$original', $material: '$oak', $order: index + 1, $quantity: index + 1 },
  }))
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Мастерская', ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Партии', ref: 'batches' },
    { op: 'addField', collectionId: '$batches', name: 'Название', type: 'text', required: true, ref: 'title' },
    { op: 'setTitleField', collectionId: '$batches', fieldId: '$title' },
    { op: 'addField', collectionId: '$batches', name: 'Приёмка', type: 'datetime', ref: 'eventTime' },
    { op: 'addField', collectionId: '$batches', name: 'Предыдущий замер', type: 'datetime', ref: 'measurement' },
    { op: 'addField', collectionId: '$batches', name: 'Дата чертежа', type: 'date', ref: 'drawingDate' },
    { op: 'addField', collectionId: '$batches', name: 'Цена', type: 'money', ref: 'price' },
    { op: 'addField', collectionId: '$batches', name: 'Вне итогов', type: 'boolean', ref: 'exclude' },
    { op: 'setExclusionField', collectionId: '$batches', fieldId: '$exclude' },
    { op: 'setEvent', collectionId: '$batches', event: { dateFieldId: '$eventTime' } },
    { op: 'createCollection', sectionId: '$section', name: 'Материалы', ref: 'materials' },
    { op: 'addField', collectionId: '$materials', name: 'Название', type: 'text', ref: 'materialName' },
    { op: 'setTitleField', collectionId: '$materials', fieldId: '$materialName' },
    { op: 'createRecord', collectionId: '$materials', ref: 'oak', values: { $materialName: 'Дуб' } },
    { op: 'addField', collectionId: '$batches', name: 'Материал партии', type: 'link', targetCollectionId: '$materials', ref: 'batchMaterial' },
    { op: 'createCollection', sectionId: '$section', name: 'Компоненты', ref: 'parts' },
    { op: 'addField', collectionId: '$parts', name: 'Партия', type: 'link', targetCollectionId: '$batches', required: true, ref: 'parentLink' },
    { op: 'addField', collectionId: '$parts', name: 'Материал', type: 'link', targetCollectionId: '$materials', ref: 'material' },
    { op: 'addField', collectionId: '$parts', name: 'Номер', type: 'integer', ref: 'order' },
    { op: 'addField', collectionId: '$parts', name: 'Количество', type: 'integer', required: true, ref: 'quantity' },
    { op: 'setInside', fieldId: '$parentLink', inside: { groupFieldId: '$material', orderFieldId: '$order' } },
    { op: 'addComputedField', collectionId: '$batches', name: 'Всего штук', ref: 'total', computed: {
      sourceCollectionId: '$parts', linkFieldId: '$parentLink', aggregate: 'sum', fieldId: '$quantity',
    } },
    { op: 'createRecord', collectionId: '$batches', ref: 'original', fileIds: [file.id], values: {
      $title: sourceTitle, $eventTime: sourceTime, $measurement: sourceTime, $drawingDate: '2026-03-14',
      $price: amount, $exclude: true, $batchMaterial: '$oak',
    } },
    ...parts,
  ], { pool: app.pool, clientId: randomUUID(), source: 'Сборка партии' })
  return refs
}

test('Копия собирает все страницы строк и сохраняет их вместе с новой записью', async ({ app, page }) => {
  const refs = await seed(app)
  await page.clock.setFixedTime(new Date(copyTime))
  await openApp(page, app)
  await openSection(page, 'Мастерская')
  await page.getByRole('tab', { name: 'Партии', exact: true }).click()
  const table = page.getByTestId('records')
  await table.getByText(sourceTitle, { exact: true }).click()
  const original = page.getByRole('dialog', { name: 'Изменить запись', exact: true })
  await expect(button(original, 'Открыть Снимок.png')).toBeVisible()
  await expect(button(original, 'Показать ещё')).toBeVisible()

  const plans: { commands: Plan, expectedParts?: unknown }[] = []
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url() === app.origin + '/api/plan') plans.push(request.postDataJSON())
  })
  const offsets: number[] = []
  let changeParts = true
  await page.route('**/api/record-parts', async (route) => {
    const { offset } = route.request().postDataJSON() as { offset: number }
    offsets.push(offset)
    if (offset === 200 && changeParts) {
      changeParts = false
      await expect(await page.request.post(app.origin + '/api/plan', { headers, data: {
        clientId: randomUUID(), commands: [{
          op: 'updateRecord', collectionId: refs.parts, recordId: refs.part201, expectedVersion: 1,
          values: { [refs.quantity!]: 212 },
        }],
      } })).toBeOK()
    }
    await route.continue()
  })
  await button(original, 'Действия с записью').click()
  await page.getByRole('menuitem', { name: 'Сделать копию', exact: true }).click()
  const copy = page.getByRole('dialog', { name: 'Копия записи', exact: true })
  const save = button(copy, 'Сохранить')
  const title = copy.getByLabel('Название', { exact: true })
  await expect(copy.getByText('Запись или строки внутри неё изменились. Откройте запись заново.')).toBeVisible()
  await expect(save).toBeDisabled()
  expect(plans).toHaveLength(0)
  await button(copy, 'Повторить').click()
  const oak = copy.getByRole('group', { name: 'Дуб', exact: true })
  await expect(oak.getByRole('button', { name: /^\d+$/ })).toHaveCount(partCount)
  await expect(button(oak, '212')).toBeVisible()
  expect(offsets).toEqual([0, 200, 0, 200])
  await expect(title).toHaveValue(sourceTitle)
  await expect(button(copy, 'Материал партии')).toHaveText('Дуб')
  await expect(button(copy, 'Цена: валюта')).toHaveText('EUR')
  await expect(copy.getByRole('combobox', { name: 'Вне итогов', exact: true })).toHaveText('Да')
  await expect(button(copy, 'Открыть Снимок.png')).toHaveCount(0)

  await title.fill('')
  await save.click()
  await expect(title).toHaveAccessibleDescription(/Заполните поле «Название»/)
  const copiedTitle = 'Дополнительная партия'
  await title.fill(copiedTitle)
  await button(copy, 'Закрыть').click()
  await expect(copy.getByText('Изменения не сохранены')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(title).toHaveValue(copiedTitle)
  expect(plans).toHaveLength(0)

  const renamed = 'Партия после сверки'
  const refresh = page.waitForResponse(response => response.url() === app.origin + '/api/query'
    && response.request().postDataJSON()?.collectionId === refs.batches)
  await expect(await page.request.post(app.origin + '/api/plan', { headers, data: {
    clientId: randomUUID(), commands: [{
      op: 'updateRecord', collectionId: refs.batches, recordId: refs.original, expectedVersion: 1,
      values: { [refs.title!]: renamed },
    }],
  } })).toBeOK()
  await refresh
  await expect(title).toHaveValue(copiedTitle)

  const saved = page.waitForResponse(response => response.url() === app.origin + '/api/plan')
  await save.click()
  const reply = await saved
  expect(reply.ok()).toBe(true)
  const { refs: copiedRefs } = await reply.json()
  await expect(copy).toBeHidden()
  expect(plans).toHaveLength(1)
  expect(plans[0]?.expectedParts).toBeUndefined()
  expect(plans[0]?.commands).toHaveLength(partCount + 1)
  expect(plans[0]?.commands[0]).toEqual({ op: 'createRecord', collectionId: refs.batches, ref: 'parent', values: {
    [refs.title!]: copiedTitle, [refs.eventTime!]: copyTime, [refs.drawingDate!]: '2026-03-14', [refs.measurement!]: sourceTime,
    [refs.price!]: expect.objectContaining({ currency: 'EUR' }), [refs.exclude!]: true, [refs.batchMaterial!]: refs.oak,
  } })
  const last = await readRecordParts({ collectionId: refs.batches, recordId: copiedRefs.parent, offset: 200 }, { pool: app.pool })
  expect(last.total).toBe(partCount)
  expect(last.rows[0]?.row).toMatchObject({ [refs.order!]: 201, [refs.quantity!]: 212, [refs.material!]: { id: refs.oak } })
  expect(last.rows[0]?.row.id).not.toBe(refs.part201)
  const data = await runQuery({ collectionId: refs.batches, recordIds: [refs.original, copiedRefs.parent], select: [
    { key: 'name', field: { fieldId: refs.title } }, { key: 'total', field: { fieldId: refs.total } },
  ] }, { pool: app.pool })
  expect(data.rows).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: renamed }), expect.objectContaining({ name: copiedTitle, total: '20312' }),
  ]))
})

test('Копия берёт дату события в часовом поясе аккаунта, переход из черновика требует подтверждения', async ({ app, page }) => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Мастерская', ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Замеры', ref: 'collection' },
    { op: 'addField', collectionId: '$collection', name: 'Название', type: 'text', ref: 'title' },
    { op: 'setTitleField', collectionId: '$collection', fieldId: '$title' },
    { op: 'addField', collectionId: '$collection', name: 'Дата замера', type: 'date', ref: 'date' },
    { op: 'setEvent', collectionId: '$collection', event: { dateFieldId: '$date' } },
    { op: 'createRecord', collectionId: '$collection', values: { $title: 'Предварительный замер', $date: '2026-03-16' } },
  ], { pool: app.pool, clientId: randomUUID(), source: 'Замер проёма' })
  await page.clock.setFixedTime(new Date(copyTime))
  await openApp(page, app)
  await openSection(page, 'Мастерская')
  await page.getByRole('tab', { name: 'Замеры', exact: true }).click()
  await page.getByTestId('records').getByText('Предварительный замер', { exact: true }).click()
  const original = page.getByRole('dialog', { name: 'Изменить запись', exact: true })
  const title = original.getByLabel('Название', { exact: true })
  const menu = button(original, 'Действия с записью')
  const copyAction = page.getByRole('menuitem', { name: 'Сделать копию', exact: true })
  await title.fill('Несохранённое название')
  await expect(button(original, 'Сохранить')).toBeVisible()
  await menu.click()
  await copyAction.click()
  await expect(original.getByText('Изменения не сохранены')).toBeVisible()
  await button(original, 'Отмена').click()
  await expect(title).toHaveValue('Несохранённое название')

  await menu.click()
  await copyAction.click()
  await button(original, 'Не сохранять и сделать копию').click()
  const copy = page.getByRole('dialog', { name: 'Копия записи', exact: true })
  await expect(copy.getByLabel('Название', { exact: true })).toHaveValue('Предварительный замер')
  await copy.getByLabel('Название', { exact: true }).fill('Повторный замер')
  const request = page.waitForRequest(item => item.url() === app.origin + '/api/plan')
  await button(copy, 'Сохранить').click()
  await expect(copy).toBeHidden()
  expect((await request).postDataJSON().commands).toEqual([{
    op: 'createRecord', collectionId: refs.collection, values: { [refs.title!]: 'Повторный замер', [refs.date!]: '2027-01-03' },
  }])
})
