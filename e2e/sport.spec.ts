import type { Locator, Route } from '@playwright/test'
import { eq } from 'drizzle-orm'
import type { Pool } from 'pg'
import { evaluationScenarios } from '../scripts/eval-scenarios'
import { acceptancePhrases } from '../scripts/scenarios'
import { db } from '../server/db'
import { changeGroups, chats, journal, messages } from '../server/db/schema'
import { describeCatalog, listWidgets, runQuery } from '../server/engine'
import { reconnectPhrase, reconnectPrefix, reconnectReply } from '../tests/fixtures/sport'
import { expect, test } from './server'
import { openWidgetMenu } from './ui-assertions'

async function readTurn(pool: Pool, text: string) {
  const database = db(pool)
  const users = await database.select().from(messages).where(eq(messages.text, text))
  const user = users[0]
  if (!user || user.role !== 'user') return
  const replies = await database.select().from(messages).where(eq(messages.replyTo, user.id))
  return { users, user, replies, reply: replies[0] }
}

async function workoutsByDate(pool: Pool) {
  const catalog = await describeCatalog({ pool })
  const workouts = catalog.collections.find(collection => collection.name === 'Тренировки')
  const date = catalog.fields.find(field => field.collectionId === workouts?.id && field.name === 'Дата')
  const repetitions = catalog.fields.find(field => field.collectionId === workouts?.id && field.name === 'Повторы')
  if (!workouts || !date || !repetitions) throw new Error('В каталоге нет полей тренировок')
  const { rows } = await runQuery({
    collectionId: workouts.id,
    select: [
      { key: 'date', field: { fieldId: date.id } },
      { key: 'repetitions', field: { fieldId: repetitions.id } },
    ],
    orderBy: [{ key: 'date', direction: 'asc' }],
  }, { pool })
  return rows.map(({ date, repetitions }) => [date, repetitions])
}

const dates = {
  first: '1 марта',
  second: 'Вчера',
  third: 'Сегодня',
  fourth: '4 марта',
}
const initialWorkouts = [
  ['2026-03-01', 12],
  ['2026-03-02', 15],
  ['2026-03-03', 18],
]

test('спорт через чат, восстановление связи и ручная правка записи', async ({ app, page, context, isMobile: mobile }, testInfo) => {
  const composer = page.getByTestId('composer')
  const messagesInput = composer.getByRole('textbox', { name: 'Сообщение', exact: true })
  const userMessages = page.getByTestId('user-message')
  const replies = page.getByTestId('assistant-message')
  const sectionData = page.getByTestId('section-data')
  const records = sectionData.getByTestId('records')
  const recordItems = mobile
    ? records.getByTestId('record')
    : records.getByRole('row').filter({ has: page.getByRole('button', { name: 'Изменить запись', exact: true }) })
  const chart = page.getByTestId('chart')
  const connection = page.getByTestId('connection-status')
  const nav = page.getByRole('navigation', { name: 'Разделы', exact: true })

  async function touchTarget(target: Locator) {
    if (!mobile) return
    await expect(target).toBeVisible()
    // Во время анимации открытия диалога его элементы слегка уменьшены.
    await expect.poll(async () => {
      const box = await target.boundingBox()
      return box ? Math.min(box.width, box.height) : 0
    }).toBeGreaterThanOrEqual(44)
  }

  async function changeTheme(theme: 'light' | 'dark', login = false) {
    const name = theme === 'dark' ? 'Тёмная тема' : 'Светлая тема'
    const html = page.locator('html')
    const darkClass = /(?:^|\s)dark(?:\s|$)/
    const dark = await html.evaluate(root => root.classList.contains('dark'))
    if (dark !== (theme === 'dark')) {
      if (login) {
        await page.getByRole('button', { name, exact: true }).click()
      } else {
        const settings = page.getByRole('button', { name: 'Настройки', exact: true })
        const closedHomeChat = mobile && !await settings.isVisible()
        if (closedHomeChat) {
          await page.getByTestId('chat-pane').getByRole('button', { name: 'Закрыть', exact: true }).click()
          await expect(page.getByTestId('chat-messages')).toBeHidden()
        }
        await touchTarget(settings)
        await settings.click()
        await page.getByRole('menuitem', { name, exact: true }).click()
        if (closedHomeChat) await messagesInput.click()
      }
    }
    if (theme === 'dark') await expect(html).toHaveClass(darkClass)
    else await expect(html).not.toHaveClass(darkClass)
  }

  async function screenshot(theme: 'light' | 'dark', screen: string) {
    await expect(page.getByRole('menu')).toHaveCount(0)
    await page.evaluate(async () => { await document.fonts.ready })
    await page.screenshot({
      path: `.data/screenshots/${testInfo.project.name}/${theme}/${screen}.png`,
      animations: 'disabled',
      caret: 'hide',
    })
  }

  async function captureThemes(screen: string) {
    for (const theme of ['light', 'dark'] as const) {
      await changeTheme(theme, screen === 'login')
      await screenshot(theme, screen)
    }
  }

  async function captureChartThemes(screen: 'chart' | 'chart-table') {
    await page.mouse.move(0, 0)
    await page.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    })
    await captureThemes(screen)
  }

  async function showChat() {
    if (mobile && !await page.getByTestId('chat-messages').isVisible()) {
      await page.getByRole('button', { name: 'Открыть чат', exact: true }).click()
    }
    await expect(messagesInput).toBeVisible()
  }

  async function showSport() {
    if (mobile && await page.getByTestId('home-page').count()) {
      const close = page.getByTestId('chat-pane').getByRole('button', { name: 'Закрыть', exact: true })
      if (await close.isVisible()) await close.click()
    }
    const sport = nav.getByRole('button', { name: 'Спорт', exact: true })
    if (await sport.getAttribute('aria-current') !== 'page') {
      await touchTarget(sport)
      await sport.click()
    }
    const back = page.getByRole('button', { name: 'К данным раздела', exact: true })
    if (mobile && await back.isVisible()) await back.click()
    await expect(sectionData).toBeVisible()
  }

  async function chartView(name: 'Показать таблицу' | 'Показать график') {
    const menu = chart.getByRole('button', { name: 'Меню графика', exact: true })
    await touchTarget(menu)
    await openWidgetMenu(page, chart, mobile)
    const item = page.getByRole('menuitem', { name, exact: true })
    await touchTarget(item)
    await item.click()
  }

  async function assertWorkoutForm(dialog: Locator, repetitions: string) {
    await expect(dialog.getByRole('group', { name: 'Дата', exact: true })).toBeVisible()
    await expect(dialog.getByLabel('Повторы', { exact: true })).toHaveValue(repetitions)
    await expect(dialog.getByLabel('Отягощение', { exact: true })).toHaveValue('5')
    await expect(dialog.getByText('Весенний', { exact: true })).toBeVisible()
  }

  async function closeRecordForm(dialog: Locator) {
    const close = dialog.getByRole('button', { name: 'Закрыть', exact: true })
    await touchTarget(close)
    await close.click()
    await expect(dialog).toBeHidden()
  }

  function tab(name: string) {
    return page.getByRole('tab', { name, exact: true })
  }

  async function say(phrase: string) {
    await showChat()
    await messagesInput.fill(phrase)
    const send = composer.getByRole('button', { name: 'Отправить', exact: true })
    await touchTarget(send)
    await send.click()
    await expect(userMessages.last()).toContainText(phrase)
    return replies.last()
  }

  async function retryFirstMessage(phrase: string) {
    await showChat()
    await expect(connection).toHaveText('На связи')
    await expect(connection).toHaveClass(/(?:^|\s)sr-only(?:\s|$)/)
    const url = '**/api/messages'
    const submissions: { clientId: string, text: string }[] = []
    async function dropFirst(route: Route) {
      if (route.request().method() !== 'POST') return route.fallback()
      submissions.push(route.request().postDataJSON())
      if (submissions.length === 1) return route.abort('failed')
      return route.fallback()
    }

    await page.route(url, dropFirst)
    try {
      await messagesInput.fill(phrase)
      await messagesInput.press('End')
      await messagesInput.press('Shift+Enter')
      await expect(messagesInput).toHaveValue(phrase + '\n')
      expect(submissions).toHaveLength(0)

      await messagesInput.press('Enter')
      const retry = composer.getByRole('button', { name: 'Повторить', exact: true })
      await expect(retry).toBeVisible()
      expect(submissions).toHaveLength(1)
      const first = submissions[0]!
      expect(first.clientId).toBeTruthy()
      expect(first.text.trim()).toBe(phrase)
      expect(await readTurn(app.pool, phrase)).toBeUndefined()

      const accepted = page.waitForResponse(response => response.url() === app.origin + '/api/messages'
        && response.request().method() === 'POST')
      await retry.click()
      expect((await accepted).ok()).toBe(true)
      expect(submissions).toEqual([first, first])
      await expect(retry).toBeHidden()
      return first.clientId
    }
    finally { await page.unroute(url, dropFirst) }
  }

  await test.step('Вход по паролю', async () => {
    // Устанавливаем день сценария, оставляя ход часов для обработки событий Vue.
    await page.clock.install({ time: new Date('2026-03-03T11:00:00Z') })
    await page.goto(app.origin)
    const password = page.getByLabel('Пароль', { exact: true })
    await expect(password).toBeVisible()
    await test.step('Манифест и значки доступны до входа', async () => {
      await expect(page.locator('link[rel="manifest"]')).toHaveAttribute('href', '/manifest.webmanifest')
      await expect(page.locator('link[rel="icon"]')).toHaveAttribute('href', '/noteai.svg')
      await expect(page.locator('link[rel="apple-touch-icon"]')).toHaveAttribute('href', '/apple-touch-icon.png')

      const response = await page.request.get(app.origin + '/manifest.webmanifest', { maxRedirects: 0 })
      expect(response.ok()).toBe(true)
      expect(response.headers()['content-type']).toMatch(/^application\/(?:manifest\+json|json)\b/)
      const icons = [
        { src: '/icon-192.png', sizes: '192x192', type: 'image/png' },
        { src: '/icon-512.png', sizes: '512x512', type: 'image/png' },
        { src: '/maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      ]
      expect(await response.json()).toMatchObject({
        name: 'NoteAI', lang: 'ru', start_url: '/', scope: '/', display: 'standalone',
        icons: expect.arrayContaining(icons),
      })
      for (const { src, sizes } of [{ src: '/noteai.svg' }, { src: '/apple-touch-icon.png', sizes: '180x180' }, ...icons]) {
        const { width, height } = await page.evaluate(async (path) => {
          const icon = new Image()
          icon.src = path
          await icon.decode()
          return { width: icon.naturalWidth, height: icon.naturalHeight }
        }, src)
        if (sizes) expect(`${width}x${height}`, src).toBe(sizes)
        else expect(width * height, src).toBeGreaterThan(0)
      }
    })
    await captureThemes('login')
    await password.fill(app.password)
    const login = page.getByRole('button', { name: 'Войти', exact: true })
    await touchTarget(login)
    await login.click()
    await expect(composer).toBeVisible()
    const session = (await context.cookies()).find(cookie => cookie.name === 'noteai_session')
    expect(session?.httpOnly).toBe(true)
    await expect(messagesInput).toBeVisible()
    await expect(messagesInput).toHaveAttribute('placeholder', 'Спросите или настройте…')
    await expect(page.getByRole('button', { name: 'Создай раздел „Проекты“', exact: true })).toBeVisible()
    await messagesInput.click()
    await expect(userMessages).toHaveCount(0)
    await expect(replies).toHaveCount(0)
    await captureThemes('chat-empty')
  })

  if (mobile) {
    await test.step('Поле ввода помещается при уменьшении высоты окна', async () => {
      const original = page.viewportSize()!
      const height = 500
      await messagesInput.focus()
      try {
        // Уменьшение высоты имитирует окно, оставшееся над экранной клавиатурой.
        await page.setViewportSize({ width: original.width, height })
        await expect(messagesInput).toBeFocused()
        await expect.poll(() => composer.evaluate((element) => {
          const { top, bottom, left, right } = element.getBoundingClientRect()
          const view = window.visualViewport!
          return {
            height: view.height,
            fits: top >= view.offsetTop && bottom <= view.offsetTop + view.height
              && left >= view.offsetLeft && right <= view.offsetLeft + view.width,
            scrollWidth: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
          }
        })).toEqual({ height, fits: true, scrollWidth: original.width })
      }
      finally {
        await messagesInput.blur()
        await page.setViewportSize(original)
      }
    })
  }

  await test.step('Шесть фраз приёмочного сценария', async () => {
    await evaluationScenarios[0]!.run(app.pool, async (phrase, { sectionId } = {}) => {
      const first = phrase === acceptancePhrases[0]
      const clientId = first
        ? await test.step('Ввод с клавиатуры и повтор отправки после потери POST', () => retryFirstMessage(phrase))
        : undefined
      const reply = first ? replies.last() : await say(phrase)
      await expect.poll(async () => (await readTurn(app.pool, phrase))?.reply?.status).toBe('done')
      const turn = (await readTurn(app.pool, phrase))!
      const [chat] = await db(app.pool).select({ sectionId: chats.sectionId }).from(chats)
        .where(eq(chats.id, turn.user.chatId))
      expect(chat?.sectionId).toBe(sectionId ?? null)
      expect(turn.users).toHaveLength(1)
      expect(turn.replies).toHaveLength(1)
      expect(turn.reply?.steps.every(step => step.ok)).toBe(true)
      await expect(reply).toContainText(turn.reply!.text)
      if (first) {
        const catalog = await describeCatalog({ pool: app.pool })
        const sport = catalog.sections.find(section => section.name === 'Спорт')
        if (!sport) throw new Error('В каталоге отсутствует созданный раздел «Спорт»')
        const widgets = await listWidgets({ pool: app.pool, sectionId: sport.id })
        expect(widgets.length).toBeGreaterThanOrEqual(2)
        expect(widgets.length).toBeLessThanOrEqual(4)
        for (const widget of widgets) {
          expect(widget.pinned).toBe(false)
          expect(widget.version).toBeGreaterThan(0)
        }
        expect(turn.user.clientId).toBe(clientId)
        await expect(userMessages).toHaveCount(1)
        await expect(userMessages.first()).toContainText(phrase)
        await expect(replies).toHaveCount(1)
        const outcome = reply.getByTestId('turn-outcome')
        const details = outcome.locator('button[aria-expanded]').first()
        const sectionChange = outcome.getByText('Добавил раздел «Спорт»', { exact: true })
        const collectionChange = outcome.getByText('Добавил таблицу «Тренировки»', { exact: true })
        const catalogStep = reply.getByText('Проверил структуру разделов', { exact: true })
        const toolNames = /\b(?:describeCatalog|applyPlan|runQuery|saveChart|changeWidgets|schemaVersion|fieldId|collectionId|UUID|JSON|SQL)\b/i
        await expect(sectionChange).toBeHidden()
        await expect(collectionChange).toBeHidden()
        await expect(catalogStep).toBeHidden()
        await expect(reply).not.toContainText(toolNames, { useInnerText: true })
        await details.click()
        await expect(sectionChange).toBeVisible()
        await expect(collectionChange).toBeVisible()
        await expect(outcome.locator('dt')).toHaveCount(5)
        const total = 11 + widgets.length
        await outcome.getByRole('button', { name: `Ещё ${total - 5}`, exact: true }).click()
        await expect(outcome.locator('dt')).toHaveCount(total)
        await expect(outcome.getByText('Настроил события в «Тренировки»', { exact: true })).toBeVisible()
        await expect(outcome).toContainText('Дата «Дата» (автоматически)')
        await expect(outcome.getByText('Добавил столбец «Абонемент» в «Тренировки»', { exact: true })).toBeVisible()
        for (const widget of widgets) {
          await expect(outcome.getByText(`Добавил виджет «${widget.title}»`, { exact: true })).toBeVisible()
        }
        await outcome.getByRole('button', { name: 'Свернуть', exact: true }).click()
        await expect(outcome.locator('dt')).toHaveCount(5)
        await expect(reply).not.toContainText(toolNames, { useInnerText: true })
        await details.click()
        await expect(sectionChange).toBeHidden()

        await showSport()
        await expect(nav.getByRole('button', { name: 'Спорт', exact: true })).toBeVisible()
        if (mobile) await captureThemes('sections')
        await showChat()
        await expect(messagesInput).toHaveAttribute('placeholder', 'Запишите в «Спорт»…')
        await expect(userMessages).toHaveCount(0)
      }

      if (phrase === acceptancePhrases[3]) {
        await expect(reply).toContainText(/5\s000\s₽/)
        const undo = { name: 'Отменить', exact: true }
        await expect(replies.getByRole('button', undo)).toHaveCount(1)
        await expect(replies.nth(1).getByRole('button', undo)).toBeVisible()
        await expect(replies.first().getByRole('button', undo)).toHaveCount(0)
        await captureThemes('chat')
      }

      if (phrase === acceptancePhrases[4]) {
        await showSport()
        await tab('Абонементы').click()
        await expect(recordItems).toHaveCount(1)
        const pass = recordItems.first()
        await expect(pass.getByText('Весенний', { exact: true })).toBeVisible()
        const dialog = page.getByRole('dialog')
        await pass.click()
        await expect(dialog.getByLabel('Название', { exact: true })).toHaveValue('Весенний')
        await expect(dialog.getByLabel('Цена', { exact: true })).toHaveValue(/^15000(?:\.0+)?$/)
        await expect(dialog.getByLabel('Лимит занятий', { exact: true })).toHaveValue('10')
        await closeRecordForm(dialog)

        await tab('Тренировки').click()
        await expect(recordItems).toHaveCount(3)
        const second = recordItems.filter({ hasText: dates.second })
        await expect(second.getByText(dates.second, { exact: true })).toBeVisible()
        await expect(second.getByText('15 раз', { exact: true })).toBeVisible()
        await touchTarget(second)
        const add = sectionData.getByRole('button', { name: 'Добавить запись', exact: true })
        await touchTarget(add)
        await expect(add).toHaveText('')
        if (mobile) {
          await expect(second.getByText('5 кг', { exact: true })).toBeVisible()
          await expect(recordItems).not.toContainText([/Весенний|Абонемент|Повторы|Отягощение/])
          const plus = (await add.boundingBox())!
          const tabs = (await tab('Тренировки').boundingBox())!
          expect(Math.abs(plus.y + plus.height / 2 - tabs.y - tabs.height / 2)).toBeLessThan(8)
        }
        await second.click()
        await assertWorkoutForm(dialog, '15')
        const calendar = dialog.getByRole('button', { name: 'Календарь: Дата', exact: true })
        await touchTarget(calendar)
        await calendar.click()
        const clearDate = page.getByRole('button', { name: 'Очистить дату', exact: true })
        await expect(clearDate).toBeVisible()
        await touchTarget(clearDate)
        await page.keyboard.press('Escape')
        await expect(clearDate).toBeHidden()
        await closeRecordForm(dialog)
        await records.scrollIntoViewIfNeeded()
        await captureThemes('records')

        await tab('Обзор').click()
        await expect(chart.getByText('Нагрузка по дням', { exact: true })).toBeVisible()
        await expect(chart.locator('canvas').first()).toBeVisible()
        await chart.scrollIntoViewIfNeeded()
        await captureChartThemes('chart')
        const plot = chart.locator('canvas').first()
        if (mobile) await plot.tap()
        else await plot.hover()
        await expect(chart.getByText(/15\sраз/).first()).toBeVisible()
        await chartView('Показать таблицу')
        const table = chart.getByTestId('chart-table')
        await expect(table).toBeVisible()
        for (const [date, value] of [[dates.first, '12'], [dates.second, '15'], [dates.third, '18']] as const) {
          const row = table.getByRole('row').filter({ hasText: date })
          await expect(row.getByRole('cell', { name: `${value} раз`, exact: true })).toBeVisible()
        }
        await table.scrollIntoViewIfNeeded()
        await captureChartThemes('chart-table')
        await chartView('Показать график')
        await expect(chart.locator('canvas').first()).toBeVisible()
      }
      return turn.reply!.steps
    })

    await showSport()
    await tab('Обзор').click()
    await expect(chart).toHaveCount(0)
  })

  await test.step('Обрыв во время генерации и восстановление только проверенного ответа', async () => {
    const reply = await say(reconnectPhrase)
    await app.draft
    await expect(reply.getByRole('status')).toContainText('Добавил запись')
    await expect(reply.getByTestId('turn-outcome')).toHaveCount(0)
    await expect(reply).not.toContainText(reconnectPrefix)
    expect((await readTurn(app.pool, reconnectPhrase))?.reply?.status).toBe('processing')
    let pageNavigations = 0
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) pageNavigations += 1
    })
    await context.setOffline(true)
    try {
      await expect(connection).toHaveText('Нет связи')
      await expect(connection).not.toHaveClass(/(?:^|\s)sr-only(?:\s|$)/)
      await expect(connection).toBeVisible()
      await app.completeResponse()
      await expect.poll(async () => (await readTurn(app.pool, reconnectPhrase))?.reply?.status).toBe('done')
      await expect(reply).not.toContainText(reconnectReply)
    }
    finally { await context.setOffline(false) }

    await expect(connection).toHaveText('На связи')
    await expect(connection).toHaveClass(/(?:^|\s)sr-only(?:\s|$)/)
    await expect(reply).toContainText(reconnectReply)
    expect(pageNavigations).toBe(0)
    await expect(userMessages.filter({ hasText: reconnectPhrase })).toHaveCount(1)
    await expect(replies.filter({ hasText: reconnectReply })).toHaveCount(1)

    const { user, users, reply: saved, replies: savedReplies } = (await readTurn(app.pool, reconnectPhrase))!
    expect(users.map(row => row.status)).toEqual(['done'])
    expect(savedReplies.map(row => [row.status, row.text])).toEqual([['done', reconnectReply]])
    expect(saved?.steps.map(step => [step.name, step.ok])).toEqual([['describeCatalog', true], ['applyPlan', true]])
    const database = db(app.pool)
    const groups = await database.select().from(changeGroups).where(eq(changeGroups.messageId, user.id))
    expect(groups).toHaveLength(1)
    const changes = await database.select().from(journal).where(eq(journal.groupId, groups[0]!.id))
    expect(changes.map(item => [item.kind, item.before])).toEqual([['record', null]])
    expect(await workoutsByDate(app.pool)).toEqual([...initialWorkouts, ['2026-03-04', 21]])

    await showSport()
    await tab('Тренировки').click()
    const fourth = recordItems.filter({ hasText: dates.fourth })
    await expect(fourth).toHaveCount(1)
    await expect(fourth.getByText('21 раз', { exact: true })).toBeVisible()

    await showChat()
    await reply.getByRole('button', { name: 'Отменить', exact: true }).click()
    await expect(reply.getByText('Отменено', { exact: true })).toBeVisible()
    expect(await workoutsByDate(app.pool)).toEqual(initialWorkouts)
    await showSport()
    await tab('Тренировки').click()
    await expect(fourth).toHaveCount(0)
  })

  await test.step('Изменение количества повторов в форме записи', async () => {
    const second = recordItems.filter({ hasText: dates.second })
    const dialog = page.getByRole('dialog')
    const repetitions = dialog.getByLabel('Повторы', { exact: true })

    for (const theme of ['light', 'dark'] as const) {
      await changeTheme(theme)
      await second.click()
      await assertWorkoutForm(dialog, '15')
      await screenshot(theme, 'record-form')
      if (theme === 'light') await closeRecordForm(dialog)
    }

    await repetitions.fill('17')
    const save = dialog.getByRole('button', { name: 'Сохранить', exact: true })
    await touchTarget(save)
    await save.click()
    await expect(dialog).toBeHidden()
    await expect(second.getByText('17 раз', { exact: true })).toBeVisible()
    expect(await workoutsByDate(app.pool)).toEqual([
      ['2026-03-01', 12],
      ['2026-03-02', 17],
      ['2026-03-03', 18],
    ])
  })

  await test.step('Ручная правка защищена от отмены старой группы', async () => {
    const before = await workoutsByDate(app.pool)
    const turn = (await readTurn(app.pool, acceptancePhrases[2]))!
    const reply = replies.filter({ hasText: turn.reply!.text })
    await showChat()
    const oldUndo = reply.getByRole('button', { name: 'Отменить', exact: true })
    await expect(oldUndo).toHaveCount(0)
    await reply.getByTestId('turn-outcome').getByRole('button', { expanded: false }).click()
    await expect(oldUndo).toBeVisible()
    const conflict = page.waitForResponse(response => response.url() === app.origin + '/api/undo'
      && response.request().method() === 'POST')
    await oldUndo.click()
    expect((await conflict).status()).toBe(409)
    await expect(reply.getByRole('alert')).toHaveText('После этого запись уже меняли. Отменить нельзя.')
    await expect(reply.getByText('Отменено', { exact: true })).toHaveCount(0)
    expect(await workoutsByDate(app.pool)).toEqual(before)

    await showSport()
    await tab('Тренировки').click()
    const second = recordItems.filter({ hasText: dates.second })
    await expect(second.getByText('17 раз', { exact: true })).toBeVisible()
    await second.click()
    const dialog = page.getByRole('dialog')
    await assertWorkoutForm(dialog, '17')
    await closeRecordForm(dialog)
  })
})
