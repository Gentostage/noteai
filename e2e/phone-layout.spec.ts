import { randomUUID } from 'node:crypto'
import { today } from '@internationalized/date'
import type { Locator, Page } from '@playwright/test'
import { db } from '../server/db'
import { chats, messages } from '../server/db/schema'
import { applyPlan, changeEntries } from '../server/engine'
import { parallelPhrase, parallelReply } from './chat-scenario'
import { editNote, noteText, openNote, title } from './entries'
import { expect, openApp, openChat, openSection, test } from './server'

const timeZone = 'Europe/Moscow'
test.use({ viewport: { width: 390, height: 844 } })

// Так iPhone сообщает о сдвиге видимой области.
function shiftViewport(page: Page, offsetTop: number, height: number) {
  return page.evaluate(([top, size]) => {
    const viewport = window.visualViewport!
    Object.defineProperty(viewport, 'offsetTop', { configurable: true, get: () => top })
    Object.defineProperty(viewport, 'height', { configurable: true, get: () => size })
    viewport.dispatchEvent(new Event('scroll'))
  }, [offsetTop, height])
}

test('после входа устаревшая высота клавиатуры не оставляет полосу под чатом @touch', async ({ app, page }) => {
  const { height } = page.viewportSize()!
  await page.addInitScript((height) => {
    // Страница загрузилась при закрытии клавиатуры. Нового resize от WebKit нет.
    const viewport = window.visualViewport!
    Object.defineProperty(viewport, 'height', { configurable: true, value: height - 68 })
    viewport.addEventListener('resize', event => event.stopImmediatePropagation(), true)
  }, height)
  await openApp(page, app)
  const input = page.getByRole('textbox', { name: 'Сообщение', exact: true })
  await expect(input).toBeVisible()
  await expect(input).not.toBeFocused()
  expect(await page.locator('.workspace').boundingBox()).toMatchObject({ y: 0, height })
  const field = (await input.boundingBox())!
  const gap = height - field.y - field.height
  expect(gap).toBeGreaterThanOrEqual(0)
  expect(gap).toBeLessThan(field.height)
})

test('кнопка над клавиатурой остаётся под пальцем до отправки сообщения @touch', async ({ app, page }) => {
  await openApp(page, app)
  await openChat(page)
  const input = page.getByRole('textbox', { name: 'Сообщение', exact: true })
  const send = page.getByTestId('composer').getByRole('button', { name: 'Отправить', exact: true })
  const workspace = page.locator('.workspace')
  await input.fill(parallelPhrase)
  await expect(input).toBeFocused()
  await shiftViewport(page, 120, 500)
  await expect(workspace).toHaveCSS('top', '120px')
  await send.click({ trial: true })
  const box = (await send.boundingBox())!
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()
  try {
    await expect(input).not.toBeFocused()
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    expect(await send.boundingBox()).toEqual(box)
    // Клавиатура уже закрывается, хотя кнопку ещё не отпустили.
    await shiftViewport(page, 120, 844)
    expect(await send.boundingBox()).toEqual(box)
  }
  finally {
    await page.mouse.up()
  }
  const feed = page.getByRole('region', { name: 'Сообщения чата', exact: true })
  await expect(page.getByTestId('chat-title')).toHaveText(parallelPhrase)
  await expect(feed.getByText(parallelPhrase, { exact: true })).toHaveCount(1)
  await expect(feed.getByText(parallelReply, { exact: true })).toBeVisible()
  await expect(input).toHaveValue('')
  await expect(workspace).toHaveCSS('top', '0px')
  await expect(workspace).toHaveCSS('height', '844px')
})

test('после пропущенного pointerup следующее касание возвращает экран на место @touch', async ({ app, page }) => {
  await openApp(page, app)
  await openChat(page)
  await page.getByRole('textbox', { name: 'Сообщение', exact: true }).focus()
  await shiftViewport(page, 120, 500)
  const workspace = page.locator('.workspace')
  await expect(workspace).toHaveCSS('top', '120px')
  await page.evaluate(() => {
    const button = document.body.appendChild(document.createElement('button'))
    button.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'touch', pointerId: 41, isPrimary: true }))
    button.focus()
    button.remove() // pointerup не дошёл до окна
  })
  await shiftViewport(page, 120, 844)
  await expect(workspace).toHaveCSS('top', '120px')
  await page.getByTestId('chat-title').tap()
  await expect(workspace).toHaveCSS('top', '0px')
  await expect(workspace).toHaveCSS('height', '844px')
})

test('край прокрутки не сдвигает экран, над клавиатурой экран следует за видимой областью', async ({ app, page }) => {
  const { refs } = await changeEntries([
    { op: 'create', title: 'Репетиция', startAt: today(timeZone) + 'T18:30', durationMinutes: 60 },
    { op: 'create', area: 'notes', title: 'Заметка о свете', body: 'Проверить фильтры', ref: 'note' },
  ], { pool: app.pool, timeZone, source: 'Пример', clientId: randomUUID() })
  await openApp(page, app)
  await page.evaluate(() => document.documentElement.style.setProperty('--workspace-bottom-inset', '34px'))
  await openSection(page, 'Ежедневник')
  const grid = page.getByTestId('planner-day-grid')
  await expect(grid).toBeVisible()
  await expect(grid).toHaveCSS('overscroll-behavior-y', 'contain')
  await expect(page.locator('body')).toHaveCSS('overflow-y', 'hidden')

  const workspace = page.locator('.workspace')
  await shiftViewport(page, 90, 844)
  await expect(workspace).toHaveCSS('top', '0px')

  await openChat(page)
  const composer = page.getByTestId('composer')
  const input = page.getByRole('textbox', { name: 'Сообщение', exact: true })
  await input.focus()
  await expect(composer).toHaveCSS('padding-bottom', '34px')
  await shiftViewport(page, 120, 500)
  await expect(workspace).toHaveCSS('top', '120px')
  await expect(workspace).toHaveCSS('height', '500px')
  await expect(composer).toHaveCSS('padding-bottom', '14px')
  // Клавиатура закрылась, но фокус и прежний сдвиг остались.
  await shiftViewport(page, 120, 844)
  await expect(input).toBeFocused()
  await expect(composer).toHaveCSS('padding-bottom', '34px')
  await page.evaluate(() => (document.activeElement as HTMLElement).blur())
  await expect(workspace).toHaveCSS('top', '0px')

  await openNote(page, refs.note!, 'Заметка о свете')
  const editor = page.getByRole('main', { name: 'Заметка', exact: true })
  await expect(editor).toHaveCSS('padding-bottom', '34px')
  await editNote(page)
  await noteText(page).focus()
  await expect(editor.getByRole('toolbar', { name: 'Оформление' })).toBeVisible()
  await shiftViewport(page, 0, 500)
  await expect(editor).toHaveCSS('padding-bottom', '0px')
  await shiftViewport(page, 120, 500)
  await title(page).focus()
  await expect(workspace).toHaveCSS('top', '120px')
  await shiftViewport(page, 0, 844)
  await expect(editor).toHaveCSS('padding-bottom', '34px')
})

test('стрелка и кнопка браузера «Назад» закрывают мобильный чат и возвращают фокус', async ({ app, page }) => {
  await openApp(page, app)
  const input = page.getByRole('textbox', { name: 'Сообщение', exact: true })
  await expect(input).toBeEnabled()
  await openSection(page, 'Профиль')
  const profile = page.getByRole('heading', { name: 'Профиль', exact: true })
  const opener = page.getByRole('button', { name: 'Чат', exact: true })
  const chat = page.getByTestId('chat-pane')
  const message = 'Проверить освещение'

  await opener.click()
  await expect(input).toBeFocused()
  await input.fill(message)
  await chat.getByRole('button', { name: 'Закрыть', exact: true }).click()
  await expect(opener).toBeFocused()
  await expect(chat).toBeHidden()
  await expect(profile).toBeVisible()

  await opener.click()
  await expect(input).toBeFocused()
  await expect(input).toHaveValue(message)
  await page.goBack()
  await expect(opener).toBeFocused()
  await expect(chat).toBeHidden()
  await expect(profile).toBeVisible()
})

async function expectAmountOnOneLine(scope: Locator, amount: string) {
  const fragment = scope.getByText(amount, { exact: true })
  await expect(fragment).toBeVisible()
  const rects = await fragment.evaluate((node) => {
    const range = document.createRange()
    range.selectNodeContents(node)
    return range.getClientRects().length
  })
  expect(rects).toBe(1)
}

test('суммы в написанном тексте сохраняются целиком на мобильном экране', async ({ app, page }) => {
  const amount = '12 500 ₽'
  const task = `Забрать недостающие декорации для вечернего показа за ${amount}`
  const description = `Расход ткани на ширму и запасные полотна на ${amount}`
  const date = today(timeZone).toString()
  const context = { pool: app.pool, timeZone, source: 'Пример', clientId: randomUUID() }
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Мастерская', ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Расходы', ref: 'c' },
    { op: 'addField', collectionId: '$c', name: 'Описание', type: 'text', ref: 'name' },
    { op: 'setTitleField', collectionId: '$c', fieldId: '$name' },
    { op: 'addField', collectionId: '$c', name: 'Дата', type: 'date', ref: 'date' },
    { op: 'setEvent', collectionId: '$c', event: { dateFieldId: '$date' } },
    { op: 'createRecord', collectionId: '$c', values: { $name: description, $date: date } },
  ], context)
  await changeEntries([{ op: 'create', title: task, startDate: date, done: false }], { ...context, clientId: randomUUID() })
  const database = db(app.pool)
  const [chat] = await database.insert(chats).values({ sectionId: refs.s!, title: 'Проверка материалов' }).returning()
  const [question] = await database.insert(messages).values({
    chatId: chat!.id, clientId: randomUUID(), role: 'user', text: description, status: 'done',
  }).returning()
  await database.insert(messages).values({
    chatId: chat!.id, replyTo: question!.id, role: 'assistant', text: `Материалы обойдутся в **${amount}**.`, status: 'done', resultKind: 'answer',
  })

  await openApp(page, app)
  await expectAmountOnOneLine(page.getByTestId('home-upcoming-item').filter({ hasText: task }), amount)
  await openSection(page, 'Ежедневник')
  const plannerRow = page.getByTestId('planner-calendar-entry').filter({ hasText: task })
  await expectAmountOnOneLine(plannerRow, amount)
  await plannerRow.click()
  await expect(page.getByRole('textbox', { name: 'Заголовок', exact: true })).toHaveValue(task)

  await openSection(page, 'Мастерская')
  await page.getByRole('tab', { name: 'Расходы', exact: true }).click()
  await expectAmountOnOneLine(page.getByTestId('record'), amount)
  await openChat(page)
  await expectAmountOnOneLine(page.getByTestId('user-message'), amount)
  await expectAmountOnOneLine(page.getByTestId('assistant-message'), amount)
})

test('сумма рядом с длинным описанием остаётся в одну строку', async ({ app, page }) => {
  const database = db(app.pool)
  const clientId = randomUUID()
  const label = 'Краски: сверка до фактического остатка на складе, даты расхода неизвестны'
  const { refs } = await applyPlan([{ op: 'createSection', name: 'Мастерская', ref: 's' }], { pool: app.pool, clientId: randomUUID(), source: 'Пример' })
  const [chat] = await database.insert(chats).values({ sectionId: refs.s!, title: 'Сверка' }).returning()
  const [question] = await database.insert(messages).values({ chatId: chat!.id, clientId, role: 'user', text: 'Сверь остаток', status: 'done' }).returning()
  await database.insert(messages).values({
    chatId: chat!.id, replyTo: question!.id, role: 'assistant', text: 'Записал разницу.', status: 'done', resultKind: 'saved',
  })
  const { refs: made } = await applyPlan([
    { op: 'createCollection', sectionId: refs.s!, name: 'Расходы', ref: 'c' },
    { op: 'addField', collectionId: '$c', name: 'Описание', type: 'text', ref: 'name' },
    { op: 'setTitleField', collectionId: '$c', fieldId: '$name' },
    { op: 'addField', collectionId: '$c', name: 'Сумма', type: 'money', ref: 'sum' },
  ], { pool: app.pool, clientId: randomUUID(), source: 'Пример' })
  await applyPlan([{ op: 'createRecord', collectionId: made.c!, values: { [made.name!]: label, [made.sum!]: { amount: '-1323', currency: 'USD' } } }],
    { pool: app.pool, clientId: randomUUID(), source: 'Пример', messageId: question!.id })
  await openApp(page, app)
  await openSection(page, 'Мастерская')
  await openChat(page)
  await page.getByTestId('turn-outcome').getByRole('button', { name: 'Добавлена 1 запись' }).click()
  const details = page.getByTestId('outcome-details')
  await expect(details).toContainText(label)
  const value = details.locator('dd').first()
  const size = await value.evaluate(node => ({ height: node.getBoundingClientRect().height, line: parseFloat(getComputedStyle(node).lineHeight) }))
  expect(size.height).toBeLessThan(size.line * 1.5)
  await page.screenshot({ path: test.info().outputPath('sum.png') })
})
