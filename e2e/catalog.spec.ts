import { randomUUID } from 'node:crypto'
import { applyPlan } from '../server/engine'
import { expect, openApp, openSection, test } from './server'

test('обзор и вкладка единственной таблицы, переименование и перенос в архив из меню', async ({ app, page }) => {
  const { pool } = app
  await applyPlan([
    { op: 'createSection', name: 'Путешествия', ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Маршруты', ref: 'c' },
    { op: 'addField', collectionId: '$c', name: 'Дата', type: 'date' },
  ], { pool, clientId: randomUUID(), source: 'Тест меню' })
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const menu = async (label: string) => {
    await button('Меню раздела').click()
    await page.getByRole('menuitem', { name: label, exact: true }).click()
  }
  await openApp(page, app)
  await openSection(page, 'Путешествия')
  const records = page.getByTestId('records')
  const tabs = page.getByRole('tablist').getByRole('tab')
  await expect(tabs).toHaveText(['Обзор', 'Маршруты'])
  await expect(tabs.first()).toHaveAttribute('aria-selected', 'true')
  await expect(records).toBeHidden()
  await page.getByRole('tab', { name: 'Маршруты', exact: true }).click()
  await expect(records).toContainText('Маршруты')
  const form = page.getByRole('dialog')
  const rename = async (action: string, value: string) => {
    await menu(action)
    const input = form.getByLabel('Название', { exact: true })
    await input.fill(value)
    await input.press('Enter')
    await expect(form).toBeHidden()
  }
  await rename('Переименовать раздел', 'Поездки')
  await expect(page.getByRole('heading', { name: 'Поездки', exact: true })).toBeVisible()
  await rename('Переименовать таблицу', 'Города')
  await expect(page.getByRole('tab', { name: 'Города', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(records).toContainText('Города')
  await menu('Таблицу в архив')
  await form.getByRole('button', { name: 'В архив', exact: true }).click()
  await expect(form).toBeHidden()
  await expect(records).toHaveCount(0)
  await expect(tabs).toHaveText(['Обзор'])
  await menu('Раздел в архив')
  await form.getByRole('button', { name: 'В архив', exact: true }).click()
  await expect(form).toBeHidden()
  await expect(page.getByTestId('home-page')).toBeVisible()
  await button('Создай раздел „Проекты“').click()
  const draft = page.getByRole('textbox', { name: 'Сообщение', exact: true })
  await expect(draft).toHaveValue('Создай раздел „Проекты“')
  await expect(draft).toBeFocused()
})
