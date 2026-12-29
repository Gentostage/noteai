import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import type { Pool } from 'pg'
import { db } from '../server/db'
import { chats, messages, modelRequests } from '../server/db/schema'
import { applyPlan } from '../server/engine'
import {
  financeDraft, financePhrase, financeReply, heldPhrase, heldReply, mainTransitionPhrase,
  mixedPhrase, newSectionDraft, newSectionPhrase, parallelPhrase, parallelReply,
  sportDraft, structurePhrase, structureReply,
} from './chat-scenario'
import { closeChat, expect, openApp, openChat, openJournal, openSection, test } from './server'

type Usage = Pick<typeof modelRequests.$inferInsert, 'input' | 'cached' | 'output' | 'cost' | 'outcome'>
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
        outcome: 'success' as const, cached: 0, ...usage, messageId: userId, model: 'gpt-6.1-terra', durationMs: 200,
        startedAt: new Date(start + 200 * index),
      })))
    }
  }
}

function chatControls(page: Page) {
  const chat = page.getByTestId('chat-pane')
  const composer = chat.getByTestId('composer')
  const input = chat.getByRole('textbox', { name: 'Сообщение', exact: true })
  const send = composer.getByRole('button', { name: 'Отправить', exact: true })

  async function say(phrase: string) {
    await input.fill(phrase)
    await send.click()
  }

  return {
    chat, composer, input, send, say,
    questions: chat.getByTestId('user-message'),
    replies: chat.getByTestId('assistant-message'),
    title: chat.getByTestId('chat-title'),
    historyButton: chat.getByRole('button', { name: 'Прошлые чаты', exact: true }),
    history: page.getByRole('dialog', { name: 'Прошлые чаты', exact: true }),
    newChat: chat.getByRole('button', { name: 'Новый чат', exact: true }),
  }
}

test('Контекст и расход чата открываются рядом с заголовком и обновляются после ответа', async ({ app, page, isMobile }) => {
  await seedChat(app.pool, { title: 'Подготовка к выставке', updatedAt: new Date(Date.now() - 60_000) }, [{
    question: 'Когда начнём собирать стенды?', answer: 'Монтаж запланирован на четверг, в 11:00.',
    requests: [
      { input: 430_000, cached: 410_000, output: 1000, cost: '0.11' },
      { input: 310_000, cached: 164_000, output: 500, cost: '0.10' },
      { input: 20_000, cached: 16_000, output: 500, cost: '0.06' },
    ],
  }])
  await openApp(page, app)
  await openChat(page)
  const { chat, title, input, say, replies } = chatControls(page)
  const button = chat.getByRole('button', { name: /^Контекст .*за чат/ })
  const details = page.getByRole('dialog', { name: /Контекст/ })
  const values = details.getByRole('definition')
  await expect(button).toHaveText('Контекст 20 тыс. · $0,27 за чат')
  if (isMobile) {
    // Видимая часть экрана сдвинута над клавиатурой, как в мобильном чате.
    await input.focus()
    await page.evaluate(() => {
      const viewport = window.visualViewport!
      Object.defineProperty(viewport, 'offsetTop', { configurable: true, value: 100 })
      Object.defineProperty(viewport, 'height', { configurable: true, value: 360 })
      viewport.dispatchEvent(new Event('resize'))
    })
    await button.tap()
    await expect.poll(() => details.evaluate((node) => {
      const viewport = window.visualViewport!
      const box = node.getBoundingClientRect()
      return box.top >= viewport.offsetTop && box.bottom <= viewport.offsetTop + viewport.height
    })).toBe(true)
    await page.evaluate(() => {
      const viewport = window.visualViewport!
      Reflect.deleteProperty(viewport, 'offsetTop')
      Reflect.deleteProperty(viewport, 'height')
      viewport.dispatchEvent(new Event('resize'))
    })
  }
  else await button.click()
  await expect(details.getByRole('term')).toHaveText([
    'Контекст сейчас', 'Новых токенов за чат', 'Повторно из кеша', 'Стоимость',
  ])
  await expect(values).toHaveText(['20 тыс.', '172 тыс.', '590 тыс.', '$0,27'])
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme })
    await expect.poll(() => page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(colorScheme === 'dark')
    await expect(details).toBeInViewport({ ratio: 1 })
    await page.screenshot({ path: test.info().outputPath('context-' + colorScheme + '.png'), animations: 'disabled' })
  }
  await page.keyboard.press('Escape')
  await expect(details).toBeHidden()
  await expect(button).toBeFocused()
  await button.press('Enter')
  await expect(details).toBeVisible()
  if (isMobile) await title.tap()
  else await title.click()
  await expect(details).toBeHidden()
  await expect(button).toBeFocused()

  await say(heldPhrase)
  await app.draft
  try {
    await button.click()
    await expect(details).toBeVisible()
  }
  finally { await app.completeResponse() }
  await expect(replies.last()).toContainText(heldReply)
  await expect(button).toHaveText('Контекст 10 тыс. · $0,28 за чат')
  await expect(values).toHaveText(['10 тыс.', '174,5 тыс.', '598 тыс.', '$0,28'])
})

test('Главная и чаты разделов: контекст, черновики, история и переходы по ответам', async ({ app, page, isMobile }) => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Финансы', ref: 'finance' },
    { op: 'createCollection', sectionId: '$finance', name: 'Расходы', ref: 'expenses' },
    { op: 'addField', collectionId: '$expenses', name: 'Название', type: 'text', ref: 'title' },
    { op: 'setTitleField', collectionId: '$expenses', fieldId: '$title' },
    { op: 'createRecord', collectionId: '$expenses', values: { $title: 'Обед' } },
    { op: 'createSection', name: 'Спорт' },
  ], { pool: app.pool, clientId: randomUUID(), source: 'Тест чатов' })
  const mainTitle = 'Сводка и заметки'
  const previousTitle = 'Прошлые расходы'
  const lastMainReply = 'Заметки сверены.'
  const previousReply = 'Прошлые расходы сверены.'
  const archiveTitle = 'Архивная сводка'
  const yesterday = new Date(Date.now() - 86_400_000)
  await seedChat(app.pool, { title: mainTitle }, [
    { question: 'Подготовь сводку.', answer: 'Сводка готова.', requests: [{ input: 1900, output: 100, cost: '0.02' }] },
    {
      question: 'Сверь заметки.', answer: lastMainReply, needsNewChat: true,
      requests: [{ input: 8700, output: 300, cost: '0.05' }, { input: 92000, output: 700, cost: '0.07' }],
    },
  ])
  await seedChat(app.pool, {
    title: previousTitle, sectionId: refs.finance, createdAt: yesterday, updatedAt: yesterday,
  }, [
    {
      question: 'Сверь прошлые расходы.', answer: previousReply,
      requests: [{ input: 800, outcome: 'error' }, { input: 3100, output: 100, cost: '0.01' }],
    },
  ])
  await seedChat(app.pool, { title: archiveTitle, archived: true }, [
    { question: 'Старая сводка.', answer: 'Старая сводка готова.' },
  ])

  const { chat, composer, input, say, replies, title, history, historyButton, newChat } = chatControls(page)
  const chatContext = chat.getByTestId('chat-context')
  const historyItems = history.getByTestId('chat-history-item')
  const sectionData = page.getByTestId('section-data')
  const expensesTab = sectionData.getByRole('tab', { name: 'Расходы', exact: true })
  const lunch = sectionData.getByTestId('records').getByText('Обед', { exact: true })

  async function switchSection(name: string) {
    if (isMobile) await closeChat(page)
    await openSection(page, name)
  }

  await openApp(page, app)
  await openChat(page)
  await expect(input).toHaveAttribute('placeholder', 'Спросите или настройте…')
  await expect(replies.last()).toContainText(lastMainReply)
  await expect(replies).toHaveCount(2)
  await expect(chatContext).toHaveText('Контекст 92 тыс. · $0,14 за чат')
  const lastOutcome = replies.last().getByRole('button', { name: 'Ничего не изменено', exact: true })
  await lastOutcome.click()
  await expect(replies.last().getByTestId('outcome-usage')).toHaveText(/^\$0,12\s*·/)
  await lastOutcome.click()

  await historyButton.press('Enter')
  await expect(historyItems).toHaveCount(1)
  await expect(historyItems.first()).toContainText(mainTitle)
  await expect(historyItems.first()).toContainText('Контекст 92 тыс.')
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
  await history.getByRole('button', { name: mainTitle, exact: true }).click()
  await expect(history).toBeHidden()
  await expect(replies.last()).toContainText(lastMainReply)

  await input.fill('Черновик на главной')
  await switchSection('Финансы')
  await expensesTab.click()
  await expect(lunch).toBeVisible()
  await openChat(page)
  await expect(input).toHaveAttribute('placeholder', 'Запишите в «Финансы»…')
  await expect(input).toHaveValue('')
  await input.fill('Черновик расходов')
  await expect(replies.last()).toContainText(previousReply)
  await expect(chatContext).toHaveText('Контекст 3,1 тыс. · от $0,01 за чат')
  await chatContext.click()
  await expect(page.getByRole('dialog', { name: /Контекст/ }).getByRole('definition'))
    .toHaveText(['3,1 тыс.', 'от 4 тыс.', '0', 'от $0,01'])
  await page.keyboard.press('Escape')
  await expect(chatContext).toBeFocused()
  await switchSection('Спорт')
  await openChat(page)
  await expect(input).toHaveValue('')
  await expect(replies).toHaveCount(0)
  await expect(chat.getByRole('button', { name: 'Добавь запись за сегодня', exact: true })).toBeVisible()
  await switchSection('Главная')
  await openChat(page)
  await expect(input).toHaveValue('Черновик на главной')
  await expect(replies.last()).toContainText(lastMainReply)

  await say(structurePhrase)
  await expect(replies.last()).toContainText(structureReply)
  await expect(replies.last().getByTestId('chat-proposal')).toHaveCount(0)
  await replies.last().getByRole('button', { name: 'Открыть «Финансы»', exact: true }).press('Enter')
  await expect(title).toHaveText(previousTitle)
  await expect(input).toHaveValue('Черновик расходов')
  await expect(replies.last()).toContainText(previousReply)
  if (isMobile) {
    await closeChat(page)
    await expect(chat.getByTestId('chat-messages')).toBeHidden()
  }
  await expensesTab.click()
  await expect(lunch).toBeVisible()
  const record = page.getByRole('dialog', { name: 'Изменить запись', exact: true })
  // Открытая карточка не меняет столбцы на ходу. Новый виден при следующем открытии.
  await expect(async () => {
    await lunch.click()
    await expect(record).toBeVisible()
    const added = await record.getByLabel('Магазин', { exact: true }).isVisible()
    await record.getByRole('button', { name: 'Закрыть', exact: true }).click()
    await expect(record).toBeHidden()
    expect(added).toBe(true)
  }).toPass({ timeout: 10_000 })
  await openChat(page)

  await historyButton.click()
  await expect(historyItems).toHaveCount(1)
  await expect(historyItems.first()).toContainText(previousTitle)
  await expect(historyItems.first()).toContainText('Вчера')
  await expect(historyItems.first()).toContainText('Контекст 3,1 тыс.')
  await history.getByRole('button', { name: 'Новый чат', exact: true }).click()
  await expect(history).toBeHidden()
  await expect(replies).toHaveCount(0)
  const draftTitle = 'Черновик для нового чата'
  await input.fill(draftTitle)
  await newChat.click()
  await expect(input).toHaveValue('')
  await say(financePhrase)
  await expect(replies.last()).toContainText(financeReply)
  const newTitle = await title.innerText()
  expect(newTitle).not.toBe(previousTitle)
  await historyButton.click()
  await expect(historyItems).toHaveCount(2)
  await history.getByRole('button', { name: 'Меню чата: ' + newTitle, exact: true }).click()
  await page.getByRole('menuitem', { name: 'Переименовать чат', exact: true }).click()
  const rename = page.getByRole('dialog', { name: 'Переименовать чат', exact: true })
  const correctedTitle = 'Расходы за месяц'
  const titleInput = rename.getByRole('textbox', { name: 'Название', exact: true })
  await expect(titleInput).toHaveValue(newTitle)
  await titleInput.fill(correctedTitle)
  await titleInput.press('Enter')
  await expect(rename).toBeHidden()
  await expect(historyItems.first()).toContainText(correctedTitle)
  await history.getByRole('button', { name: previousTitle, exact: true }).click()
  await expect(history).toBeHidden()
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
  await page.keyboard.press('Escape')
  await expect(history).toBeHidden()

  await switchSection('Главная')
  await openChat(page)
  await input.fill('Свой черновик на главной')
  await switchSection('Финансы')
  await openChat(page)
  await say(mainTransitionPhrase)
  const wrongSection = replies.last()
  await expect(wrongSection).toContainText('Это не про «Финансы».')
  const toHome = wrongSection.getByRole('button', { name: 'На главную', exact: true })
  await toHome.press('Enter')
  await expect(title).toHaveText(mainTitle)
  await expect(input).toHaveValue('Свой черновик на главной')
  await input.fill('')
  await switchSection('Финансы')
  await openChat(page)
  await toHome.click()
  await expect(title).toHaveText(mainTitle)
  await expect(input).toHaveValue(mainTransitionPhrase)
  await expect(chat.getByTestId('user-message').filter({ hasText: mainTransitionPhrase })).toHaveCount(0)

  if (isMobile) await closeChat(page)
  await openJournal(page)
  const journal = page.getByRole('dialog', { name: 'Журнал', exact: true })
  const entries = journal.getByTestId('journal-entry')
  await expect(entries.filter({ hasText: structurePhrase }).getByTestId('journal-section')).toHaveText('Главная')
  await expect(entries.filter({ hasText: financePhrase }).getByTestId('journal-section')).toHaveText('Финансы')
})

test('Главная отправляет предложения в последние чаты разделов после подтверждения', async ({ app, page, isMobile }) => {
  const { pool, origin } = app
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Финансы', ref: 'finance' },
    { op: 'createCollection', sectionId: '$finance', name: 'Расходы', ref: 'expenses' },
    { op: 'addField', collectionId: '$expenses', name: 'Название', type: 'text', ref: 'title' },
    { op: 'setTitleField', collectionId: '$expenses', fieldId: '$title' },
    { op: 'addField', collectionId: '$expenses', name: 'Сумма', type: 'money' },
    { op: 'createSection', name: 'Спорт', ref: 'sport' },
    { op: 'createCollection', sectionId: '$sport', name: 'Тренировки', ref: 'workouts' },
    { op: 'addField', collectionId: '$workouts', name: 'Жим', type: 'decimal', unit: 'кг' },
    { op: 'addField', collectionId: '$workouts', name: 'Повторы', type: 'integer' },
  ], { pool, clientId: randomUUID(), source: 'Тест предложений с Главной' })
  const olderTitle = 'Расходы за прошлый месяц'
  const financeTitle = 'Текущие расходы'
  const sportTitle = 'Тренировки за неделю'
  const earlier = new Date(Date.now() - 86_400_000)
  await seedChat(pool, { sectionId: refs.finance, title: olderTitle, createdAt: earlier, updatedAt: earlier }, [
    { question: 'Подведи старые итоги.', answer: 'Старые итоги готовы.' },
  ])
  await seedChat(pool, { sectionId: refs.finance, title: financeTitle }, [
    { question: 'Подведи итоги недели.', answer: 'Итоги готовы.' },
  ])
  await seedChat(pool, { sectionId: refs.sport, title: sportTitle }, [
    { question: 'Сколько было тренировок?', answer: 'Тренировок ещё нет.' },
  ])

  const { chat, say, input, title, questions, replies, historyButton, history } = chatControls(page)
  const proposals = chat.getByTestId('chat-proposal')
  const database = db(pool)

  async function returnHome() {
    if (isMobile) await closeChat(page)
    await openSection(page, 'Главная')
    await openChat(page)
  }

  await openApp(page, app)
  await openSection(page, 'Финансы')
  await openChat(page)
  await expect(title).toHaveText(financeTitle)
  await historyButton.click()
  await history.getByRole('button', { name: olderTitle, exact: true }).click()
  await expect(title).toHaveText(olderTitle)
  await returnHome()

  await test.step('Обед и жим отправляются по кнопке одной карточки', async () => {
    await say(mixedPhrase)
    const proposal = proposals.first()
    const parts = proposal.getByTestId('chat-proposal-part')
    const finance = parts.filter({ hasText: 'Финансы:' })
    const sport = parts.filter({ hasText: 'Спорт:' })
    const send = proposal.getByRole('button', { name: 'Отправить', exact: true })
    await expect(parts).toHaveCount(2)
    await expect(finance).toHaveText('Финансы: ' + financeDraft)
    await expect(sport).toHaveText('Спорт: ' + sportDraft)
    await expect(send).toBeEnabled()
    await expect(proposal.getByRole('button', { name: 'Открыть', exact: true })).toHaveCount(0)
    const submitted = await database.select({ text: messages.text }).from(messages)
    expect(submitted).not.toEqual(expect.arrayContaining([{ text: financeDraft }]))
    expect(submitted).not.toEqual(expect.arrayContaining([{ text: sportDraft }]))

    const response = page.waitForResponse(item =>
      item.url() === origin + '/api/proposals/confirm' && item.request().method() === 'POST',
    )
    if (isMobile) await send.tap()
    else await send.press('Enter')
    expect((await response).ok()).toBe(true)
    await expect(page.getByTestId('section-data')).toBeHidden()
    await expect(input).toHaveValue('')
    await expect(send).toHaveCount(0)
    await expect(finance).toContainText(/Финансы:\s*добавлена 1 запись/i)
    await expect(sport).toContainText(/Спорт:\s*добавлена 1 запись/i)

    await finance.getByRole('button', { name: 'Открыть', exact: true }).click()
    await expect(title).toHaveText(financeTitle)
    await expect(questions.last()).toHaveText(financeDraft)
    await expect(replies.last()).toContainText('Записал обед за 450 ₽.')
    await expect(input).toHaveValue('')
    await returnHome()
    await sport.getByRole('button', { name: 'Открыть', exact: true }).click()
    await expect(title).toHaveText(sportTitle)
    await expect(questions.last()).toHaveText(sportDraft)
    await expect(replies.last()).toContainText('Записал жим 80 кг на 5 раз.')
    await expect(input).toHaveValue('')
    await returnHome()
  })

  await test.step('Повтор заменяет неотправленную карточку, «ага» отправляет одну запись', async () => {
    await say(newSectionPhrase)
    await expect(proposals).toHaveCount(2)
    const original = proposals.nth(1)
    await expect(original.getByTestId('chat-proposal-part')).toHaveText('Сон: ' + newSectionDraft)
    await expect(original.getByRole('button', { name: 'Отправить', exact: true })).toBeEnabled()
    await expect(replies.last()).not.toContainText('Записал отбой')

    await say(newSectionPhrase)
    const latest = proposals.nth(2)
    const part = latest.getByTestId('chat-proposal-part')
    const send = latest.getByRole('button', { name: 'Отправить', exact: true })
    await expect(proposals).toHaveCount(3)
    await expect(original).toContainText('Заменено', { useInnerText: true })
    await expect(original.getByRole('button', { name: 'Отправить', exact: true })).toHaveCount(0)
    await expect(part).toHaveText('Сон: ' + newSectionDraft)
    await expect(send).toBeEnabled()

    await say('ага')
    await expect(questions.last()).toHaveText('ага')
    await expect(part).toContainText(/Сон:\s*добавлена 1 запись/i)
    await page.reload()
    await openChat(page)
    const sentReply = replies.filter({ has: page.getByText('Отправлено.', { exact: true }) })
    await expect(sentReply.getByText('Отправлено.', { exact: true })).toBeVisible()
    await expect(sentReply.getByText('Ничего не изменено', { exact: true })).toHaveCount(0)
    await expect(part).toContainText(/Сон:\s*добавлена 1 запись/i)
    await expect(send).toHaveCount(0)
    await expect(original).toContainText('Заменено', { useInnerText: true })
    await part.getByRole('button', { name: 'Открыть', exact: true }).click()
    await expect(questions).toHaveCount(1)
    await expect(questions.last()).toHaveText(newSectionDraft)
    await expect(replies.last()).toContainText('Записал отбой в 23:40.')
  })
})

test('Второй чат принимает сообщение, пока первый ждёт ответа', async ({ app, page, isMobile }) => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Спорт', ref: 'sport' },
  ], { pool: app.pool, clientId: randomUUID(), source: 'Тест очереди чатов' })
  await seedChat(app.pool, { title: 'Общие записи' }, [
    { question: 'Есть общие записи?', answer: 'Общие записи есть.' },
  ])
  await seedChat(app.pool, { title: 'Тренировки', sectionId: refs.sport }, [
    { question: 'Есть спортивные записи?', answer: 'Спортивные записи есть.' },
  ])
  const { composer, say, input, send, questions, replies } = chatControls(page)

  await openApp(page, app)
  await openChat(page)
  await expect(replies.last()).toContainText('Общие записи есть.')
  await say(heldPhrase)
  await app.draft
  try {
    await expect(questions.last()).toContainText(heldPhrase)
    await expect(replies.last()).not.toContainText(heldReply)
    await expect(replies.last().getByRole('status')).toBeVisible()
    await closeChat(page)
    await expect(composer.getByRole('status')).toHaveText('Ассистент отвечает…')

    await openSection(page, 'Спорт')
    await openChat(page)
    await expect(replies.last()).toContainText('Спортивные записи есть.')
    await input.fill(parallelPhrase)
    await expect(send).toBeEnabled()
    await send.click()
    await expect(questions.last()).toContainText(parallelPhrase)
    await expect(questions.filter({ hasText: heldPhrase })).toHaveCount(0)
    await expect(replies.last()).not.toContainText(parallelReply)
    await expect(replies.last().getByRole('status')).toHaveText('Обрабатываю…')
  }
  finally { await app.completeResponse() }
  await expect(replies).toHaveCount(2)
  await expect(replies.last()).toContainText(parallelReply)

  if (isMobile) await closeChat(page)
  await openSection(page, 'Главная')
  await openChat(page)
  await expect(questions).toHaveCount(2)
  await expect(questions.last()).toContainText(heldPhrase)
  await expect(replies).toHaveCount(2)
  await expect(replies.last()).toContainText(heldReply)
  await expect(replies.last()).not.toContainText(parallelReply)
})
