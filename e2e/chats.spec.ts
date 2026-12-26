import { randomUUID } from 'node:crypto'
import type { Locator, Page } from '@playwright/test'
import { eq } from 'drizzle-orm'
import type { Pool } from 'pg'
import { db } from '../server/db'
import { changeGroups, chats, messages, modelRequests } from '../server/db/schema'
import { applyPlan, describeCatalog, runQuery } from '../server/engine'
import type { ChatEvent, MessagePage } from '../shared/chat'
import {
  financeDraft, financePhrase, financeReply, heldPhrase, heldReply, mainTransitionPhrase,
  mixedPhrase, newSectionDraft, newSectionPhrase, parallelPhrase, parallelReply,
  sportDraft, structurePhrase, structureReply,
} from './chat-scenario'
import { expect, test } from './server'
import { expectContrast } from './ui-assertions'

type Usage = Pick<typeof modelRequests.$inferInsert, 'input' | 'output' | 'cost' | 'outcome'>
type SeedTurn = { question: string, answer: string, requests?: Usage[], needsNewChat?: boolean }

async function seedChat(pool: Pool, chat: typeof chats.$inferInsert, turns: SeedTurn[]) {
  const database = db(pool)
  const chatId = randomUUID()
  await database.insert(chats).values({ ...chat, id: chatId })
  for (const { question, answer, requests, needsNewChat } of turns) {
    const userId = randomUUID()
    await database.insert(messages).values([
      { id: userId, chatId, clientId: randomUUID(), role: 'user', status: 'done', text: question },
      { chatId, replyTo: userId, role: 'assistant', status: 'done', resultKind: 'answer', text: answer, needsNewChat },
    ])
    if (requests?.length) {
      const start = chat.updatedAt?.getTime() ?? Date.now()
      await database.insert(modelRequests).values(requests.map((usage, index) => ({
        outcome: 'success' as const, ...usage, messageId: userId, model: 'gpt-6.1-terra', cached: 0, durationMs: 200,
        startedAt: new Date(start + 200 * index),
      })))
    }
  }
  return chatId
}

async function signIn(page: Page, app: { origin: string, password: string }) {
  await page.goto(app.origin)
  await page.getByLabel('Пароль', { exact: true }).fill(app.password)
  await page.getByRole('button', { name: 'Войти', exact: true }).click()
}

async function openHomeChat(page: Page) {
  await expect(page.getByTestId('home-page')).toBeAttached()
  const messages = page.getByTestId('chat-messages')
  if (!await messages.isVisible()) await page.getByRole('textbox', { name: 'Сообщение', exact: true }).click()
  await expect(messages).toBeVisible()
}

async function closeHomeChat(page: Page) {
  const close = page.getByTestId('chat-pane').getByRole('button', { name: 'Закрыть', exact: true })
  if (await close.isVisible()) {
    await close.click()
    await expect(page.getByTestId('chat-messages')).toBeHidden()
  }
}

function themeScreenshots(page: Page, project: string, isMobile: boolean) {
  const settings = page.getByRole('button', { name: 'Настройки', exact: true })
  return async function captureThemes(
    screen: string,
    contrastTargets: Locator[] = [],
    modal?: { open: () => Promise<void>, dialog: Locator },
  ) {
    for (const theme of ['light', 'dark'] as const) {
      const root = page.locator('html')
      const dark = await root.evaluate(element => element.classList.contains('dark'))
      if (dark !== (theme === 'dark')) {
        const closedChat = !await settings.isVisible()
        if (closedChat) await closeHomeChat(page)
        await settings.click()
        await page.getByRole('menuitem', { name: theme === 'dark' ? 'Тёмная тема' : 'Светлая тема', exact: true }).click()
        if (closedChat) await openHomeChat(page)
      }
      if (theme === 'dark') await expect(root).toHaveClass(/(?:^|\s)dark(?:\s|$)/)
      else await expect(root).not.toHaveClass(/(?:^|\s)dark(?:\s|$)/)
      if (modal) {
        await modal.open()
        await expect(modal.dialog).toBeVisible()
      }
      if (!isMobile) {
        const { width, height } = page.viewportSize()!
        await page.mouse.move(width - 2, height - 2)
      }
      for (const target of contrastTargets) await expectContrast(target)
      await page.evaluate(async () => { await document.fonts.ready })
      await page.screenshot({
        path: `.data/screenshots/${project}/${theme}/${screen}.png`,
        animations: 'disabled', caret: 'hide',
      })
      if (modal) {
        await page.keyboard.press('Escape')
        await expect(modal.dialog).toBeHidden()
      }
    }
  }
}

test('Главная и чаты разделов: навигация, контекст, черновики и история', async ({ app, page, isMobile }, testInfo) => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Финансы', ref: 'finance' },
    { op: 'createCollection', sectionId: '$finance', name: 'Расходы', ref: 'expenses' },
    { op: 'addField', collectionId: '$expenses', name: 'Название', type: 'text', ref: 'title' },
    { op: 'setTitleField', collectionId: '$expenses', fieldId: '$title' },
    { op: 'createRecord', collectionId: '$expenses', values: { $title: 'Обед' } },
    { op: 'createSection', name: 'Спорт' },
    { op: 'createSection', name: 'Путешествия' },
    { op: 'createSection', name: 'Здоровье' },
    { op: 'createSection', name: 'Заметки' },
    { op: 'createSection', name: 'Техника' },
  ], { pool: app.pool, clientId: randomUUID(), source: 'Тест чатов' })
  const mainTitle = 'Сводка и заметки'
  const previousTitle = 'Прошлые расходы'
  const lastMainReply = 'Заметки сверены.'
  const previousReply = 'Прошлые расходы сверены.'
  const archiveTitle = 'Архивная сводка'
  const yesterday = new Date(Date.now() - 86_400_000)
  const financeId = refs.finance!
  const mainChatId = await seedChat(app.pool, { title: mainTitle }, [
    { question: 'Подготовь сводку.', answer: 'Сводка готова.', requests: [{ input: 1900, output: 100, cost: '0.02' }] },
    {
      question: 'Сверь заметки.', answer: lastMainReply, needsNewChat: true,
      requests: [{ input: 8700, output: 300, cost: '0.05' }, { input: 92000, output: 700, cost: '0.07' }],
    },
  ])
  const previousChatId = await seedChat(app.pool, {
    title: previousTitle, sectionId: financeId, createdAt: yesterday, updatedAt: yesterday,
  }, [
    {
      question: 'Сверь прошлые расходы.', answer: previousReply,
      requests: [{ input: 800, outcome: 'error' }, { input: 3100, output: 100, cost: '0.01' }],
    },
  ])
  await seedChat(app.pool, { title: archiveTitle, archived: true }, [
    { question: 'Старая сводка.', answer: 'Старая сводка готова.' },
  ])

  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const nav = page.getByRole('navigation', { name: 'Разделы', exact: true })
  const navButton = (name: string) => nav.getByRole('button', { name, exact: true })
  const home = navButton('Главная')
  const chat = page.getByTestId('chat-pane')
  const chatMessages = page.getByTestId('chat-messages')
  const sectionData = page.getByTestId('section-data')
  const expensesTab = sectionData.getByRole('tab', { name: 'Расходы', exact: true })
  const lunch = sectionData.getByTestId('records').getByText('Обед', { exact: true })
  const composer = page.getByTestId('composer')
  const input = page.getByRole('textbox', { name: 'Сообщение', exact: true })
  const chatContext = page.getByTestId('chat-context')
  const replies = page.getByTestId('assistant-message')
  const history = page.getByRole('dialog', { name: 'Прошлые чаты', exact: true })
  const historyItems = history.getByTestId('chat-history-item')
  const settings = button('Настройки')
  const database = db(app.pool)
  const captureThemes = themeScreenshots(page, testInfo.project.name, isMobile)

  async function showChat() {
    if (isMobile && !await chatMessages.isVisible()) await button('Открыть чат').tap()
    await expect(chatMessages).toBeVisible()
  }

  await signIn(page, app)
  await expect(home).toHaveAttribute('aria-current', 'page')
  await expect(sectionData).toBeHidden()
  await expect(chatMessages).toBeHidden()
  if (isMobile) {
    const viewport = page.viewportSize()!
    const navigation = (await nav.boundingBox())!
    expect(navigation.y + navigation.height).toBeLessThan(viewport.height / 4)
    await expect(page.getByRole('navigation', { name: 'Навигация', exact: true })).toHaveCount(0)
    const lastTab = navButton('Техника')
    expect((await lastTab.boundingBox())!.x).toBeGreaterThan(viewport.width)
    await lastTab.scrollIntoViewIfNeeded()
    expect((await lastTab.boundingBox())!.x).toBeLessThan(viewport.width)
    await home.scrollIntoViewIfNeeded()
  }
  await openHomeChat(page)
  await expect(input).toHaveAttribute('placeholder', 'Спросите или настройте…')
  await expect(replies.last()).toContainText(lastMainReply)
  await expect(replies).toHaveCount(2)
  await expect(chatContext).toHaveText(/^103,7\s*тыс\.\s*токенов\s*·\s*\$0,14\s*за чат$/)
  const lastOutcome = replies.last().getByRole('button', { name: 'Ничего не изменено', exact: true })
  await lastOutcome.click()
  await expect(replies.last().getByTestId('outcome-usage')).toHaveText(/^\$0,12\s*·/)
  await lastOutcome.click()
  await captureThemes('chats-main', isMobile ? [chatContext] : [chatContext, home])

  const historyButton = button('Прошлые чаты')
  await historyButton.press('Enter')
  await expect(history).toBeVisible()
  await expect(historyItems).toHaveCount(1)
  await expect(historyItems.first()).toContainText(mainTitle)
  await expect(historyItems.first()).toContainText(/103,7\s*тыс\.\s*токенов/)
  await expect(history).not.toContainText(previousTitle)
  await expect(history).not.toContainText(archiveTitle)
  await page.keyboard.press('Escape')
  await expect(history).toBeHidden()
  await expect(historyButton).toBeFocused()
  await expect(composer.getByText('Чат стал длинным.', { exact: true })).toBeVisible()
  await composer.getByRole('button', { name: 'Начать новый', exact: true }).click()
  await expect(replies).toHaveCount(0)
  await expect(chatContext).toBeHidden()
  await historyButton.click()
  await expect(historyItems).toHaveCount(1)
  await history.getByRole('button', { name: mainTitle, exact: true }).click()
  await expect(history).toBeHidden()
  await expect(replies.last()).toContainText(lastMainReply)

  await input.fill('Черновик на главной')
  if (isMobile) await closeHomeChat(page)
  await navButton('Финансы').press('Enter')
  await expect(navButton('Финансы')).toHaveAttribute('aria-current', 'page')
  await expect(input).toHaveAttribute('placeholder', 'Запишите в «Финансы»…')
  await expensesTab.click()
  await expect(lunch).toBeVisible()
  await expect(input).toHaveValue('')
  if (isMobile) {
    await expect(chatMessages).toBeHidden()
    const original = page.viewportSize()!
    await input.focus()
    try {
      await page.setViewportSize({ width: original.width, height: 500 })
      await expect(input).toBeFocused()
      await expect.poll(() => composer.evaluate((element) => {
        const view = window.visualViewport!
        const { top, bottom } = element.getBoundingClientRect()
        return top >= view.offsetTop && bottom <= view.offsetTop + view.height
      })).toBe(true)
    }
    finally {
      await input.blur()
      await page.setViewportSize(original)
    }
    await captureThemes('chats-section-data', [navButton('Финансы')])
  } else {
    const pane = (await chat.boundingBox())!
    const data = (await sectionData.boundingBox())!
    const navigation = (await nav.boundingBox())!
    expect(pane.width).toBeLessThan(page.viewportSize()!.width)
    expect(pane.x).toBeGreaterThanOrEqual(data.x + data.width - 1)
    expect(data.x).toBeGreaterThanOrEqual(navigation.x + navigation.width - 1)
  }
  await input.fill('Черновик расходов')
  await showChat()
  await expect(replies.last()).toContainText(previousReply)
  await expect(replies).toHaveCount(1)
  await expect(chatContext).toHaveText(/^от 4\s*тыс\.\s*токенов\s*·\s*от \$0,01\s*за чат$/)
  await captureThemes('chats-section-chat', [chatContext])
  await navButton('Спорт').click()
  await expect(input).toHaveValue('')
  await showChat()
  await expect(replies).toHaveCount(0)
  await expect(button('Добавь запись за сегодня')).toBeVisible()
  await navButton('Финансы').click()
  await expect(input).toHaveValue('Черновик расходов')
  await home.click()
  await openHomeChat(page)
  await expect(input).toHaveValue('Черновик на главной')
  await expect(replies.last()).toContainText(lastMainReply)

  await input.fill(structurePhrase)
  await button('Отправить').click()
  await expect(replies.last()).toContainText(structureReply)
  const [structureTurn] = await database.select().from(messages).where(eq(messages.text, structurePhrase))
  expect(structureTurn).toMatchObject({ chatId: mainChatId, status: 'done' })
  const catalog = await describeCatalog({ pool: app.pool })
  expect(catalog.fields.filter(field => field.collectionId === refs.expenses).map(field => field.name))
    .toEqual(['Название', 'Магазин'])
  await expect(replies.last().getByTestId('chat-proposal')).toHaveCount(0)
  const openFinance = replies.last().getByRole('button', { name: 'Открыть «Финансы»', exact: true })
  await captureThemes('chats-open-section', [openFinance])
  if (isMobile) {
    await closeHomeChat(page)
    await navButton('Техника').scrollIntoViewIfNeeded()
    await expect(navButton('Финансы')).not.toBeInViewport()
    await openHomeChat(page)
  }
  await openFinance.press('Enter')
  await expect(navButton('Финансы')).toHaveAttribute('aria-current', 'page')
  await expect(navButton('Финансы')).toBeInViewport({ ratio: 1 })
  await expect(chatMessages).toBeVisible()
  if (isMobile) await expect(sectionData).toHaveAttribute('inert', '')
  else {
    await expensesTab.click()
    await expect(lunch).toBeVisible()
  }
  await expect(replies.last()).toContainText(previousReply)
  await expect(input).toHaveValue('Черновик расходов')

  await captureThemes('chats-history', [historyItems.first().getByText(previousTitle, { exact: true })], {
    open: () => historyButton.click(), dialog: history,
  })
  await historyButton.click()
  await expect(historyItems).toHaveCount(1)
  await expect(historyItems.first()).toContainText(previousTitle)
  await expect(historyItems.first()).toContainText('Вчера')
  await expect(historyItems.first()).toContainText(/от 4\s*тыс\.\s*токенов/)
  await expect(history).not.toContainText(mainTitle)
  await history.getByRole('button', { name: 'Новый чат', exact: true }).click()
  await expect(history).toBeHidden()
  await expect(replies).toHaveCount(0)
  const draftTitle = 'Черновик для нового чата'
  await input.fill(draftTitle)
  await button('Новый чат').click()
  await expect(input).toHaveValue('')
  await button('Новый чат').click()
  await expect(replies).toHaveCount(0)
  expect(await db(app.pool).select({ id: chats.id }).from(chats).where(eq(chats.sectionId, financeId)))
    .toEqual([{ id: previousChatId }])

  if (isMobile) {
    await button('К данным раздела').tap()
    await expect(sectionData).not.toHaveAttribute('inert', '')
    await expect(button('Открыть чат')).toBeFocused()
    await expect(chatMessages).toBeHidden()
    await expensesTab.tap()
    await expect(lunch).toBeVisible()
  }
  await input.fill(financePhrase)
  await button('Отправить').click()
  await expect(replies.last()).toContainText(financeReply)
  await expect(chatMessages).toBeVisible()
  if (isMobile) await expect(sectionData).toHaveAttribute('inert', '')
  const [newTurn] = await db(app.pool).select().from(messages).where(eq(messages.text, financePhrase))
  const newChatId = newTurn!.chatId
  expect(newChatId).not.toBe(previousChatId)
  expect(newChatId).not.toBe(mainChatId)
  const [newChat] = await db(app.pool).select().from(chats).where(eq(chats.id, newChatId))
  expect(newChat).toMatchObject({ sectionId: financeId, archived: false })

  await historyButton.click()
  await expect(historyItems).toHaveCount(2)
  await expect(historyItems.first()).toContainText(newChat!.title)
  const currentMenu = history.getByRole('button', { name: 'Меню чата: ' + newChat!.title, exact: true })
  await currentMenu.click()
  await page.getByRole('menuitem', { name: 'Переименовать чат', exact: true }).click()
  const rename = page.getByRole('dialog', { name: 'Переименовать чат', exact: true })
  const correctedTitle = 'Расходы за месяц'
  const titleInput = rename.getByRole('textbox', { name: 'Название', exact: true })
  await expect(titleInput).toHaveValue(newChat!.title)
  await titleInput.fill(correctedTitle)
  await titleInput.press('Enter')
  await expect(rename).toBeHidden()
  await expect(historyItems.first()).toContainText(correctedTitle)
  await history.getByRole('button', { name: previousTitle, exact: true }).click()
  await expect(history).toBeHidden()
  await expect(replies).toHaveCount(1)
  await expect(replies.last()).toContainText(previousReply)
  await expect(input).toHaveValue('Черновик расходов')

  await historyButton.click()
  const drafts = history.getByTestId('chat-draft-item')
  await expect(drafts).toHaveCount(1)
  await drafts.getByText(draftTitle, { exact: true }).click()
  await expect(history).toBeHidden()
  await expect(replies).toHaveCount(0)
  await expect(input).toHaveValue(draftTitle)
  await historyButton.click()
  await history.getByRole('button', { name: 'Меню чата: ' + correctedTitle, exact: true }).click()
  await page.getByRole('menuitem', { name: 'В архив', exact: true }).click()
  const archive = page.getByRole('dialog', { name: 'Отправить чат в архив?', exact: true })
  await archive.getByRole('button', { name: 'В архив', exact: true }).click()
  await expect(archive).toBeHidden()
  await expect(historyItems).toHaveCount(1)
  await expect(historyItems.first()).toContainText(previousTitle)
  const [archived] = await db(app.pool).select().from(chats).where(eq(chats.id, newChatId))
  expect(archived).toMatchObject({ title: correctedTitle, archived: true })
  await page.keyboard.press('Escape')
  await expect(history).toBeHidden()

  await home.click()
  await openHomeChat(page)
  await input.fill('Свой черновик на главной')
  if (isMobile) await closeHomeChat(page)
  await navButton('Финансы').click()
  await showChat()
  await input.fill(mainTransitionPhrase)
  await button('Отправить').click()
  const wrongSection = replies.last()
  await expect(wrongSection).toContainText('Это не про «Финансы».')
  const toHome = wrongSection.getByRole('button', { name: 'На главную', exact: true })
  if (isMobile) {
    await navButton('Техника').scrollIntoViewIfNeeded()
    await expect(home).not.toBeInViewport()
  }
  await toHome.press('Enter')
  if (isMobile) await closeHomeChat(page)
  await expect(home).toHaveAttribute('aria-current', 'page')
  await expect(home).toBeInViewport({ ratio: 1 })
  await openHomeChat(page)
  await expect(input).toHaveValue('Свой черновик на главной')
  await input.fill('')
  if (isMobile) await closeHomeChat(page)
  await navButton('Финансы').click()
  await showChat()
  await toHome.click()
  if (isMobile) await closeHomeChat(page)
  await expect(home).toHaveAttribute('aria-current', 'page')
  await openHomeChat(page)
  await expect(input).toHaveAttribute('placeholder', 'Спросите или настройте…')
  await expect(input).toHaveValue(mainTransitionPhrase)
  expect(await database.select().from(messages).where(eq(messages.text, mainTransitionPhrase)))
    .toMatchObject([{ role: 'user' }])

  if (isMobile) await closeHomeChat(page)
  await home.click()
  const journal = page.getByRole('dialog', { name: 'Журнал', exact: true })
  const areas = ([[structurePhrase, 'Главная'], [financePhrase, 'Финансы']] as const).map(([phrase, scope]) => {
    const entry = journal.getByTestId('journal-entry').filter({ has: page.getByText(phrase, { exact: true }) })
    return { area: entry.getByTestId('journal-section'), scope }
  })
  await captureThemes('chats-journal', areas.map(({ area }) => area), {
    dialog: journal,
    async open() {
      await settings.click()
      await page.getByRole('menuitem', { name: 'Журнал', exact: true }).click()
      for (const { area, scope } of areas) await expect(area).toHaveText(scope)
    },
  })
})

test('предложения на главной отправляют части в чаты разделов только после подтверждения', async ({ app, page, isMobile }, testInfo) => {
  const { pool, origin } = app
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Финансы', ref: 'finance' },
    { op: 'createCollection', sectionId: '$finance', name: 'Расходы', ref: 'expenses' },
    { op: 'addField', collectionId: '$expenses', name: 'Название', type: 'text', ref: 'title' },
    { op: 'setTitleField', collectionId: '$expenses', fieldId: '$title' },
    { op: 'addField', collectionId: '$expenses', name: 'Сумма', type: 'money', ref: 'amount' },
    { op: 'createSection', name: 'Спорт', ref: 'sport' },
    { op: 'createCollection', sectionId: '$sport', name: 'Тренировки', ref: 'workouts' },
    { op: 'addField', collectionId: '$workouts', name: 'Жим', type: 'decimal', unit: 'кг', ref: 'weight' },
    { op: 'addField', collectionId: '$workouts', name: 'Повторы', type: 'integer', ref: 'reps' },
  ], { pool, clientId: randomUUID(), source: 'Тест предложений с главной' })
  const olderTitle = 'Расходы за прошлый месяц'
  const financeTitle = 'Текущие расходы'
  const sportTitle = 'Тренировки за неделю'
  const earlier = new Date(Date.now() - 86_400_000)
  await seedChat(pool, { sectionId: refs.finance, title: olderTitle, createdAt: earlier, updatedAt: earlier }, [
    { question: 'Подведи старые итоги.', answer: 'Старые итоги готовы.' },
  ])
  const financeChat = await seedChat(pool, { sectionId: refs.finance, title: financeTitle }, [
    { question: 'Подведи итоги недели.', answer: 'Итоги готовы.' },
  ])
  const sportChat = await seedChat(pool, { sectionId: refs.sport, title: sportTitle }, [
    { question: 'Сколько было тренировок?', answer: 'Тренировок ещё нет.' },
  ])

  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const nav = page.getByRole('navigation', { name: 'Разделы', exact: true })
  const navButton = (name: string) => nav.getByRole('button', { name, exact: true })
  const home = navButton('Главная')
  const input = page.getByRole('textbox', { name: 'Сообщение', exact: true })
  const title = page.getByTestId('chat-title')
  const questions = page.getByTestId('user-message')
  const proposals = page.getByTestId('chat-proposal')
  const database = db(pool)
  const captureThemes = themeScreenshots(page, testInfo.project.name, isMobile)

  async function say(phrase: string) {
    await openHomeChat(page)
    await input.fill(phrase)
    await page.getByTestId('composer').getByRole('button', { name: 'Отправить', exact: true }).click()
  }

  const submitted = (text: string) => database.select().from(messages).where(eq(messages.text, text))

  await signIn(page, app)
  await navButton('Финансы').click()
  if (isMobile) await button('Открыть чат').tap()
  await expect(title).toHaveText(financeTitle)
  await button('Прошлые чаты').click()
  await page.getByRole('dialog', { name: 'Прошлые чаты', exact: true })
    .getByRole('button', { name: olderTitle, exact: true }).click()
  await expect(title).toHaveText(olderTitle)
  await home.click()

  await test.step('Обед и жим идут в последние чаты после одного подтверждения', async () => {
    await say(mixedPhrase)
    const proposal = proposals.first()
    const parts = proposal.getByTestId('chat-proposal-part')
    const finance = parts.filter({ hasText: 'Финансы:' })
    const sport = parts.filter({ hasText: 'Спорт:' })
    const send = proposal.getByRole('button', { name: 'Отправить', exact: true })
    await expect(parts).toHaveCount(2)
    await expect(finance).toHaveText('Финансы: ' + financeDraft)
    await expect(sport).toHaveText('Спорт: ' + sportDraft)
    await expect(send).toHaveCount(1)
    await expect(send).toBeEnabled()
    await expect(proposal.getByRole('button', { name: 'Открыть', exact: true })).toHaveCount(0)

    const [mainTurn] = await submitted(mixedPhrase)
    expect(mainTurn).toMatchObject({ status: 'done' })
    const feed = await page.request.get(origin + '/api/messages', { params: { chatId: mainTurn!.chatId } })
    expect(feed.ok()).toBe(true)
    const { items } = await feed.json() as MessagePage
    const suggestion = items.find(item => item.replyTo === mainTurn!.id)?.proposal
    expect(suggestion).toMatchObject({ parts: [
      { sectionId: refs.finance, draft: financeDraft, status: 'pending' },
      { sectionId: refs.sport, draft: sportDraft, status: 'pending' },
    ] })
    expect(await database.select().from(changeGroups).where(eq(changeGroups.messageId, mainTurn!.id))).toHaveLength(0)
    expect(await submitted(financeDraft)).toHaveLength(0)
    expect(await submitted(sportDraft)).toHaveLength(0)
    for (const collectionId of [refs.expenses!, refs.workouts!]) {
      expect((await runQuery({ collectionId }, { pool })).rows).toHaveLength(0)
    }
    await captureThemes('chats-proposal')

    const response = page.waitForResponse(item =>
      item.url() === origin + '/api/proposals/confirm' && item.request().method() === 'POST',
    )
    if (isMobile) await send.tap()
    else await send.press('Enter')
    const confirmation = await response
    expect(confirmation.request().postDataJSON()).toEqual({ proposalId: suggestion!.id })
    expect(await confirmation.json()).toEqual({ ok: true })
    if (isMobile) await closeHomeChat(page)
    await expect(home).toHaveAttribute('aria-current', 'page')
    await openHomeChat(page)
    await expect(page.getByTestId('section-data')).toBeHidden()
    await expect(input).toHaveValue('')
    await expect(send).toHaveCount(0)
    await expect(finance).toContainText(/Финансы:\s*добавлена 1 запись/i)
    await expect(sport).toContainText(/Спорт:\s*добавлена 1 запись/i)
    expect(await submitted(financeDraft)).toMatchObject([{ chatId: financeChat, role: 'user', status: 'done' }])
    expect(await submitted(sportDraft)).toMatchObject([{ chatId: sportChat, role: 'user', status: 'done' }])
    const expenses = await runQuery({
      collectionId: refs.expenses!, select: [{ key: 'amount', field: { fieldId: refs.amount } }],
    }, { pool })
    expect(expenses.rows).toMatchObject([{ amount: { amount: '450', currency: 'RUB' } }])
    const workouts = await runQuery({
      collectionId: refs.workouts!,
      select: [{ key: 'weight', field: { fieldId: refs.weight } }, { key: 'reps', field: { fieldId: refs.reps } }],
    }, { pool })
    expect(workouts.rows).toMatchObject([{ weight: '80', reps: 5 }])
    await captureThemes('chats-proposal-sent')

    await finance.getByRole('button', { name: 'Открыть', exact: true }).click()
    await expect(navButton('Финансы')).toHaveAttribute('aria-current', 'page')
    await expect(navButton('Финансы')).toBeInViewport({ ratio: 1 })
    await expect(title).toHaveText(financeTitle)
    await expect(questions.last()).toHaveText(financeDraft)
    await expect(input).toHaveValue('')
    if (isMobile) await expect(page.getByTestId('section-data')).toHaveAttribute('inert', '')
    await home.click()
    await openHomeChat(page)
    await sport.getByRole('button', { name: 'Открыть', exact: true }).click()
    await expect(navButton('Спорт')).toHaveAttribute('aria-current', 'page')
    await expect(title).toHaveText(sportTitle)
    await expect(questions.last()).toHaveText(sportDraft)
    await expect(input).toHaveValue('')
    await home.click()
  })

  await test.step('Повтор заменяет неотправленное предложение, а «ага» отправляет одну запись', async () => {
    await say(newSectionPhrase)
    await expect(proposals).toHaveCount(2)
    const [setup] = await submitted(newSectionPhrase)
    if (!setup) throw new Error('Нет сообщения о настройке раздела «Сон»')
    const original = proposals.nth(1)
    await expect(original.getByTestId('chat-proposal-part')).toHaveText('Сон: ' + newSectionDraft)
    await expect(original.getByRole('button', { name: 'Отправить', exact: true })).toBeEnabled()
    if (isMobile) await closeHomeChat(page)
    await expect(navButton('Сон')).toBeVisible()
    await openHomeChat(page)
    const catalog = await describeCatalog({ pool })
    const nights = catalog.collections.find(collection => collection.name === 'Ночи')
    const bedtime = catalog.fields.find(field => field.collectionId === nights?.id && field.name === 'Отбой')
    if (!nights || !bedtime) throw new Error('В разделе «Сон» нет таблицы ночей или времени отбоя')
    const query = { collectionId: nights.id, select: [{ key: 'bedtime', field: { fieldId: bedtime.id } }] }
    expect((await runQuery(query, { pool })).rows).toHaveLength(0)
    expect(await submitted(newSectionDraft)).toHaveLength(0)

    const proposalReplies = page.getByTestId('assistant-message').filter({ has: page.getByTestId('chat-proposal') })
    const latestReply = proposalReplies.nth(2)
    const latest = latestReply.getByTestId('chat-proposal')
    const part = latest.getByTestId('chat-proposal-part')
    const latestSend = latest.getByRole('button', { name: 'Отправить', exact: true })
    const unchanged = 'Ничего не изменено'

    async function expectReplacement() {
      await expect(proposals).toHaveCount(3)
      await expect(original).toBeVisible()
      await expect(original).toContainText('Заменено', { useInnerText: true })
      await expect(original.getByRole('button', { name: 'Отправить', exact: true })).toHaveCount(0)
      await expect(part).toHaveText('Сон: ' + newSectionDraft)
      await expect(latestSend).toBeVisible()
      await expect(latestSend).toBeEnabled()
      await expect(latestReply.getByText(unchanged, { exact: true })).toHaveCount(0)
    }

    await say(newSectionPhrase)
    await expectReplacement()
    const repeated = (await submitted(newSectionPhrase)).find(message => message.id !== setup.id)
    if (!repeated) throw new Error('Нет повторного сообщения о записи сна')
    expect(repeated).toMatchObject({ chatId: setup.chatId, role: 'user', status: 'done' })
    await page.reload()
    await openHomeChat(page)
    await expectReplacement()
    expect(await submitted(newSectionDraft)).toHaveLength(0)

    await say('ага')
    await expect(questions.last()).toHaveText('ага')
    await expect(part).toContainText(/Сон:\s*добавлена 1 запись/i)
    await page.reload()
    await openHomeChat(page)
    const sentReply = page.getByTestId('assistant-message').filter({ has: page.getByText('Отправлено.', { exact: true }) })
    await expect(sentReply.getByText('Отправлено.', { exact: true })).toBeVisible()
    await expect(part).toContainText(/Сон:\s*добавлена 1 запись/i)
    await expect(sentReply.getByText(unchanged, { exact: true })).toHaveCount(0)
    await expect(latestReply.getByText(unchanged, { exact: true })).toHaveCount(0)
    await expect(latestSend).toHaveCount(0)
    await expect(proposals).toHaveCount(3)
    if (isMobile) await closeHomeChat(page)
    await expect(home).toHaveAttribute('aria-current', 'page')
    await openHomeChat(page)
    await expect(page.getByTestId('section-data')).toBeHidden()
    const feed = await page.request.get(origin + '/api/messages', { params: { chatId: setup.chatId } })
    expect(feed.ok()).toBe(true)
    const { items } = await feed.json() as MessagePage
    const parts = items.find(item => item.replyTo === repeated.id)?.proposal?.parts
    expect(parts).toMatchObject([{ sectionId: nights.sectionId, name: 'Сон', draft: newSectionDraft, status: 'done' }])
    const delivered = await submitted(newSectionDraft)
    expect(delivered).toHaveLength(1)
    expect(delivered[0]).toMatchObject({ chatId: parts?.[0]?.chatId, role: 'user', status: 'done' })
    expect((await runQuery(query, { pool })).rows).toMatchObject([{ bedtime: '23:40' }])
    await part.getByRole('button', { name: 'Открыть', exact: true }).click()
    await expect(navButton('Сон')).toHaveAttribute('aria-current', 'page')
    await expect(questions.last()).toHaveText(newSectionDraft)
    await expect(input).toHaveValue('')
  })
})

test('новый ход можно отправить в другой чат, пока первый ждёт ответа', async ({ app, page, isMobile }) => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Спорт', ref: 'sport' },
  ], { pool: app.pool, clientId: randomUUID(), source: 'Тест параллельных чатов' })
  const mainChatId = await seedChat(app.pool, { title: 'Общие записи' }, [
    { question: 'Есть общие записи?', answer: 'Общие записи есть.' },
  ])
  const sportChatId = await seedChat(app.pool, { title: 'Тренировки', sectionId: refs.sport }, [
    { question: 'Есть спортивные записи?', answer: 'Спортивные записи есть.' },
  ])
  const nav = page.getByRole('navigation', { name: 'Разделы', exact: true })
  const home = nav.getByRole('button', { name: 'Главная', exact: true })
  const sport = nav.getByRole('button', { name: 'Спорт', exact: true })
  const input = page.getByRole('textbox', { name: 'Сообщение', exact: true })
  const send = page.getByRole('button', { name: 'Отправить', exact: true })
  const questions = page.getByTestId('user-message')
  const replies = page.getByTestId('assistant-message')
  const database = db(app.pool)
  const updates: ChatEvent[] = []

  async function readTurn(phrase: string) {
    const [user] = await database.select().from(messages).where(eq(messages.text, phrase))
    if (!user) throw new Error('В БД нет сообщения ' + phrase)
    const [reply] = await database.select().from(messages).where(eq(messages.replyTo, user.id))
    return { user, reply }
  }

  await signIn(page, app)
  await expect(home).toHaveAttribute('aria-current', 'page')
  await openHomeChat(page)
  await expect(replies.last()).toContainText('Общие записи есть.')
  await expect(page.getByTestId('chat-context')).toHaveCount(0)
  await page.exposeFunction('recordChatUpdate', (event: ChatEvent) => { updates.push(event) })
  await page.evaluate(() => new Promise<void>((ready) => {
    const stream = new EventSource('/api/events')
    stream.addEventListener('ready', () => ready(), { once: true })
    for (const type of ['accepted', 'done']) {
      stream.addEventListener(type, (event) => {
        const browser = window as typeof window & { recordChatUpdate: (update: ChatEvent) => Promise<void> }
        void browser.recordChatUpdate(JSON.parse((event as MessageEvent).data))
      })
    }
    window.addEventListener('pagehide', () => stream.close(), { once: true })
  }))
  await input.fill(heldPhrase)
  await send.click()
  await app.draft
  try {
    await expect(questions.last()).toContainText(heldPhrase)
    await expect(replies.last()).not.toContainText(heldReply)
    expect((await readTurn(heldPhrase)).reply).toMatchObject({ chatId: mainChatId, status: 'processing' })

    await closeHomeChat(page)
    await expect(page.getByTestId('composer').getByRole('status')).toHaveText('Ассистент отвечает…')
    await sport.click()
    if (isMobile) await page.getByRole('button', { name: 'Открыть чат', exact: true }).tap()
    await expect(replies.last()).toContainText('Спортивные записи есть.')
    await input.fill(parallelPhrase)
    await expect(send).toBeEnabled()
    await send.click()
    await expect(questions.last()).toContainText(parallelPhrase)
    await expect(questions.filter({ hasText: heldPhrase })).toHaveCount(0)
    expect((await readTurn(parallelPhrase)).reply).toMatchObject({ chatId: sportChatId, status: 'processing' })
    expect((await readTurn(heldPhrase)).reply?.status).toBe('processing')
    await expect.poll(() => updates).toMatchObject([
      { type: 'accepted', chatId: mainChatId },
      { type: 'accepted', chatId: sportChatId },
    ])
  }
  finally {
    await app.completeResponse()
  }
  await expect.poll(async () => (await readTurn(heldPhrase)).reply?.status).toBe('done')
  await expect.poll(() => updates.filter(update => update.type === 'done')).toMatchObject([
    { type: 'done', chatId: mainChatId, text: heldReply },
    { type: 'done', chatId: sportChatId, text: parallelReply },
  ])
  await expect(replies).toHaveCount(2)
  await expect(replies.last()).toContainText(parallelReply)
  await home.click()
  await expect(page.getByTestId('chat-messages')).toBeHidden()
  await openHomeChat(page)
  await expect(questions).toHaveCount(2)
  await expect(questions.last()).toContainText(heldPhrase)
  await expect(replies).toHaveCount(2)
  await expect(replies.last()).toContainText(heldReply)
  await expect(replies.last()).not.toContainText(parallelReply)
})
