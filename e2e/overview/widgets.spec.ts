import { randomUUID } from 'node:crypto'
import { today } from '@internationalized/date'
import type { Pool } from 'pg'
import { applyPlan, changeWidgets, listWidgets } from '../../server/engine'
import { expect, openApp, openSection, test } from '../server'

const timeZone = 'Europe/Moscow'
const context = (pool: Pool) => ({ pool, clientId: randomUUID(), timeZone, source: 'Вымышленные данные для обзора' })

async function seedOverview(pool: Pool) {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Финансы', ref: 'finance' },
    { op: 'createCollection', sectionId: '$finance', name: 'Счета', ref: 'accounts' },
    { op: 'createCollection', sectionId: '$finance', name: 'Операции', ref: 'events' },
    { op: 'createCollection', sectionId: '$finance', name: 'Категории', ref: 'categories' },
    { op: 'addField', collectionId: '$accounts', name: 'Название', type: 'text', ref: 'name' },
    { op: 'setTitleField', collectionId: '$accounts', fieldId: '$name' },
    { op: 'addField', collectionId: '$categories', name: 'Название', type: 'text', ref: 'categoryName' },
    { op: 'setTitleField', collectionId: '$categories', fieldId: '$categoryName' },
    { op: 'addField', collectionId: '$categories', name: 'Не доход и не расход', type: 'boolean', ref: 'skip' },
    { op: 'addField', collectionId: '$events', name: 'Описание', type: 'text', ref: 'description' },
    { op: 'setTitleField', collectionId: '$events', fieldId: '$description' },
    { op: 'addField', collectionId: '$events', name: 'Дата', type: 'date', ref: 'date' },
    { op: 'addField', collectionId: '$events', name: 'Сумма', type: 'money', ref: 'value' },
    { op: 'addField', collectionId: '$events', name: 'Категория', type: 'link', targetCollectionId: '$categories', ref: 'category' },
    { op: 'addField', collectionId: '$events', name: 'Счёт', type: 'link', targetCollectionId: '$accounts', ref: 'account' },
    { op: 'createRecord', collectionId: '$accounts', ref: 'card', values: { $name: 'Основная карта' } },
    ...[
      ['opening', 'Начальный остаток'], ['loan', 'Кредиты'], ['lunch', 'Кафе'],
      ['transfer', 'Перевод между счетами'], ['exchange', 'Обмен валют'],
    ].map(([ref, name]) => ({ op: 'createRecord', collectionId: '$categories', ref, values: {
      $categoryName: name, $skip: ref === 'transfer' || ref === 'exchange' ? true : null,
    } })),
    { op: 'addComputedField', collectionId: '$accounts', name: 'Остаток', ref: 'balance', computed: {
      aggregate: 'sum', sourceCollectionId: '$events', fieldId: '$value', linkFieldId: '$account',
      sinceLast: { dateFieldId: '$date', partitionFieldId: '$account', markerFieldId: '$category', markerValue: '$opening' },
    } },
    ...[
      ['opening', '72500'], ['transfer', '-7000'], ['exchange', '-3500'],
      ['lunch', '-450', 'Завтрак у парка'], ['loan', '-12000'],
    ].map(([category, amount, description]) => ({
      op: 'createRecord', collectionId: '$events', values: {
        $account: '$card', $category: '$' + category, $description: description ?? null,
        $date: today(timeZone).toString(), $value: { amount, currency: 'RUB' },
      },
    })),
    { op: 'createRecord', collectionId: '$events', values: {
      $description: 'Предстоящая операция', $date: today(timeZone).add({ days: 2 }).toString(),
      $value: { amount: '45.80', currency: 'RUB' },
    } },
  ], context(pool))
  const [card] = await listWidgets({ pool, sectionId: refs.finance! })
  await changeWidgets([{
    op: 'edit', widgetId: card!.id, sectionId: refs.finance, expectedVersion: 0,
    style: { background: 'ink', pattern: 'waves', size: 'full' },
  }], context(pool))
  // Подключаем уже заполненный признак после сохранения обзора.
  await applyPlan([{ op: 'setExclusionField', collectionId: refs.categories, fieldId: refs.skip }], context(pool))
}

test('Список подписывает записи без описания, расходы открывают отобранные операции', async ({ app, page, isMobile }) => {
  await seedOverview(app.pool)
  await openApp(page, app)
  await openSection(page, 'Финансы')
  const widgets = page.getByTestId('widget-grid').getByTestId('widget')
  const expenses = widgets.filter({ hasText: 'Уменьшения за месяц · Категория' })
  const recent = widgets.filter({ hasText: 'Последние записи · Операции' })
  for (const name of ['Кредиты', 'Кафе']) await expect(expenses).toContainText(name)
  for (const name of ['Перевод между счетами', 'Обмен валют']) {
    await expect(expenses).not.toContainText(name)
    await expect(recent).toContainText(name)
  }
  await expect(expenses).not.toContainText('Начальный остаток')
  await expect(recent).not.toContainText('Начальный остаток')
  await expect(recent).not.toContainText('Предстоящая операция')
  await expect(recent.getByRole('listitem')).toHaveCount(4)
  await expect(recent).toContainText('Завтрак у парка')
  await expect(recent).toContainText('Кредиты')
  await expect(recent).not.toContainText('—')
  // Заголовок открывает всю выборку. В центре карточки теперь лежит строка отдельной группы.
  const heading = expenses.getByTestId('widget-open')
  const position = { x: 24, y: 24 }
  if (isMobile) await heading.tap({ position })
  else await heading.click({ position })
  await expect(page.getByRole('tab', { name: 'Операции', exact: true })).toHaveAttribute('aria-selected', 'true')
  const records = page.getByTestId('records')
  const rows = isMobile ? records.getByTestId('record') : records.getByRole('row').filter({ has: page.getByTestId('record-actions') })
  await expect(rows).toHaveCount(2)
  await expect(rows.getByText('Завтрак у парка', { exact: true })).toBeVisible()
  await expect(rows.getByText('Кредиты', { exact: true })).toBeVisible()

  await page.getByRole('tab', { name: 'Обзор', exact: true }).click()
  const group = expenses.getByRole('listitem').filter({ hasText: 'Кредиты' }).getByRole('button')
  if (isMobile) await group.tap()
  else await group.click()
  await expect(rows).toHaveCount(1)
  await expect(rows.getByText('Кредиты', { exact: true })).toBeVisible()
  await expect(records.getByTestId('table-filter-totals')).toContainText('−12 000 ₽')
})
