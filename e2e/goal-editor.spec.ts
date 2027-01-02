import { randomUUID } from 'node:crypto'
import { today } from '@internationalized/date'
import type { Locator, Page } from '@playwright/test'
import { applyPlan, listGoals } from '../server/engine'
import { expect, openApp, openSection, test, type App } from './server'

const section = 'Издание'
const formula = (editor: Locator) => editor.getByRole('textbox', { name: 'Формула', exact: true })
const button = (parent: Page | Locator, name: string) => parent.getByRole('button', { name, exact: true })
const dialog = (page: Page, name: string) => page.getByRole('dialog', { name, exact: true })

async function open(page: Page, app: App) {
  const { refs } = await applyPlan([
    { op: 'createSection', name: section, ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Тиражи', ref: 't' },
    { op: 'addField', collectionId: '$t', name: 'Том', type: 'text', ref: 'a' },
    { op: 'setTitleField', collectionId: '$t', fieldId: '$a' },
    { op: 'addField', collectionId: '$t', name: 'Дата', type: 'date', ref: 'd' },
    { op: 'setEvent', collectionId: '$t', event: { dateFieldId: '$d' } },
    { op: 'addField', collectionId: '$t', name: 'Готово', type: 'integer', unit: 'шт', ref: 'n' },
    { op: 'createRecord', collectionId: '$t', values: { $a: 'Первый', $d: today('Europe/Moscow').toString(), $n: 120 } },
    { op: 'createRecord', collectionId: '$t', values: { $a: 'Второй', $d: today('Europe/Moscow').toString(), $n: 40 } },
  ], { pool: app.pool, source: 'Пример', clientId: randomUUID() })
  await openApp(page, app)
  await openSection(page, section)
  await button(page, 'Добавить в раздел').click()
  await page.getByRole('menuitem', { name: 'Цель', exact: true }).click()
  return { editor: dialog(page, 'Новая цель'), sectionId: refs.s! }
}

async function edit(page: Page, view: Locator) {
  await button(view, 'Меню цели').click()
  await page.getByRole('menuitem', { name: 'Изменить', exact: true }).click()
  return dialog(page, 'Изменить цель')
}

test('Цель по формуле сохраняется один раз, открывается на Главной и допускает правку до нуля', async ({ app, page }) => {
  const { editor, sectionId } = await open(page, app)
  const name = 'Общий выпуск'
  await editor.getByLabel('Название', { exact: true }).fill(name)
  await formula(editor).click()
  await page.keyboard.insertText('Тиражи.Первый.Готово+Тиражи.Второй.Готово')
  await editor.getByLabel('Нужно').fill('400')
  await editor.getByLabel('К дате').fill(today('Europe/Moscow').add({ months: 3 }).toString())
  await expect(editor.getByTestId('goal-preview')).toContainText(/осталось 240\s*шт .*в месяц/)
  await expect(formula(editor)).toHaveText('Тиражи.Первый.Готово + Тиражи.Второй.Готово')
  const ids: string[] = []
  page.on('request', request => { if (request.url().endsWith('/api/plan')) ids.push(request.postDataJSON().clientId) })
  app.allowApiFailure('/api/plan', 'ERR_FAILED')
  await page.route('**/api/plan', async (route) => {
    await expect(await route.fetch()).toBeOK()
    await route.abort()
  }, { times: 1 })
  await button(editor, 'Добавить').click()
  await expect(editor).toContainText('Ответ о сохранении не получен')
  await button(editor, 'Повторить').click()
  await expect(editor).toBeHidden()
  expect(ids).toEqual([expect.any(String), ids[0]])
  const row = page.getByTestId('section-overview').getByTestId('goal-row')
  await expect(row).toContainText(/160\s*шт\s*из\s*400/)
  await page.reload()
  await openSection(page, 'Главная')
  const home = page.getByTestId('home-page').getByTestId('goal-row').filter({ hasText: name })
  await home.click()
  const view = dialog(page, name)
  await expect(view).toContainText('осталось 240')
  await expect(view.getByTestId('goal-history')).toHaveCount(0)
  const editing = await edit(page, view)
  await expect(formula(editing)).toHaveText('Тиражи.Первый.Готово + Тиражи.Второй.Готово')
  await button(editing, 'Снизить').click()
  await editing.getByLabel('Снизить до').fill('0')
  await editing.getByLabel('К дате').fill('')
  await expect(editing.getByTestId('goal-preview')).toContainText('Осталось 160')
  await button(editing, 'Сохранить').click()
  await expect(editing).toBeHidden()
  await expect(view).toContainText(/→\s*0\s*шт/)
  await button(view, 'Назад').click()
  await expect(home).toContainText('Осталось 160')
  expect(await listGoals({ pool: app.pool, sectionId })).toMatchObject([{ kind: 'current', start: '160', target: '0', version: 2 }])
})

test('У цели за период свой отбор и история. При смене источника окно предупреждает о пересчёте', async ({ app, page }) => {
  const { editor } = await open(page, app)
  const name = 'Выпуск за месяц'
  await button(editor, 'За период').click()
  await editor.getByLabel('Название', { exact: true }).fill(name)
  await formula(editor).click()
  await page.keyboard.insertText('СУММ(Тиражи.Готово; Готово > 50)')
  await editor.getByLabel('Число', { exact: true }).fill('200')
  await editor.getByRole('combobox', { name: 'Условие' }).selectOption('atLeast')
  await expect(editor.getByTestId('goal-preview')).toContainText(/Осталось 80\s*шт/)
  await button(editor, 'Добавить').click()
  const row = page.getByTestId('section-overview').getByTestId('goal-row')
  await row.click()
  const view = dialog(page, name)
  await expect(view.getByTestId('goal-history')).toBeVisible()
  await expect(view.getByTestId('goal-record')).toHaveCount(1)
  const editing = await edit(page, view)
  await expect(formula(editing)).toContainText('СУММ(')
  await expect(button(editing, 'Сохранить')).toBeDisabled()
  await formula(editing).click()
  await formula(editing).press('ControlOrMeta+a')
  await page.keyboard.insertText('СУММ(Тиражи.Готово)')
  await editing.getByLabel('Число', { exact: true }).click()
  await expect(editing).toContainText('Прошлые периоды пересчитаются')
  await expect(editing.getByTestId('goal-preview')).toContainText('Осталось 40')
  await button(editing, 'Сохранить').click()
  await expect(view.getByTestId('goal-record')).toHaveCount(2)
  await expect(view).toContainText('Осталось 40')
})
