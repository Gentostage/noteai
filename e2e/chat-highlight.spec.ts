import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import { applyPlan, changeWidgets } from '../server/engine'
import { highlightEdit, highlightQuick } from './chat-highlight-scenario'
import { headers } from './entries'
import { journalRecord, journalSaved } from './journal-scenario'
import { closeChat, expect, openApp, openChat, openSection, test } from './server'

const rowHighlight = '[data-chat-highlight="row"]'
const numberHighlight = '[data-chat-highlight="number"]'
const highlighted = '[data-chat-highlight]'
const mobile = (page: Page) => (page.viewportSize()?.width ?? 0) <= 820
const chat = (page: Page) => page.getByTestId('chat-pane')
const widget = (page: Page, title: string) => page.getByTestId('widget').filter({ has: page.getByRole('heading', { name: title, exact: true }) })
const row = (page: Page, name: string) => page.getByTestId('records')
  .locator(mobile(page) ? '[data-testid="record"]' : 'tbody tr').filter({ hasText: name })

async function send(page: Page, text: string) {
  await openChat(page)
  await chat(page).getByRole('textbox', { name: 'Сообщение', exact: true }).fill(text)
  await chat(page).getByRole('button', { name: 'Отправить', exact: true }).click()
}

async function reply(page: Page, text: string) {
  const message = chat(page).getByTestId('assistant-message').filter({ hasText: text })
  await expect(message.getByTestId('turn-outcome')).toBeVisible()
}

async function openExpenses(page: Page) {
  await openSection(page, 'Бюджет')
  await page.getByRole('tab', { name: 'Расходы', exact: true }).click()
  await expect(row(page, 'Материалы').first()).toBeVisible()
}

test('Подсветка строки и суммы после локального хода, включая SSE раньше ответа POST', async ({ app, page }) => {
  const context = { pool: app.pool, clientId: randomUUID(), source: 'Пример бюджета' }
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Бюджет', ref: 'budget' },
    { op: 'createCollection', sectionId: '$budget', name: 'Расходы', ref: 'expenses' },
    { op: 'addField', collectionId: '$expenses', name: 'Название', type: 'text', ref: 'title' },
    { op: 'setTitleField', collectionId: '$expenses', fieldId: '$title' },
    { op: 'addField', collectionId: '$expenses', name: 'Сумма', type: 'money', ref: 'amount' },
    { op: 'createRecord', collectionId: '$expenses', values: { $title: 'Материалы', $amount: { amount: '100', currency: 'RUB' } }, ref: 'materials' },
  ], context)
  const collectionId = refs.expenses!
  const sectionId = refs.budget!
  const amount = { fieldId: refs.amount! }
  await changeWidgets([
    { op: 'create', sectionId, title: 'Всего расходов', template: 'number', bindings: {
      value: { kind: 'query', key: 'total', query: { collectionId, aggregates: [{ key: 'total', op: 'sum', field: amount }] } },
    } },
    { op: 'create', sectionId, title: 'Количество записей', template: 'number', bindings: {
      value: { kind: 'query', key: 'count', query: { collectionId, aggregates: [{ key: 'count', op: 'count' }] } },
    } },
    { op: 'create', sectionId, title: 'Последние расходы', template: 'list', bindings: {
      data: { kind: 'query', query: { collectionId,
        select: [{ key: 'title', field: { fieldId: refs.title! } }, { key: 'amount', field: amount }],
        orderBy: [{ key: 'createdAt', direction: 'desc' }],
      } },
    } },
  ], { ...context, clientId: randomUUID() })

  await page.clock.install()
  const other = await app.otherPage()
  await Promise.all([page, other].map(async (screen) => {
    await openApp(screen, app)
    await openExpenses(screen)
    await expect(screen.locator(highlighted)).toHaveCount(0)
  }))

  const submitted = Promise.withResolvers<undefined>()
  const release = Promise.withResolvers<undefined>()
  await page.route('**/api/messages', async (route) => {
    const response = await route.fetch()
    submitted.resolve(undefined)
    await release.promise
    await route.fulfill({ response })
  }, { times: 1 })
  try {
    await send(page, journalRecord)
    await submitted.promise
    await expect(row(page, 'Обед')).toHaveCount(1)
    if (mobile(page)) {
      await page.clock.fastForward(2700)
      await expect(page.locator(highlighted)).toHaveCount(0)
      await closeChat(page)
    }
    await expect(row(page, 'Обед')).toHaveAttribute('data-chat-highlight', 'row')
    await expect(row(page, 'Обед')).toHaveCSS('animation-name', 'chat-highlight-row')
    await expect(row(page, 'Материалы').and(page.locator(rowHighlight))).toHaveCount(0)
    await expect(row(other, 'Обед')).toBeVisible()
    await expect(other.locator(highlighted)).toHaveCount(0)
  }
  finally { release.resolve(undefined) }
  await openChat(page)
  await reply(page, journalSaved)
  if (mobile(page)) await closeChat(page)
  await expect(row(page, 'Обед').and(page.locator(rowHighlight))).toHaveCount(0)

  await page.getByRole('tab', { name: 'Обзор', exact: true }).click()
  const sum = widget(page, 'Всего расходов')
  const count = widget(page, 'Количество записей')
  const recent = widget(page, 'Последние расходы').locator('li').filter({ hasText: 'Обед' })
  await expect(sum).toContainText('550')
  await expect(count.locator('[data-value-size]')).toHaveText('2')
  await expect(recent).toContainText('450')
  // Второе окно открывает именно ту же переписку.
  await other.reload()
  await openSection(other, 'Бюджет')
  await other.getByRole('tab', { name: 'Обзор', exact: true }).click()
  await openChat(other)
  await reply(other, journalSaved)
  if (mobile(other)) await closeChat(other)
  await send(page, highlightEdit)
  await reply(page, 'Исправил сумму обеда.')
  if (mobile(page)) await closeChat(page)
  await expect(sum.locator(numberHighlight)).toContainText('620')
  await expect(recent).toHaveAttribute('data-chat-highlight', 'row')
  await expect(recent.locator(numberHighlight)).toContainText('520')
  await expect(count.locator(numberHighlight)).toHaveCount(0)
  await expect(widget(other, 'Всего расходов')).toContainText('620')
  await expect(other.locator(highlighted)).toHaveCount(0)
  await expect(sum.locator(numberHighlight)).toHaveCount(0)

  const manual = await page.request.post(app.origin + '/api/plan', { headers, data: {
    clientId: randomUUID(), commands: [{
      op: 'updateRecord', collectionId, recordId: refs.materials, values: { [refs.amount!]: { amount: '200', currency: 'RUB' } },
    }],
  } })
  await expect(manual).toBeOK()
  await expect(sum).toContainText('720')
  await expect(page.locator(highlighted)).toHaveCount(0)
  await page.reload()
  await openExpenses(page)
  await expect(row(page, 'Обед')).toContainText('520')
  await expect(page.locator(highlighted)).toHaveCount(0)
})

test('Главная подсвечивает быструю заметку, ежедневник подсвечивает новую запись', async ({ app, page }) => {
  await openApp(page, app)
  const quick = page.locator('[data-quick-note-id]').filter({ hasText: 'Проверить рамки' })
  await send(page, highlightQuick)
  await reply(page, 'Добавил быструю заметку.')
  if (mobile(page)) await closeChat(page)
  await expect(quick).toHaveAttribute('data-chat-highlight', 'row')
  await expect(page.getByTestId('home-page')).toBeVisible()

  await openSection(page, 'Ежедневник')
  await page.getByRole('tab', { name: 'Дела', exact: true }).click()
  await send(page, 'Создай заметку о выставке и дело внутри')
  await reply(page, 'Добавил выставку и дело внутри.')
  if (mobile(page)) await closeChat(page)
  const entry = page.getByTestId('planner-row').filter({ hasText: 'Выставка миниатюр' })
  await expect(entry).toHaveAttribute('data-chat-highlight', 'row')
  await expect(page.getByTestId('planner-editor')).toHaveCount(0)
  await expect(entry.and(page.locator(rowHighlight))).toHaveCount(0)
})
