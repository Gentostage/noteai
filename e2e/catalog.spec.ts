import { randomUUID } from 'node:crypto'
import { applyPlan } from '../server/engine'
import { expect, openApp, openPanel, openSection, test } from './server'

test('обзор и вкладка единственной таблицы, раздел и таблицу можно переименовать и убрать из меню', async ({ app, page }) => {
  const { pool } = app
  await applyPlan([
    { op: 'createSection', name: 'Путешествия', ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Маршруты', ref: 'c' },
    { op: 'addField', collectionId: '$c', name: 'Дата', type: 'date' },
  ], { pool, clientId: randomUUID(), source: 'Тест меню' })
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const menu = async (label: string, opener = 'Меню раздела') => {
    await button(opener).click()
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
  const rename = async (action: string, value: string, opener?: string) => {
    await menu(action, opener)
    const input = form.getByLabel('Название', { exact: true })
    await input.fill(value)
    await input.press('Enter')
    await expect(form).toBeHidden()
  }
  await rename('Переименовать раздел', 'Поездки')
  await expect(page.getByRole('heading', { name: 'Поездки', exact: true })).toBeVisible()
  await rename('Переименовать таблицу', 'Города', 'Действия с таблицей')
  await expect(page.getByRole('tab', { name: 'Города', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(records).toContainText('Города')
  const archiveTable = () => menu('Убрать таблицу в архив', 'Действия с таблицей')
  await archiveTable()
  const removeTable = page.getByRole('dialog', { name: 'Убрать таблицу «Города» в архив?', exact: true })
  await expect(removeTable).toHaveAccessibleDescription('Данные таблицы сохранятся.')
  await expect(removeTable.getByText('Данные таблицы сохранятся.', { exact: true })).toBeVisible()
  await expect(removeTable.getByText('Города')).toHaveCount(1)
  await removeTable.getByRole('button', { name: 'Отмена', exact: true }).click()
  await expect(form).toBeHidden()
  await expect(tabs).toHaveText(['Обзор', 'Города'])
  await archiveTable()
  await removeTable.getByRole('button', { name: 'Убрать в архив', exact: true }).click()
  await expect(form).toBeHidden()
  await expect(records).toHaveCount(0)
  await expect(tabs).toHaveText(['Обзор'])
  await expect(tabs.first()).toBeFocused()
  await button('Вернуть').click()
  await expect(tabs).toHaveText(['Обзор', 'Города'])
  await menu('Убрать раздел')
  const removeSection = page.getByRole('dialog', { name: 'Убрать раздел «Поездки»?', exact: true })
  await expect(removeSection).toHaveAccessibleDescription('Вернуть его будет нельзя.')
  await expect(removeSection.getByText('Вернуть его будет нельзя.', { exact: true })).toBeVisible()
  await expect(removeSection.getByText('Поездки')).toHaveCount(1)
  await removeSection.getByRole('button', { name: 'Убрать', exact: true }).click()
  await expect(form).toBeHidden()
  await expect(page.getByTestId('home-page')).toBeVisible()
  await button('Создай раздел „Проекты“').click()
  const draft = page.getByRole('textbox', { name: 'Сообщение', exact: true })
  await expect(draft).toHaveValue('Создай раздел „Проекты“')
  await expect(draft).toBeFocused()
})

test('раздел можно убрать через меню в боковой панели', async ({ app, page, isMobile }) => {
  const name = 'МаршрутыПоЗаповедникам'.repeat(5)
  await applyPlan([{ op: 'createSection', name }], { pool: app.pool, clientId: randomUUID(), source: 'Тест меню панели' })
  await openApp(page, app)
  const panel = await openPanel(page)
  const section = panel.getByRole('button', { name, exact: true })
  const menu = panel.getByRole('button', { name: `Меню раздела ${name}`, exact: true })
  if (isMobile) await menu.tap()
  else {
    await section.hover()
    await menu.click()
  }
  await page.getByRole('menuitem', { name: 'Убрать', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: `Убрать раздел «${name}»?`, exact: true })
  await expect(dialog).toHaveAccessibleDescription('Вернуть его будет нельзя.')
  await expect(dialog.getByText('Вернуть его будет нельзя.', { exact: true })).toBeVisible()
  await expect(dialog.getByText(name)).toHaveCount(1)
  await expect(dialog.getByRole('button', { name: 'Отмена', exact: true })).toBeVisible()
  await dialog.getByRole('button', { name: 'Убрать', exact: true }).click()
  await expect(dialog).toBeHidden()
  await expect(panel.getByRole('button', { name: 'Главная', exact: true })).toBeVisible()
  await expect(section).toHaveCount(0)
})
