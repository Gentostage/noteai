import { randomUUID } from 'node:crypto'
import { today } from '@internationalized/date'
import type { Pool } from 'pg'
import { applyPlan, changeWidgets, listWidgets } from '../../server/engine'
import { widgetPatterns, widgetSizes } from '../../shared/widgets'
import { expect, test } from '../server'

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

async function seedPatterns(pool: Pool) {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Узоры', ref: 'patterns' },
    { op: 'createCollection', sectionId: '$patterns', name: 'Результаты', ref: 'results' },
    { op: 'addField', collectionId: '$results', type: 'integer', name: 'Дистанция', unit: 'км', ref: 'distance' },
    { op: 'createRecord', collectionId: '$results', ref: 'day', values: { $distance: 42 } },
  ], context(pool))
  const names = { none: 'Без узора', waves: 'Полосы', dots: 'Точки', rings: 'Кольца' }
  const sizes = { small: 'малый', medium: 'средний', wide: 'широкий', full: 'на всю ширину' }
  for (const size of widgetSizes) {
    await changeWidgets(widgetPatterns.map(pattern => ({
      op: 'create', sectionId: refs.patterns, template: 'card', title: names[pattern] + ' · ' + sizes[size],
      style: { background: 'ink', pattern, size },
      bindings: { value: { kind: 'record', collectionId: refs.results, recordId: refs.day, fieldId: refs.distance } },
    })), context(pool))
  }
}

test('обзор с пустыми описаниями и служебными категориями, все узоры во всех размерах', async ({ app, page, isMobile }, testInfo) => {
  await seedOverview(app.pool)
  await seedPatterns(app.pool)
  await page.goto(app.origin)
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const select = (name: string) => button(name).click()
  const widgets = page.getByTestId('widget-grid').getByTestId('widget')
  const capture = async (name: string) => {
    for (const theme of ['light', 'dark']) {
      if (await page.locator('html').evaluate(html => html.classList.contains('dark')) !== (theme === 'dark')) {
        await select('Настройки')
        await page.getByRole('menuitem', { name: theme === 'dark' ? 'Тёмная тема' : 'Светлая тема' }).click()
        await expect(page.getByRole('menu')).toHaveCount(0)
      }
      await page.mouse.move(0, 0)
      await page.evaluate(async () => {
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
        await document.fonts.ready
      })
      const directory = `.data/screenshots/widgets/review/after/${testInfo.project.name}/${theme}`
      await page.screenshot({ path: directory + '/' + name + '.png', animations: 'disabled', caret: 'hide' })
    }
  }
  await page.getByLabel('Пароль', { exact: true }).fill(app.password)
  await select('Войти')
  await select('Финансы')
  await expect(widgets).toHaveCount(3)
  await expect(widgets.first()).toContainText('49 550 ₽')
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
  await capture('overview')
  await expenses.getByTestId('widget-open').click()
  const records = page.getByTestId('records')
  const rows = isMobile ? records.getByTestId('record') : records.getByRole('row').filter({ has: page.getByTestId('record-actions') })
  await expect(rows).toHaveCount(2)
  await select('Узоры')
  await expect(widgets).toHaveCount(widgetPatterns.length * widgetSizes.length)
  const width = page.viewportSize()!.width
  await page.setViewportSize({ width, height: isMobile ? 3260 : 2660 })
  for (const size of widgetSizes) {
    for (const pattern of widgetPatterns) {
      const match = page.locator(`[data-widget-size="${size}"][data-pattern="${pattern}"]`)
      await expect(match).toHaveCount(1)
      const visual = await match.evaluate(element => {
        const style = getComputedStyle(element, '::before')
        return { left: style.left, right: style.right, painted: style.backgroundImage !== 'none',
          visible: element.getBoundingClientRect().bottom <= window.innerHeight }
      })
      expect(visual, `${pattern}/${size}`).toEqual({ left: '0px', right: '0px', painted: pattern !== 'none', visible: true })
    }
  }
  await capture('patterns')
})
