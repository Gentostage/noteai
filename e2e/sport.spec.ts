import type { Route } from '@playwright/test'
import { eq } from 'drizzle-orm'
import { acceptancePhrases } from '../scripts/eval/phrases'
import { db } from '../server/db'
import { messages } from '../server/db/schema'
import { reconnectPhrase, reconnectPrefix, reconnectReply } from '../tests/fixtures/sport'
import { closeChat, expect, openApp, openChat, openSection, test } from './server'
import { openWidgetSettings } from './ui-assertions'

test('Тренировки через чат, восстановление связи и защита ручной правки', async ({ app, page, context, isMobile }) => {
  const composer = page.getByTestId('composer')
  const input = composer.getByRole('textbox', { name: 'Сообщение', exact: true })
  const questions = page.getByTestId('user-message')
  const replies = page.getByTestId('assistant-message')
  const sectionData = page.getByTestId('section-data')
  const records = sectionData.getByTestId('records')
  const rows = isMobile
    ? records.getByTestId('record')
    : records.getByRole('row').filter({ has: page.getByRole('button', { name: 'Изменить запись', exact: true }) })
  const chart = page.getByTestId('chart').filter({ hasText: 'Нагрузка по дням' })
  const connection = page.getByTestId('connection-status')
  const dialog = page.getByRole('dialog')

  function tab(name: string) {
    return sectionData.getByRole('tab', { name, exact: true })
  }

  async function say(phrase: string, answer: string | RegExp) {
    await openChat(page)
    await input.fill(phrase)
    await composer.getByRole('button', { name: 'Отправить', exact: true }).click()
    await expect(questions.last()).toContainText(phrase)
    await expect(replies.last()).toContainText(answer)
    return replies.last()
  }

  async function closeRecord() {
    await dialog.getByRole('button', { name: 'Закрыть', exact: true }).click()
    await expect(dialog).toBeHidden()
  }

  async function expectWorkoutForm(repetitions: string) {
    await expect(dialog.getByRole('group', { name: 'Дата', exact: true })).toBeVisible()
    await expect(dialog.getByLabel('Повторы', { exact: true })).toHaveValue(repetitions)
    await expect(dialog.getByLabel('Отягощение', { exact: true })).toHaveValue('5')
    await expect(dialog.getByText('Весенний', { exact: true })).toBeVisible()
  }

  async function chartView(name: 'Показать таблицу' | 'Показать график') {
    const settings = await openWidgetSettings(page, chart, isMobile)
    await expect(settings.getByRole('textbox', { name: 'Название' })).toBeVisible()
    await expect(settings.getByRole('group', { name: 'Цвет' })).toHaveCount(0)
    await expect(settings.getByRole('combobox')).toHaveCount(0)
    await settings.getByRole('button', { name: 'Действия с карточкой' }).click()
    await page.getByRole('menuitem', { name, exact: true }).click()
  }

  await page.clock.install({ time: new Date('2026-03-03T11:00:00Z') })
  await openApp(page, app)
  await openChat(page)

  await test.step('Клавиатура и повтор отправки после потери POST', async () => {
    await expect(connection).toHaveText('На связи')
    if (isMobile) {
      const viewport = page.viewportSize()!
      await input.focus()
      try {
        await page.setViewportSize({ width: viewport.width, height: 500 })
        await expect(input).toBeFocused()
        await expect(input).toBeInViewport({ ratio: 1 })
      }
      finally { await page.setViewportSize(viewport) }
    }
    const url = '**/api/messages'
    const submissions: { clientId: string, text: string }[] = []
    const dropFirst = async (route: Route) => {
      if (route.request().method() !== 'POST') return route.fallback()
      submissions.push(route.request().postDataJSON())
      if (submissions.length === 1) return route.abort('failed')
      return route.fallback()
    }
    app.allowApiFailure('/api/messages', 'ERR_FAILED')
    await page.route(url, dropFirst)
    try {
      const phrase = acceptancePhrases[0]!
      await input.fill(phrase)
      await input.press('End')
      await input.press('Shift+Enter')
      await expect(input).toHaveValue(phrase + '\n')
      expect(submissions).toHaveLength(0)
      await input.press('Enter')
      const retry = composer.getByRole('button', { name: 'Повторить', exact: true })
      await expect(retry).toBeVisible()
      await expect(questions).toHaveCount(0)
      expect(submissions).toHaveLength(1)
      const first = submissions[0]!
      expect(first.clientId).toBeTruthy()
      expect(first.text.trim()).toBe(phrase)
      await retry.click()
      await expect(retry).toBeHidden()
      await expect(questions).toHaveCount(1)
      await expect(questions.first()).toContainText(phrase)
      await expect(replies).toHaveCount(1)
      await expect(replies.first()).toContainText('Создал раздел «Спорт» и связал тренировки с абонементами.')
      expect(submissions).toEqual([first, first])
    }
    finally { await page.unroute(url, dropFirst) }
    const outcome = replies.first().getByTestId('turn-outcome')
    const details = outcome.getByRole('button', { expanded: false })
    const sectionChange = outcome.getByText('Добавил раздел «Спорт»', { exact: true })
    await expect(sectionChange).toBeHidden()
    await details.click()
    await expect(sectionChange).toBeVisible()
    await expect(outcome.getByText('Добавил таблицу «Тренировки»', { exact: true })).toBeVisible()
    await outcome.getByRole('button', { name: /^Ещё \d+$/ }).click()
    await expect(outcome.getByText('Добавил столбец «Абонемент» в «Тренировки»', { exact: true })).toBeVisible()
    await outcome.getByRole('button', { name: 'Свернуть', exact: true }).click()
    await expect(outcome.getByRole('button', { name: /^Ещё \d+$/ })).toBeVisible()
  })

  if (isMobile) await closeChat(page)
  await openSection(page, 'Спорт')
  await openChat(page)
  await expect(input).toHaveAttribute('placeholder', 'Запишите в «Спорт»…')
  await expect(questions).toHaveCount(0)

  const renamed = 'Переименовал поле в «Отягощение». У тренировки за 2 марта сохранились 5 кг.'
  await test.step('Запись через чат, связанные поля и график в обзоре', async () => {
    await say(acceptancePhrases[1]!, 'Записал абонемент «Весенний» и три тренировки.')
    await say(acceptancePhrases[2]!, renamed)
    await say(acceptancePhrases[3]!, /5\s000\s₽/)
    const undo = { name: 'Отменить', exact: true }
    await expect(replies.getByRole('button', undo)).toHaveCount(1)
    await expect(replies.filter({ hasText: renamed }).getByRole('button', undo)).toBeVisible()
    await say(acceptancePhrases[4]!, 'Построил линейный график «Нагрузка по дням».')
    if (isMobile) await closeChat(page)
    await tab('Абонементы').click()
    await expect(rows).toHaveCount(1)
    await rows.getByText('Весенний', { exact: true }).click()
    await expect(dialog.getByLabel('Название', { exact: true })).toHaveValue('Весенний')
    await expect(dialog.getByLabel('Цена', { exact: true })).toHaveValue(/^15000(?:\.0+)?$/)
    await expect(dialog.getByLabel('Лимит занятий', { exact: true })).toHaveValue('10')
    await closeRecord()

    await tab('Обзор').click()
    const plot = chart.locator('canvas').first()
    await expect(plot).toBeVisible()
    if (isMobile) await plot.tap()
    else await plot.hover()
    await expect(chart.getByRole('img', { name: 'Нагрузка по дням', exact: true })).toContainText(/Вчера[\s\S]*15\s+раз/)
    await chartView('Показать таблицу')
    const table = chart.getByTestId('chart-table')
    for (const [date, value] of [['1 марта', 12], ['Вчера', 15], ['Сегодня', 18]] as const) {
      const row = table.getByRole('row').filter({ hasText: date })
      await expect(row.getByRole('cell', { name: `${value} раз`, exact: true })).toBeVisible()
    }
    await chartView('Показать график')
    await expect(chart.locator('canvas').first()).toBeVisible()
    await say(acceptancePhrases[5]!, 'Отменил создание графика. Тренировки и абонемент сохранились.')
    if (isMobile) await closeChat(page)
    await expect(chart).toHaveCount(0)
  })

  const second = rows.filter({ hasText: 'Вчера' })
  await test.step('После восстановления связи появляется один проверенный ответ и его можно отменить', async () => {
    await openChat(page)
    await input.fill(reconnectPhrase)
    await composer.getByRole('button', { name: 'Отправить', exact: true }).click()
    await app.draft
    const reply = replies.last()
    await expect(reply.getByRole('status')).toContainText('Добавил запись')
    await expect(reply.getByTestId('turn-outcome')).toHaveCount(0)
    await expect(reply).not.toContainText(reconnectPrefix)
    let navigations = 0
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) navigations++
    })
    await context.setOffline(true)
    try {
      await expect(connection).toHaveText('Нет связи')
      await expect(connection).toBeVisible()
      await app.completeResponse()
      const database = db(app.pool)
      const [user] = await database.select().from(messages).where(eq(messages.text, reconnectPhrase))
      if (!user) throw new Error('В очереди нет записи о тренировке')
      await expect.poll(async () => {
        const [saved] = await database.select().from(messages).where(eq(messages.replyTo, user.id))
        return saved?.status
      }).toBe('done')
      await expect(reply).not.toContainText(reconnectReply)
    }
    finally { await context.setOffline(false) }

    await expect(connection).toHaveText('На связи')
    await expect(questions.filter({ hasText: reconnectPhrase })).toHaveCount(1)
    await expect(reply).toContainText(reconnectReply)
    await expect(replies.filter({ hasText: reconnectReply })).toHaveCount(1)
    expect(navigations).toBe(0)
    if (isMobile) await closeChat(page)
    await tab('Тренировки').click()
    const fourth = rows.filter({ hasText: '4 марта' })
    await expect(fourth).toHaveCount(1)
    await expect(fourth.getByText('21 раз', { exact: true })).toBeVisible()
    await openChat(page)
    await reply.getByRole('button', { name: 'Отменить', exact: true }).click()
    await expect(reply.getByText('Отменено', { exact: true })).toBeVisible()
    if (isMobile) await closeChat(page)
    await expect(fourth).toHaveCount(0)
    await expect(rows).toHaveCount(3)
  })

  await test.step('Ручную правку нельзя затереть отменой старой группы', async () => {
    const openSecond = isMobile ? second : second.getByTestId('record-actions')
    await openSecond.click()
    await expectWorkoutForm('15')
    await dialog.getByRole('button', { name: 'Календарь: Дата', exact: true }).click()
    const clearDate = page.getByRole('button', { name: 'Очистить дату', exact: true })
    await expect(clearDate).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(clearDate).toBeHidden()
    await dialog.getByLabel('Повторы', { exact: true }).fill('17')
    await dialog.getByRole('button', { name: 'Сохранить', exact: true }).click()
    await expect(dialog).toBeHidden()
    await expect(second.getByText('17 раз', { exact: true })).toBeVisible()

    await openChat(page)
    const reply = replies.filter({ hasText: renamed })
    const oldUndo = reply.getByRole('button', { name: 'Отменить', exact: true })
    await expect(oldUndo).toHaveCount(0)
    await reply.getByTestId('turn-outcome').getByRole('button', { expanded: false }).click()
    app.allowApiFailure('/api/undo', 409)
    await oldUndo.click()
    await expect(reply.getByRole('alert')).toHaveText('После этого запись уже меняли. Отменить нельзя.')
    await expect(reply.getByText('Отменено', { exact: true })).toHaveCount(0)
    if (isMobile) await closeChat(page)
    await openSecond.click()
    await expectWorkoutForm('17')
    await closeRecord()
  })
})
