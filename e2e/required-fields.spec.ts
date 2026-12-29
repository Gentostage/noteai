import { randomUUID } from 'node:crypto'
import { applyPlan, runQuery } from '../server/engine'
import { expect, openApp, openSection, test } from './server'

test('форма показывает ошибку у обязательного поля и переводит фокус к нему до и после отправки', async ({ app, page }) => {
  const { pool } = app
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Мастерская', ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Стенды', ref: 'stands' },
    { op: 'addField', collectionId: '$stands', type: 'text', name: 'Название', ref: 'name' },
    { op: 'setTitleField', collectionId: '$stands', fieldId: '$name' },
    { op: 'createRecord', collectionId: '$stands', values: { $name: 'Северный' }, ref: 'north' },
    { op: 'createCollection', sectionId: '$s', name: 'Пробы', ref: 'samples' },
    { op: 'addField', collectionId: '$samples', type: 'text', name: 'Оттенок', required: true, ref: 'tone' },
    { op: 'addField', collectionId: '$samples', type: 'link', targetCollectionId: '$stands', name: 'Стенд', required: true, ref: 'stand' },
    { op: 'addField', collectionId: '$samples', type: 'integer', name: 'Слои', ref: 'layers' },
  ], { pool, clientId: randomUUID(), source: 'Тест формы' })

  await openApp(page, app)
  await openSection(page, 'Мастерская')
  await page.getByRole('tab', { name: 'Пробы', exact: true }).click()
  await page.getByRole('button', { name: 'Добавить запись', exact: true }).click()
  const form = page.getByRole('dialog')
  const tone = form.getByLabel('Оттенок', { exact: true })
  const stand = form.getByRole('button', { name: 'Стенд', exact: true })
  const save = form.getByRole('button', { name: 'Сохранить' })
  let requests = 0
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/plan') requests++
  })
  await tone.fill('   ')
  await save.click()
  await expect(tone).toBeFocused()
  await expect(tone).toHaveAccessibleDescription('Заполните поле «Оттенок».')
  await tone.fill('Оливковый')
  await save.click()
  await expect(stand).toBeFocused()
  await expect(stand).toHaveAccessibleDescription('Заполните поле «Стенд».')
  expect(requests).toBe(0)
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme })
    await expect.poll(() => page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(colorScheme === 'dark')
    await page.screenshot({ path: test.info().outputPath(colorScheme + '.png'), animations: 'disabled' })
  }
  await stand.click()
  await page.getByRole('option', { name: 'Северный' }).click()
  await form.getByLabel('Слои', { exact: true }).fill('0')

  // Передаём неполный запрос настоящему серверу независимо от проверки в форме.
  app.allowApiFailure('/api/plan', 400)
  await page.route('**/api/plan', (route) => {
    const body = route.request().postDataJSON()
    body.commands[0].values[refs.stand!] = null
    return route.continue({ postData: JSON.stringify(body) })
  }, { times: 1 })
  await save.click()
  await expect(stand).toHaveAccessibleDescription(/Пробы.*Стенд/)
  await expect(stand).toBeFocused()
  await expect(stand).toContainText('Северный')
  const rows = async () => (await runQuery({ collectionId: refs.samples,
    select: ['tone', 'stand', 'layers'].map(key => ({ key, field: { fieldId: refs[key] } })),
  }, { pool })).rows
  expect(await rows()).toEqual([])
  await save.click()
  await expect(form).toBeHidden()
  expect(await rows()).toMatchObject([{ tone: 'Оливковый', stand: { id: refs.north }, layers: 0 }])

  await page.getByTestId('records').getByText('Оливковый', { exact: true }).click()
  await tone.clear()
  await save.click()
  await expect(tone).toBeFocused()
  await expect(tone).toHaveAccessibleDescription('Заполните поле «Оттенок».')
  expect(requests).toBe(2)
  expect(await rows()).toMatchObject([{ version: 1, tone: 'Оливковый' }])
})
