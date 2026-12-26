import { randomUUID } from 'node:crypto'
import type { Locator } from '@playwright/test'
import { eq, or } from 'drizzle-orm'
import { db } from '../server/db'
import { messages } from '../server/db/schema'
import { applyPlan } from '../server/engine'
import { journalAnswered, journalQuestion, journalRecord, journalSaved } from './journal-scenario'
import { expect, test } from './server'
import { expectContrast } from './ui-assertions'

const added = 'Добавлена 1 запись'
const unchanged = 'Ничего не изменено'
const turnCost = '$0,017'
const dayFormat = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Moscow' })

test('Итоги ответа в чате и расходы в Журнале', async ({ app, page, isMobile: mobile }, testInfo) => {
  await applyPlan([
    { op: 'createSection', name: 'Бюджет', ref: 'budget' },
    { op: 'createCollection', sectionId: '$budget', name: 'Расходы', ref: 'expenses' },
    { op: 'addField', collectionId: '$expenses', name: 'Название', type: 'text', ref: 'title' },
    { op: 'setTitleField', collectionId: '$expenses', fieldId: '$title' },
    { op: 'addField', collectionId: '$expenses', name: 'Сумма', type: 'money' },
  ], { pool: app.pool, clientId: randomUUID(), source: 'Тест Журнала' })

  const settings = page.getByRole('button', { name: 'Настройки', exact: true })
  const budget = page.getByRole('navigation', { name: 'Разделы', exact: true })
    .getByRole('button', { name: 'Бюджет', exact: true })
  const input = page.getByRole('textbox', { name: 'Сообщение', exact: true })
  const replies = page.getByTestId('assistant-message')
  const dialog = page.getByRole('dialog', { name: 'Журнал', exact: true })
  const outcome = (parent: Locator) => parent.getByTestId('turn-outcome')
  const toggle = (parent: Locator, name: string) => parent.getByRole('button', { name, exact: true })

  async function activate(button: Locator, key = 'Enter') {
    if (mobile) {
      await expect.poll(async () => {
        const bounds = await button.boundingBox()
        return bounds ? Math.min(bounds.width, bounds.height) : 0
      }).toBeGreaterThanOrEqual(44)
      await button.tap()
    } else {
      await button.focus()
      await expect(button).toBeFocused()
      await button.press(key)
    }
  }

  async function say(phrase: string, answer: string, label: string) {
    await input.fill(phrase)
    await page.getByRole('button', { name: 'Отправить', exact: true }).click()
    const reply = replies.filter({ hasText: answer })
    await expect(toggle(outcome(reply), label)).toBeVisible()
  }

  async function openBudgetChat() {
    await budget.click()
    if (mobile) await page.getByRole('button', { name: 'Открыть чат', exact: true }).tap()
    await expect(input).toHaveAttribute('placeholder', 'Запишите в «Бюджет»…')
  }

  async function setTurnTime(phrase: string, createdAt: Date) {
    const database = db(app.pool)
    const [user] = await database.select({ id: messages.id }).from(messages).where(eq(messages.text, phrase))
    expect(user).toBeDefined()
    const updated = await database.update(messages).set({
      createdAt, startedAt: createdAt, completedAt: new Date(createdAt.getTime() + 500),
    })
      .where(or(eq(messages.id, user!.id), eq(messages.replyTo, user!.id))).returning({ role: messages.role })
    expect(updated.map(item => item.role).sort()).toEqual(['assistant', 'user'])
  }

  async function changeTheme(theme: 'light' | 'dark') {
    const html = page.locator('html')
    const dark = await html.evaluate(root => root.classList.contains('dark'))
    if (dark !== (theme === 'dark')) {
      await settings.click()
      await page.getByRole('menuitem', { name: theme === 'dark' ? 'Тёмная тема' : 'Светлая тема', exact: true }).click()
    }
    if (theme === 'dark') await expect(html).toHaveClass(/(?:^|\s)dark(?:\s|$)/)
    else await expect(html).not.toHaveClass(/(?:^|\s)dark(?:\s|$)/)
  }

  async function screenshot(theme: string, screen: string) {
    await expect(page.getByRole('menu')).toBeHidden()
    await page.screenshot({
      path: `.data/screenshots/${testInfo.project.name}/${theme}/${screen}.png`,
      animations: 'disabled',
      caret: 'hide',
    })
  }

  async function expectClosed(result: Locator, name: string) {
    await expect(toggle(result, name)).toHaveAttribute('aria-expanded', 'false')
    await expect(result.getByTestId('outcome-details')).toBeHidden()
    await expect(result.getByTestId('outcome-usage')).toBeHidden()
    await expect(result).not.toContainText('$', { useInnerText: true })
  }

  async function expectExpanded(result: Locator, name: string) {
    await expect(toggle(result, name)).toHaveAttribute('aria-expanded', 'true')
    const usage = result.getByTestId('outcome-usage')
    await expect(usage).toContainText(turnCost)
    await expect(usage).toContainText(/31,5\s*тыс\.\s*токенов,\s*80%\s*из кеша/)
    await expect(usage).toContainText(/·\s*<1\s*с$/)
    await expectContrast(usage)
    const details = result.getByTestId('outcome-details')
    if (name === added) {
      const title = details.getByText('Обед', { exact: true })
      const amount = details.getByText('+450 ₽', { exact: true })
      await expect(details.locator('dt')).toHaveCount(1)
      await expect(title).toBeVisible()
      await expect(amount).toBeVisible()
      await expectContrast(title)
      await expectContrast(amount)
    } else {
      await expect(details).toBeHidden()
    }
  }

  await page.goto(app.origin)
  await page.getByLabel('Пароль', { exact: true }).fill(app.password)
  await page.getByRole('button', { name: 'Войти', exact: true }).click()
  await openBudgetChat()
  await say(journalRecord, journalSaved, added)
  await say(journalQuestion, journalAnswered, unchanged)

  // Переносим только эти ходы временной БД на соседние календарные дни пользователя.
  const now = new Date()
  const today = dayFormat.format(now)
  const yesterday = dayFormat.format(new Date(now.getTime() - 86_400_000))
  await setTurnTime(journalRecord, new Date(`${yesterday}T18:12:00+03:00`))
  await setTurnTime(journalQuestion, new Date(`${today}T18:20:00+03:00`))
  const monthExact = today.slice(0, 7) === yesterday.slice(0, 7) ? '0.03390000' : '0.01695000'
  const spending = await page.request.get(app.origin + '/api/journal')
  expect(spending.ok()).toBe(true)
  expect(await spending.json()).toMatchObject({
    days: { [today]: { cost: '0.01695000' }, [yesterday]: { cost: '0.01695000' } },
    month: { total: { cost: monthExact } },
  })
  await page.reload()
  await openBudgetChat()

  for (const theme of ['light', 'dark'] as const) {
    await test.step(`Чат и Журнал в теме «${theme === 'light' ? 'Светлая' : 'Тёмная'}»`, async () => {
      await expect(input).toBeVisible()
      await changeTheme(theme)
      const saved = replies.filter({ hasText: journalSaved })
      const answer = replies.filter({ hasText: journalAnswered })
      const savedOutcome = outcome(saved)
      const answerOutcome = outcome(answer)
      const undo = saved.getByRole('button', { name: 'Отменить', exact: true })
      await expect(undo).toBeVisible()
      await expect(answer.getByRole('button', { name: 'Отменить', exact: true })).toHaveCount(0)
      await expectClosed(savedOutcome, added)
      await expectClosed(answerOutcome, unchanged)
      await expectContrast(toggle(savedOutcome, added))
      await expectContrast(toggle(answerOutcome, unchanged))
      await screenshot(theme, 'chat-outcome-collapsed')

      await activate(toggle(savedOutcome, added))
      await expectExpanded(savedOutcome, added)
      await activate(toggle(answerOutcome, unchanged), 'Space')
      await expectExpanded(answerOutcome, unchanged)
      await screenshot(theme, 'chat-outcome-expanded')
      await activate(toggle(answerOutcome, unchanged), 'Space')
      await activate(toggle(savedOutcome, added))
      await expectClosed(savedOutcome, added)
      await expectClosed(answerOutcome, unchanged)
      if (!mobile) {
        await page.keyboard.press('Tab')
        await expect(undo).toBeFocused()
      }

      const journalMenu = page.getByRole('menuitem', { name: 'Журнал', exact: true })
      if (mobile) {
        await settings.tap()
        await journalMenu.tap()
      } else {
        await settings.press('ArrowDown')
        await expect(journalMenu).toBeFocused()
        await page.keyboard.press('Enter')
      }
      await expect(dialog).toBeVisible()
      const days = dialog.getByTestId('journal-day')
      await expect(days).toHaveCount(2)
      const todayGroup = days.nth(0)
      const yesterdayGroup = days.nth(1)
      await expect(todayGroup.getByRole('heading', { name: 'Сегодня', exact: true })).toBeVisible()
      await expect(yesterdayGroup.getByRole('heading', { name: 'Вчера', exact: true })).toBeVisible()
      const todayTotal = todayGroup.getByTestId('journal-day-total')
      const yesterdayTotal = yesterdayGroup.getByTestId('journal-day-total')
      await expect(todayTotal).toHaveText(turnCost)
      await expect(yesterdayTotal).toHaveText(turnCost)
      const month = dialog.getByTestId('journal-month-total')
      const sameMonth = today.slice(0, 7) === yesterday.slice(0, 7)
      const monthCost = sameMonth ? '$0,034' : turnCost
      const monthName = new Intl.DateTimeFormat('ru-RU', { month: 'long', timeZone: 'Europe/Moscow' }).format(now)
      await expect(month).toHaveText(monthCost)
      await expect(month.locator('..')).toHaveText(monthName[0]!.toUpperCase() + monthName.slice(1) + ' ' + monthCost)
      await expectContrast(todayTotal)
      await expectContrast(yesterdayTotal)
      await expectContrast(month)

      const todayEntry = todayGroup.getByTestId('journal-entry')
      const yesterdayEntry = yesterdayGroup.getByTestId('journal-entry')
      await expect(todayEntry.getByText(journalQuestion, { exact: true })).toBeVisible()
      await expect(yesterdayEntry.getByText(journalRecord, { exact: true })).toBeVisible()
      await expect(todayEntry.getByTestId('journal-section')).toHaveText('Бюджет')
      await expect(yesterdayEntry.getByTestId('journal-section')).toHaveText('Бюджет')
      await expect(todayEntry.locator('time')).toHaveText('18:20')
      await expect(yesterdayEntry.locator('time')).toHaveText('18:12')
      const recordResult = outcome(yesterdayEntry)
      const questionResult = outcome(todayEntry)
      await expectClosed(recordResult, added)
      await expectClosed(questionResult, unchanged)
      await expectContrast(toggle(recordResult, added))
      await expectContrast(toggle(questionResult, unchanged))
      await screenshot(theme, 'journal-collapsed')
      await activate(toggle(recordResult, added))
      await expectExpanded(recordResult, added)
      await activate(toggle(questionResult, unchanged), 'Space')
      await expectExpanded(questionResult, unchanged)
      await screenshot(theme, 'journal-expanded')
      if (mobile) await activate(dialog.getByRole('button', { name: 'Закрыть', exact: true }))
      else await page.keyboard.press('Escape')
      await expect(dialog).toBeHidden()
      if (!mobile) await expect(settings).toBeFocused()
    })
  }
})
