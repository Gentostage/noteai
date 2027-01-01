import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { applyPlan } from '../server/engine'
import { expect, openApp, openSection, test } from './server'

async function seedOrders(pool: Pool) {
  await applyPlan([
    { op: 'createSection', name: 'Смета', ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Заказы', ref: 'orders' },
    { op: 'addField', collectionId: '$orders', name: 'Назначение', type: 'text', ref: 'title' },
    { op: 'addField', collectionId: '$orders', name: 'Категория', type: 'choice', ref: 'category' },
    { op: 'addField', collectionId: '$orders', name: 'Оплачено', type: 'boolean', ref: 'paid' },
    { op: 'setTitleField', collectionId: '$orders', fieldId: '$title' },
    { op: 'addOption', fieldId: '$category', name: 'Материалы', ref: 'materials' },
    { op: 'addOption', fieldId: '$category', name: 'Инструменты', ref: 'tools' },
    { op: 'createRecord', collectionId: '$orders', values: { $title: 'Грунт для стен', $category: '$materials', $paid: true } },
    { op: 'createRecord', collectionId: '$orders', values: { $title: 'Масло для дерева', $category: '$materials', $paid: false } },
    { op: 'createRecord', collectionId: '$orders', values: { $title: 'Чек без категории', $paid: true } },
    { op: 'createRecord', collectionId: '$orders', values: { $title: 'Молоток для мастерской', $category: '$tools', $paid: true } },
  ], { pool, clientId: randomUUID(), source: 'Тест отборов' })
}

test('условия срабатывают вместе, сохранённый отбор хранит группу и доступен после перезагрузки', async ({ app, page }) => {
  await seedOrders(app.pool)
  await openApp(page, app)
  const openOrders = async () => {
    await openSection(page, 'Смета')
    await page.getByRole('tab', { name: 'Заказы', exact: true }).click()
  }
  await openOrders()
  const records = page.getByTestId('records')
  const actions = page.getByRole('button', { name: 'Действия с таблицей', exact: true })
  const toggle = page.getByRole('button', { name: 'Поиск и отбор', exact: true })
  const controls = records.getByRole('group', { name: 'Сохранённые отборы' })
  const totals = records.getByTestId('table-filter-totals')
  const dialog = page.getByRole('dialog')
  const search = records.getByRole('searchbox', { name: 'Поиск по тексту и связям' })
  const choiceSearch = dialog.getByRole('searchbox', { name: 'Найти вариант' })
  const chip = (name: RegExp) => records.getByRole('group', { name: 'Условия отбора' }).getByRole('button', { name })
  const addCondition = async (label: string) => {
    await records.getByRole('button', { name: 'Условие', exact: true }).click()
    await dialog.getByRole('button', { name: label, exact: true }).click()
  }
  const saveButton = records.getByRole('button', { name: 'Сохранить', exact: true })
  const reset = records.getByRole('button', { name: 'Сбросить', exact: true })
  const saved = (name: string) => controls.getByRole('button', { name, exact: true })

  await expect(controls).toHaveCount(0)
  await toggle.click()
  await addCondition('Категория')
  await choiceSearch.fill('матери')
  await expect(dialog.getByRole('button', { name: 'Инструменты', exact: true })).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Материалы', exact: true }).click()
  await dialog.getByRole('button', { name: 'Пусто', exact: true }).click()
  await page.keyboard.press('Escape')
  await expect(chip(/^Категория: Материалы, Пусто$/)).toBeVisible()
  await expect(totals).toHaveText('3 записи')

  await addCondition('Оплачено')
  await dialog.getByRole('button', { name: 'Да', exact: true }).click()
  await page.keyboard.press('Escape')
  await expect(totals).toHaveText('2 записи')
  await expect(records.getByText('Масло для дерева', { exact: true })).toHaveCount(0)
  await expect(records.getByText('Молоток для мастерской', { exact: true })).toHaveCount(0)

  await actions.click()
  await page.getByRole('menuitem', { name: 'Группы', exact: true }).click()
  await page.getByRole('menuitemcheckbox', { name: 'Категория', exact: true }).click()
  await search.fill('грунт')
  await expect(totals).toHaveText('1 запись')
  await saveButton.click()
  await dialog.getByRole('textbox', { name: 'Название отбора' }).fill('Оплаченные материалы')
  await dialog.getByRole('button', { name: 'Сохранить', exact: true }).click()
  await expect(saved('Оплаченные материалы')).toHaveAttribute('aria-pressed', 'true')
  await expect(saveButton).toHaveCount(0)
  await expect(search).toHaveValue('грунт')
  await expect(reset).toHaveCount(0)
  await saved('Все').click()
  await expect(saved('Все')).toHaveAttribute('aria-pressed', 'true')
  await expect(search).toHaveValue('')
  await expect(chip(/^Категория:/)).toHaveCount(0)
  await expect(totals).toHaveCount(0)
  await expect(records.getByTestId('table-group')).toHaveCount(0)
  await expect(records.getByText('Молоток для мастерской', { exact: true })).toBeVisible()

  await page.reload()
  await openOrders()
  await saved('Оплаченные материалы').click()
  await expect(saved('Оплаченные материалы')).toHaveAttribute('aria-pressed', 'true')
  await expect(totals).toHaveText('2 записи')
  await expect(records.getByText('Чек без категории', { exact: true })).toBeVisible()
  await test.step('Архив столбца скрывает сохранённый отбор и не расширяет текущую выборку', async () => {
    await actions.click()
    await page.getByRole('menuitem', { name: 'Столбцы', exact: true }).click()
    await dialog.getByRole('button', { name: 'Категория', exact: true }).click()
    const archive = dialog.getByRole('button', { name: 'Убрать в архив', exact: true })
    await archive.click()
    await expect(dialog.getByText('Убрать «Категория» в архив? Данные сохранятся.', { exact: true })).toBeVisible()
    await archive.click()
    await expect(dialog).toHaveAccessibleName('Столбцы')
    await expect(dialog.getByRole('button', { name: 'Категория', exact: true })).toHaveCount(0)
    await dialog.getByRole('button', { name: 'Закрыть', exact: true }).click()
    await expect(controls).toHaveCount(0)
    await expect(records.getByRole('alert')).toContainText('Столбец отбора или группы недоступен')
    await expect(records.getByText('Молоток для мастерской', { exact: true })).toHaveCount(0)
    await page.getByRole('button', { name: 'Вернуть', exact: true }).click()
    await expect(saved('Оплаченные материалы')).toHaveAttribute('aria-pressed', 'true')
    await expect(totals).toHaveText('2 записи')
    await expect(records.getByTestId('table-group')).toHaveCount(2)
  })

  const selectedMenu = async () => {
    await actions.click()
    await page.getByRole('menuitem', { name: 'Группы', exact: true }).click()
  }
  await selectedMenu()
  await expect(page.getByRole('menuitemcheckbox', { name: 'Категория', exact: true })).toHaveAttribute('aria-checked', 'true')
  await page.getByRole('menuitemcheckbox', { name: 'Без групп', exact: true }).click()
  await expect(saved('Оплаченные материалы')).toHaveAttribute('aria-pressed', 'false')
  await saveButton.click()
  await dialog.getByRole('button', { name: 'Обновить «Оплаченные материалы»', exact: true }).click()
  await expect(saved('Оплаченные материалы')).toHaveAttribute('aria-pressed', 'true')
  await expect(saveButton).toHaveCount(0)
  await selectedMenu()
  await expect(page.getByRole('menuitemcheckbox', { name: 'Без групп', exact: true })).toHaveAttribute('aria-checked', 'true')
  await page.getByRole('menuitemcheckbox', { name: 'Без групп', exact: true }).click()

  await saved('Оплаченные материалы').click()
  await dialog.getByRole('button', { name: 'Переименовать', exact: true }).click()
  await dialog.getByRole('textbox', { name: 'Название отбора' }).fill('Проверено')
  await dialog.getByRole('button', { name: 'Сохранить', exact: true }).click()
  await expect(saved('Проверено')).toHaveAttribute('aria-pressed', 'true')
  await expect(saved('Оплаченные материалы')).toHaveCount(0)
  await saved('Проверено').click()
  await dialog.getByRole('button', { name: 'Удалить отбор', exact: true }).click()
  await expect(controls).toHaveCount(0)
  await expect(totals).toHaveText('2 записи')
  await reset.click()
  await expect(totals).toHaveCount(0)
  await expect(records.getByText('Молоток для мастерской', { exact: true })).toBeVisible()
})
