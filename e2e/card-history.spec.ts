import { randomUUID } from 'node:crypto'
import { today } from '@internationalized/date'
import type { Locator } from '@playwright/test'
import { applyPlan, changeWidgets } from '../server/engine'
import { expect, openApp, openSection, test } from './server'

test('цветная карточка показывает историю датированного итога и открывает записи', async ({ app, page }) => {
  const sectionName = 'Мастерская'
  const historyTitle = 'Изготовлено деталей'
  const plainTitle = 'Запас заготовок'
  const timeZone = 'Europe/Moscow'
  const day = today(timeZone)
  const context = () => ({ pool: app.pool, timeZone, source: 'Тест истории карточки', clientId: randomUUID() })
  const { refs } = await applyPlan([
    { op: 'createSection', name: sectionName, ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Партии', ref: 'batches' },
    { op: 'addField', collectionId: '$batches', name: 'Выпуск', type: 'integer', ref: 'output' },
    { op: 'addField', collectionId: '$batches', name: 'Дата', type: 'date', ref: 'day' },
    { op: 'setEvent', collectionId: '$batches', event: { dateFieldId: '$day', valueFieldId: '$output' } },
    ...[36, 21, 6].map((days, index) => ({
      op: 'createRecord', collectionId: '$batches', values: { $day: day.subtract({ days }).toString(), $output: 5 + index },
    })),
    { op: 'createCollection', sectionId: '$section', name: 'Заготовки', ref: 'supplies' },
    { op: 'addField', collectionId: '$supplies', name: 'Количество', type: 'integer', ref: 'quantity' },
    { op: 'createRecord', collectionId: '$supplies', values: { $quantity: 7 } },
  ], context())
  await changeWidgets([
    { title: historyTitle, collectionId: refs.batches!, fieldId: refs.output! },
    { title: plainTitle, collectionId: refs.supplies!, fieldId: refs.quantity! },
  ].map(({ title, collectionId, fieldId }) => ({
    op: 'create', sectionId: refs.section, title, template: 'card', style: { background: 'forest' },
    bindings: {
      value: { kind: 'query', key: 'total', query: { collectionId, aggregates: [{ op: 'sum', key: 'total', field: { fieldId } }] } },
    },
  })), context())

  const history = { name: 'История показателя', exact: true }
  const card = (view: Locator, name: string) => view.getByRole('article', { name, exact: true })
  async function expectCards(view: Locator) {
    const historyCard = card(view, historyTitle)
    const plainCard = card(view, plainTitle)
    await expect(historyCard.getByText('18', { exact: true })).toBeVisible()
    await expect(historyCard.getByRole('img', history)).toBeVisible()
    await expect(historyCard.getByRole('img', history)).toHaveAccessibleDescription(/— 18$/)
    await expect(plainCard.getByText('7', { exact: true })).toBeVisible()
    await expect(plainCard.getByRole('img', history)).toHaveCount(0)
  }

  await openApp(page, app)
  await expectCards(page.getByTestId('home-page'))
  await openSection(page, sectionName)
  const overview = page.getByTestId('section-overview')
  await expectCards(overview)
  await card(overview, historyTitle).getByRole('button', { name: /Открыть записи/ }).click()
  await expect(page.getByRole('tab', { name: 'Партии', exact: true })).toHaveAttribute('aria-selected', 'true')
})
