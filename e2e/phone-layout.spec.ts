import { randomUUID } from 'node:crypto'
import { today } from '@internationalized/date'
import { db } from '../server/db'
import { chats, messages } from '../server/db/schema'
import { applyPlan, changeEntries } from '../server/engine'
import { expect, openApp, openChat, openSection, test } from './server'

const timeZone = 'Europe/Moscow'
test.use({ viewport: { width: 390, height: 844 } })

test('край прокрутки не сдвигает экран, над клавиатурой экран следует за видимой областью', async ({ app, page }) => {
  await changeEntries([{ op: 'create', title: 'Репетиция', startAt: today(timeZone) + 'T18:30', durationMinutes: 60 }],
    { pool: app.pool, timeZone, source: 'Пример', clientId: randomUUID() })
  await openApp(page, app)
  await openSection(page, 'Ежедневник')
  const grid = page.getByTestId('planner-day-grid')
  await expect(grid).toBeVisible()
  await expect(grid).toHaveCSS('overscroll-behavior-y', 'contain')
  await expect(page.locator('body')).toHaveCSS('overflow-y', 'hidden')

  // Так iPhone сообщает о сдвиге видимой области.
  const shift = (offsetTop: number, height: number) => page.evaluate(([top, size]) => {
    const viewport = window.visualViewport!
    Object.defineProperty(viewport, 'offsetTop', { configurable: true, get: () => top })
    Object.defineProperty(viewport, 'height', { configurable: true, get: () => size })
    viewport.dispatchEvent(new Event('scroll'))
  }, [offsetTop, height])
  const workspace = page.locator('.workspace')
  await shift(90, 844)
  await expect(workspace).toHaveCSS('top', '0px')

  await openChat(page)
  await page.getByRole('textbox', { name: 'Сообщение', exact: true }).focus()
  await shift(120, 500)
  await expect(workspace).toHaveCSS('top', '120px')
  await expect(workspace).toHaveCSS('height', '500px')
  // Клавиатура закрылась, но браузер оставил прежний сдвиг.
  await page.evaluate(() => (document.activeElement as HTMLElement).blur())
  await expect(workspace).toHaveCSS('top', '0px')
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
