import type { Locator } from '@playwright/test'
import { eq, or } from 'drizzle-orm'
import { db } from '../server/db'
import { messages } from '../server/db/schema'
import { seedExpenses } from './expenses'
import { journalAnswered, journalQuestion, journalRecord, journalSaved } from './journal-scenario'
import { closeChat, expect, openApp, openChat, openJournal, openSection, test } from './server'

const added = 'Добавлена 1 запись'
const unchanged = 'Ничего не изменено'
const turnCost = '$0,017'
const dayFormat = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Moscow' })

test('Итоги ответа в чате и расходы в Журнале', async ({ app, page }) => {
  await seedExpenses(app.pool)

  const chat = page.getByTestId('chat-pane')
  const input = chat.getByRole('textbox', { name: 'Сообщение', exact: true })
  const replies = chat.getByTestId('assistant-message')
  const dialog = page.getByRole('dialog', { name: 'Журнал', exact: true })
  const outcome = (parent: Locator) => parent.getByTestId('turn-outcome')
  const toggle = (parent: Locator, name: string) => parent.getByRole('button', { name, exact: true })

  async function say(phrase: string, answer: string, label: string) {
    await input.fill(phrase)
    await chat.getByRole('button', { name: 'Отправить', exact: true }).click()
    const reply = replies.filter({ hasText: answer })
    await expect(toggle(outcome(reply), label)).toBeVisible()
    return reply
  }

  async function setTurnTime(phrase: string, createdAt: Date) {
    const database = db(app.pool)
    const [user] = await database.select({ id: messages.id }).from(messages).where(eq(messages.text, phrase))
    if (!user) throw new Error('В журнале нет хода: ' + phrase)
    await database.update(messages).set({
      createdAt, startedAt: createdAt, completedAt: new Date(createdAt.getTime() + 500),
    }).where(or(eq(messages.id, user.id), eq(messages.replyTo, user.id)))
  }

  async function expectClosed(result: Locator, name: string) {
    await expect(toggle(result, name)).toHaveAttribute('aria-expanded', 'false')
    await expect(result.getByTestId('outcome-details')).toBeHidden()
    await expect(result.getByTestId('outcome-usage')).toBeHidden()
  }

  async function expectExpanded(result: Locator, name: string) {
    await expect(toggle(result, name)).toHaveAttribute('aria-expanded', 'true')
    const usage = result.getByTestId('outcome-usage')
    await expect(usage).toContainText(turnCost)
    await expect(usage).toContainText(/31,5\s*тыс\.\s*токенов,\s*80%\s*из кеша/)
    const details = result.getByTestId('outcome-details')
    if (name === added) {
      await expect(details.getByText('Обед', { exact: true })).toBeVisible()
      await expect(details.getByText('+450 ₽', { exact: true })).toBeVisible()
    } else {
      await expect(details).toBeHidden()
    }
  }

  await openApp(page, app)
  await openSection(page, 'Бюджет')
  await openChat(page)
  const saved = await say(journalRecord, journalSaved, added)
  const answer = await say(journalQuestion, journalAnswered, unchanged)
  const savedOutcome = outcome(saved)
  const answerOutcome = outcome(answer)
  await expect(saved.getByRole('button', { name: 'Отменить', exact: true })).toBeVisible()
  await expect(answer.getByRole('button', { name: 'Отменить', exact: true })).toHaveCount(0)
  await expectClosed(savedOutcome, added)
  await expectClosed(answerOutcome, unchanged)
  await toggle(savedOutcome, added).press('Enter')
  await expectExpanded(savedOutcome, added)
  await toggle(answerOutcome, unchanged).press('Space')
  await expectExpanded(answerOutcome, unchanged)
  await toggle(answerOutcome, unchanged).press('Space')
  await toggle(savedOutcome, added).press('Enter')
  await expectClosed(savedOutcome, added)
  await expectClosed(answerOutcome, unchanged)

  // Переносим ходы временной базы на соседние календарные дни пользователя.
  const now = new Date()
  const today = dayFormat.format(now)
  const yesterday = dayFormat.format(new Date(now.getTime() - 86_400_000))
  await setTurnTime(journalRecord, new Date(`${yesterday}T18:12:00+03:00`))
  await setTurnTime(journalQuestion, new Date(`${today}T18:20:00+03:00`))

  await closeChat(page)
  await openJournal(page)
  const days = dialog.getByTestId('journal-day')
  await expect(days).toHaveCount(2)
  const todayGroup = days.nth(0)
  const yesterdayGroup = days.nth(1)
  await expect(todayGroup.getByRole('heading', { name: 'Сегодня', exact: true })).toBeVisible()
  await expect(yesterdayGroup.getByRole('heading', { name: 'Вчера', exact: true })).toBeVisible()
  await expect(todayGroup.getByTestId('journal-day-total')).toHaveText(turnCost)
  await expect(yesterdayGroup.getByTestId('journal-day-total')).toHaveText(turnCost)
  const month = dialog.getByTestId('journal-month-total')
  const monthCost = today.slice(0, 7) === yesterday.slice(0, 7) ? '$0,034' : turnCost
  const monthName = new Intl.DateTimeFormat('ru-RU', { month: 'long', timeZone: 'Europe/Moscow' }).format(now)
  await expect(month).toHaveText(monthCost)
  await expect(month.locator('..')).toHaveText(monthName[0]!.toUpperCase() + monthName.slice(1) + ' ' + monthCost)

  const todayEntries = todayGroup.getByTestId('journal-entry')
  await expect(todayEntries).toHaveCount(2)
  const setup = todayEntries.filter({ hasText: 'Добавлены' })
  await expect(setup.getByTestId('journal-section')).toHaveText('Бюджет')
  await expect(setup.getByTestId('outcome-usage')).toHaveCount(0)
  const todayEntry = todayEntries.filter({ hasText: journalQuestion })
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
  await toggle(recordResult, added).click()
  await expectExpanded(recordResult, added)
  await expect(recordResult.getByTestId('outcome-usage')).toContainText(/·\s*<1\s*с$/)
  await toggle(questionResult, unchanged).click()
  await expectExpanded(questionResult, unchanged)
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await expect(page.getByTestId('notes-pane').getByRole('button', { name: 'Журнал', exact: true })).toBeFocused()
})
