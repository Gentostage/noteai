import { randomUUID } from 'node:crypto'
import { applyPlan } from '../server/engine'
import { expect, openApp, openSection, test } from './server'

test('Полные итоги групп, вторая страница и сворачивание всех строк', async ({ app, page, isMobile }) => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Печать', ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Тиражи', ref: 't' },
    { op: 'addField', collectionId: '$t', name: 'Название', type: 'text', ref: 'title' },
    { op: 'addField', collectionId: '$t', name: 'Бумага', type: 'choice', ref: 'paper' },
    { op: 'addOption', fieldId: '$paper', name: 'Матовая', ref: 'matte', color: 'orange' },
    { op: 'addField', collectionId: '$t', name: 'Листов', type: 'integer', aggregates: ['sum'], ref: 'count' },
    ...Array.from({ length: 32 }, (_, i) => ({
      op: 'createRecord', collectionId: '$t', values: { $title: 'Афиша ' + (i + 1), $paper: '$matte', $count: 2 },
    })),
    { op: 'createRecord', collectionId: '$t', values: { $title: 'Обложка', $count: 100 } },
  ], { pool: app.pool, clientId: randomUUID(), source: 'Тест групп' })
  await openApp(page, app)
  await openSection(page, 'Печать')
  await page.getByRole('tab', { name: 'Тиражи', exact: true }).click()
  const records = page.getByTestId('records')
  const rows = records.getByTestId(isMobile ? 'record' : 'record-actions')
  const groups = records.getByTestId('table-group')
  const more = records.getByRole('button', { name: 'Загрузить ещё' })
  await page.getByRole('button', { name: 'Действия с таблицей' }).click()
  await page.getByRole('menuitem', { name: 'Группы', exact: true }).click()
  await page.getByRole('menuitemcheckbox', { name: 'Бумага', exact: true }).click()
  await expect(groups).toHaveCount(2)
  await expect(groups.first()).toHaveAccessibleName('Матовая 32 64')
  await expect(groups.last()).toHaveAccessibleName('Пусто 1 100')
  await expect(rows).toHaveCount(30)
  await expect(records.getByTestId('table-filter-totals')).toContainText('Листов 164')
  await more.click()
  await expect(rows).toHaveCount(33)
  await expect(rows.last()).toContainText('Обложка')
  expect(new Set(await rows.allTextContents()).size).toBe(33)

  const response = page.waitForResponse(response => new URL(response.url()).pathname === '/api/query'
    && response.request().postDataJSON().tableFilter?.collapsed?.[0] === refs.matte)
  await groups.first().click()
  expect((await (await response).json()).rows).toHaveLength(1)
  await expect(groups.first()).toHaveAttribute('aria-expanded', 'false')
  await expect(rows).toHaveCount(1)
  await expect(rows).toContainText('Обложка')
  await expect(more).toBeHidden()
  await groups.last().click()
  await expect(rows).toHaveCount(0)
  await expect(groups).toHaveCount(2)
  await expect(records.getByTestId('table-filter-totals')).toContainText('33 записи')
  await groups.first().click()
  await expect(rows).toHaveCount(30)
  await more.click()
  await expect(rows).toHaveCount(32)
  await expect(records.getByText('Обложка', { exact: true })).toHaveCount(0)

  await records.getByRole('button', { name: 'Сохранить', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('textbox', { name: 'Название отбора' }).fill('По бумаге')
  await dialog.getByRole('button', { name: 'Сохранить', exact: true }).click()
  const saved = records.getByRole('button', { name: 'По бумаге', exact: true })
  const conditions = records.getByRole('group', { name: 'Условия отбора' })
  await expect(saved).toHaveAttribute('aria-pressed', 'true')
  await expect(conditions).toHaveCount(0)
  await records.getByRole('button', { name: 'Все', exact: true }).click()
  await expect(groups).toHaveCount(0)
  await saved.click()
  await expect(groups).toHaveCount(2)
  await expect(conditions).toHaveCount(0)
  await page.getByRole('button', { name: 'Поиск и отбор', exact: true }).click()
  await expect(conditions.getByRole('button', { name: 'Условие', exact: true })).toBeVisible()
})
