import { randomUUID } from 'node:crypto'
import { applyPlan } from '../server/engine'
import { button, seedEntries, taskText, title } from './entries'
import { expect, openPanel, test } from './server'

test('Общий поиск открывает дело и запись таблицы, Назад возвращает на Главную', async ({ app, page, isMobile }) => {
  await applyPlan([
    { op: 'createSection', name: 'Мастерская', ref: 's' },
    { op: 'createCollection', name: 'Эскизы', sectionId: '$s', ref: 'c' },
    { op: 'addField', collectionId: '$c', name: 'Название', type: 'text', ref: 'name' },
    { op: 'setTitleField', collectionId: '$c', fieldId: '$name' },
    { op: 'addField', collectionId: '$c', name: 'Материал', type: 'text', ref: 'material' },
    { op: 'createRecord', collectionId: '$c', values: { $name: 'Натюрморт', $material: 'Берёзовая кора' } },
  ], { pool: app.pool, clientId: randomUUID(), source: 'Тест поиска' })
  await seedEntries(page, app, [
    ...Array.from({ length: 4 }, (_, i) => ({ op: 'create' as const, title: 'Проверить этюд ' + (i + 1), done: false })),
    { op: 'create', title: 'Этюд', done: true, startDate: '2031-02-12' },
  ])
  const home = page.getByTestId('home-page')
  const opener = button(page, 'Поиск')
  const search = page.getByRole('dialog', { name: 'Поиск', exact: true })
  const field = search.getByRole('searchbox')
  if (isMobile) {
    // Проверяем фокус до того, как Vue успеет отрисовать следующий кадр.
    expect(await opener.evaluate((element: HTMLButtonElement) => {
      element.click()
      return document.activeElement?.matches('input[type="search"]')
    })).toBe(true)
    await field.press('Escape')
    await expect(opener).toBeFocused()
    await opener.tap()
  }
  else {
    await expect(opener).toHaveCount(0)
    await page.keyboard.press('ControlOrMeta+k')
  }
  await expect(field).toBeFocused()
  await field.fill('этюд')
  const tasks = search.getByRole('group', { name: 'Дела' })
  const more = tasks.getByRole('option', { name: 'Показать ещё' })
  await expect(more).toBeVisible()
  for (let i = 0; i < 4; i++) await field.press('ArrowDown')
  await expect(more).toHaveAttribute('aria-selected', 'true')
  await field.press('Enter')
  await expect(tasks.getByRole('option').last()).toContainText('Этюд12 фев')
  await field.press('Enter')
  await expect(title(page)).toHaveValue('Этюд')
  await expect(opener).toHaveCount(0)
  await page.goBack()
  await expect(home).toBeVisible()

  await button(await openPanel(page), 'Найти, Ctrl+K').click()
  await expect(field).toBeFocused()
  await field.fill('эскизы')
  await expect(search.getByRole('group', { name: 'Перейти' }).getByRole('option')).toContainText('Мастерская')
  await field.fill('березов')
  const record = search.getByRole('group', { name: 'Записи' }).getByRole('option')
  await expect(record).toContainText('НатюрмортМатериал: Берёзовая кораЭскизы')
  await expect(record.locator('mark')).toHaveText('Берёзов')
  await field.press('Enter')
  const dialog = page.getByRole('dialog', { name: 'Изменить запись', exact: true })
  await expect(dialog.getByRole('textbox', { name: 'Название' })).toHaveValue('Натюрморт')
  await page.goBack()
  await expect(dialog).toBeHidden()
  await expect(home).toBeVisible()

  // Если таблица уже открыта, «Назад» закрывает окно и оставляет выбранную вкладку.
  await page.keyboard.press('ControlOrMeta+k')
  await field.fill('эскизы')
  await field.press('Enter')
  const tab = page.getByRole('tab', { name: 'Эскизы', exact: true })
  await expect(tab).toHaveAttribute('aria-selected', 'true')
  await button(await openPanel(page), 'Найти, Ctrl+K').click()
  await field.fill('натюрморт')
  await record.click()
  await expect(dialog.getByRole('textbox', { name: 'Название' })).toHaveValue('Натюрморт')
  await page.goBack()
  await expect(dialog).toBeHidden()
  await expect(tab).toHaveAttribute('aria-selected', 'true')
  await page.goBack()
  await expect(home).toBeVisible()
})

test('Поиск сохраняет локальные результаты и выбор с клавиатуры при ошибке и догрузке', async ({ app, page }) => {
  await seedEntries(page, app, [
    { op: 'create', area: 'notes', title: 'Печать на ткани' },
    { op: 'create', title: 'Отнести в мастерскую', body: 'Печать по эскизу', done: false },
  ])
  await button(await openPanel(page), 'Найти, Ctrl+K').click()
  const search = page.getByRole('dialog', { name: 'Поиск', exact: true })
  const field = search.getByRole('searchbox')
  const local = search.getByRole('option', { name: 'Печать на ткани' })
  app.allowApiFailure('/api/search', 503)
  await page.route('**/api/search', route => route.fulfill({ status: 503, json: {} }), { times: 1 })
  await field.fill('печать')
  const retry = search.getByRole('option', { name: /Повторить/ })
  await expect(retry).toBeVisible()
  await expect(local).toBeVisible()
  const response = Promise.withResolvers<undefined>()
  await page.route('**/api/search', async (route) => {
    await response.promise
    await route.continue()
  }, { times: 1 })
  await retry.click()
  await field.press('ArrowUp')
  const create = search.getByRole('option', { name: 'Создать заметку «печать»' })
  await expect(create).toHaveAttribute('aria-selected', 'true')
  response.resolve(undefined)
  const task = search.getByRole('option', { name: /Отнести в мастерскую/ })
  await expect(task).toBeVisible()
  await expect(local).toHaveCount(1)
  await expect(create).toHaveAttribute('aria-selected', 'true')
  await field.press('ArrowUp')
  await expect(task).toHaveAttribute('aria-selected', 'true')
  await field.press('Enter')
  await expect(title(page)).toHaveValue('Отнести в мастерскую')
})

test('Enter во время паузы ввода и запроса не создаёт заметку вместо дела', async ({ app, page }) => {
  const name = 'Забрать краски'
  await seedEntries(page, app, [{ op: 'create', title: name, body: 'В мастерской', done: false }])
  await page.keyboard.press('ControlOrMeta+k')
  const search = page.getByRole('dialog', { name: 'Поиск', exact: true })
  const field = search.getByRole('searchbox')
  await expect(field).toBeFocused()

  await page.clock.install()
  await page.clock.pauseAt(new Date(Date.now() + 2000))
  const response = Promise.withResolvers<undefined>()
  await page.route('**/api/search', async (route) => {
    await response.promise
    await route.continue()
  }, { times: 1 })

  await field.fill(name)
  await field.press('Enter')
  await expect(field).toBeEditable()
  const request = page.waitForRequest('**/api/search')
  await page.clock.runFor(200)
  await request
  await field.press('Enter')
  await expect(field).toBeEditable()
  response.resolve(undefined)
  await page.clock.resume()

  const task = search.getByRole('group', { name: 'Дела' }).getByRole('option', { name })
  await expect(task).toHaveAttribute('aria-selected', 'true')
  await field.press('Enter')
  await expect(taskText(page)).toHaveText('В мастерской')
})
