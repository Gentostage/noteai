import { randomUUID } from 'node:crypto'
import { today } from '@internationalized/date'
import type { Locator, Page } from '@playwright/test'
import type { Pool } from 'pg'
import { applyPlan, changeEntries, findEntries, readEntry } from '../server/engine'
import { expect, test } from './server'
import { expectContrast } from './ui-assertions'

const timeZone = 'Europe/Moscow'
const context = (pool: Pool) => ({ pool, timeZone, source: 'Пример ежедневника', clientId: randomUUID() })
const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })
const item = (page: Page, name: string) => page.getByRole('menuitem', { name, exact: true })
const planner = (page: Page) => button(page.getByRole('navigation', { name: 'Разделы' }), 'Ежедневник')
const notes = (page: Page) => page.getByRole('tab', { name: 'Заметки', exact: true })
const editor = (page: Page) => page.getByTestId('planner-editor')
const title = (page: Page) => editor(page).getByRole('textbox', { name: 'Заголовок', exact: true })
const saved = (page: Page) => expect(page.getByTestId('entry-save-status')).toHaveText('Сохранено')

async function login(page: Page, app: { origin: string, password: string }) {
  await page.goto(app.origin)
  await page.getByLabel('Пароль', { exact: true }).fill(app.password)
  await button(page, 'Войти').click()
  await expect(planner(page)).toBeVisible()
}

async function action(page: Page, name: string) {
  await button(editor(page), 'Действия с записью').click()
  await item(page, name).click()
}

async function screenshots(page: Page, screen: string) {
  const width = page.viewportSize()!.width
  for (const scheme of ['dark', 'light'] as const) {
    await page.emulateMedia({ colorScheme: scheme })
    await expect.poll(() => page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(scheme === 'dark')
    await page.evaluate(async () => { await document.fonts.ready })
    expect(await page.evaluate(() => {
      const shown = [...document.querySelectorAll('main, [role=dialog]')].filter(el => el.clientWidth)
      return shown.every(el => el.scrollWidth <= el.clientWidth + 1) && document.documentElement.scrollWidth <= window.innerWidth
    })).toBe(true)
    await page.screenshot({ path: `.data/screenshots/planner/${width}/${scheme}/${screen}.png`, animations: 'disabled', caret: 'hide' })
  }
}

async function seed(pool: Pool) {
  const day = today(timeZone)
  const eventDay = day.add({ days: 1 }).toString()
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Театр', ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Сцены', ref: 'c' },
    { op: 'addField', collectionId: '$c', name: 'Название', type: 'text', ref: 'name' },
    { op: 'setTitleField', collectionId: '$c', fieldId: '$name' },
    { op: 'addField', collectionId: '$c', name: 'Начало', type: 'datetime', ref: 'at' },
    { op: 'setEvent', collectionId: '$c', event: { dateFieldId: '$at' } },
    { op: 'createRecord', collectionId: '$c', values: { $at: eventDay + 'T19:00:00+03:00', $name: 'Открытый показ' }, ref: 'event' },
    { op: 'createSection', name: 'Мастерская', ref: 'other' },
  ], context(pool))
  const result = await changeEntries([
    { op: 'create', title: 'Получить пропуск', startDate: day.subtract({ days: 1 }).toString(), done: false, ref: 'late' },
    { op: 'create', title: 'Подготовить премьеру', startDate: day.toString(), done: false, ref: 'show',
      body: 'Сверить **программу** и список гостей.' },
    { op: 'create', title: 'Отпечатать афиши', parentId: '$show', done: true },
    { op: 'create', title: 'Проверить занавес', parentId: '$show', done: false, startDate: day.add({ days: 2 }).toString() },
    { op: 'create', title: 'Доставить реквизит', parentId: '$show', done: false, startAt: day.add({ days: 2 }) + 'T13:45:00+03:00' },
    { op: 'create', title: 'Схема зала', parentId: '$show', body: 'Сцена и балкон' },
    { op: 'create', title: 'Мастер-класс', labelSectionId: refs.other, startDate: day.add({ days: 3 }).toString(),
      endDate: day.add({ days: 4 }).toString(), ref: 'workshop' },
    { op: 'create', title: 'Идеи', body: 'Эскизы, фоны, свет', ref: 'ideas' },
  ], context(pool))
  return { refs: { ...refs, ...result.refs }, eventDay }
}

test('Ежедневник, дерево, сроки и возврат фокуса. Событие таблицы открывается с Главной', async ({ app, page, isMobile }) => {
  const { refs, eventDay } = await seed(app.pool)
  await login(page, app)
  const nav = page.getByRole('navigation', { name: 'Разделы', exact: true })
  await expect(nav.getByRole('button').nth(1)).toHaveAccessibleName('Ежедневник')
  await expect(page.getByTestId('home-section')).toHaveCount(2)
  const homeRow = page.getByTestId('home-upcoming-item').and(page.locator(`[data-record-id="${refs.show}"]`))
  await expect(homeRow).toHaveCount(1)
  await expect(homeRow).toContainText('Подготовить премьеру')
  const homeEvent = page.getByTestId('home-upcoming-item').and(page.locator(`[data-record-id="${refs.event}"]`))
  await expect(homeEvent).toContainText('Театр')
  await expect(homeEvent).toContainText('19:00')
  await screenshots(page, 'home-agenda')
  await homeRow.press('Enter')
  await expect(title(page)).toHaveValue('Подготовить премьеру')
  await button(editor(page), 'Главная').click()
  await expect(homeRow).toBeFocused()
  await homeEvent.press('Enter')
  const record = page.getByRole('dialog', { name: 'Изменить запись', exact: true })
  await expect(record.getByRole('textbox', { name: 'Название' })).toHaveValue('Открытый показ')
  await page.keyboard.press('Escape')
  await expect(record).toBeHidden()

  await planner(page).click()
  await page.getByTestId('section-menu').click()
  await expect(item(page, 'Память')).toBeVisible()
  await expect(item(page, 'Архив быстрых заметок')).toBeVisible()
  await expect(page.getByRole('menuitem', { name: /обзор|ереименовать|раздел в архив/ })).toHaveCount(0)
  await item(page, 'Память').click()
  await expect(page.getByRole('heading', { name: 'Память' })).toBeVisible()
  await page.goBack()
  await expect(page.getByTestId('section-menu')).toBeFocused()

  const dates = page.getByTestId('planner-calendar-date')
  const selected = dates.and(page.locator('[data-selected="true"]'))
  await expect(selected).toHaveAttribute('data-has-items', 'true')
  expect(await dates.count()).toBeGreaterThanOrEqual(isMobile ? 7 : 28)
  expect(await dates.count()).toBeLessThanOrEqual(isMobile ? 7 : 42)
  expect(await dates.evaluateAll((buttons) => {
    const cells = buttons.map(button => button.getBoundingClientRect())
    return cells.every((cell, index) => cell.width >= 44 && cell.height >= 44
      && (index % 7 === 0 || cell.left >= cells[index - 1]!.right - 0.1))
  })).toBe(true)
  await expect(page.getByTestId('planner-calendar-overdue')).toContainText('Получить пропуск')
  await expect(page.getByTestId('planner-calendar-agenda')).not.toContainText('Открытый показ')
  const show = page.getByTestId('planner-calendar-entry').and(page.locator(`[data-entry-id="${refs.show}"]`))
  await expect(show).toContainText('1 из 3')
  await expect(page.getByTestId('planner-calendar-entry').filter({ hasText: 'Отпечатать афиши' })).toHaveCount(isMobile ? 0 : 1)
  await expect(page.getByTestId('planner-calendar-mark').and(page.getByRole('checkbox', { name: 'Проверить занавес' }))).toHaveCount(1)
  await expect(page.getByTestId('planner-calendar-agenda-day').first().getByRole('button').first()).toHaveText(/Подготовить премьеру/)
  await expectContrast(page.getByTestId('planner-calendar-period'))
  await screenshots(page, 'calendar')
  const current = await selected.getAttribute('data-date')
  await selected.press('ArrowRight')
  await expect(selected).toHaveAttribute('data-date', eventDay)
  await expect(selected).toHaveAttribute('data-has-items', 'false')
  await expect(page.getByTestId('planner-calendar-agenda-day').and(page.locator(`[data-date="${eventDay}"]`))).toContainText('Нет записей')
  await selected.press('ArrowLeft')
  await expect(selected).toHaveAttribute('data-date', current!)
  await page.getByTestId('planner-calendar-next').click()
  await expect(selected).not.toHaveAttribute('data-date', current!)
  await button(page, 'Сегодня').click()
  await expect(selected).toHaveAttribute('data-date', current!)
  await show.press('Enter')
  await expect(editor(page).locator('strong')).toHaveText('программу')
  await expect(editor(page).getByRole('heading', { name: 'Подзаписи, 1 из 3' })).toBeVisible()
  await screenshots(page, 'entry')
  await editor(page).getByRole('checkbox', { name: 'Выполнено, Проверить занавес' }).click()
  await expect(editor(page).getByRole('heading', { name: 'Подзаписи, 2 из 3' })).toBeVisible()
  await editor(page).getByText('Схема зала', { exact: true }).click()
  await expect(title(page)).toHaveValue('Схема зала')
  await page.goBack()
  await expect(title(page)).toHaveValue('Подготовить премьеру')
  await expect(editor(page).getByRole('button', { name: /Схема зала/ })).toBeFocused()
  await page.goBack()
  await expect(show).toBeFocused()
  await expect(show).toContainText('2 из 3')
  await page.getByTestId('planner-calendar-overdue').getByRole('checkbox').click()
  await expect(page.getByTestId('planner-calendar-overdue')).toBeHidden()

  await notes(page).click()
  await button(page, 'Развернуть Подготовить премьеру').press('Enter')
  await expect(page.getByText('Схема зала', { exact: true })).toBeVisible()
  const branch = await page.getByText('Подготовить премьеру', { exact: true }).boundingBox()
  const child = await page.getByText('Отпечатать афиши', { exact: true }).boundingBox()
  expect(child!.x).toBeGreaterThan(branch!.x)
  await screenshots(page, 'tree')
  await button(page, 'Свернуть Подготовить премьеру').press('Enter')
  const search = page.getByRole('searchbox', { name: 'Поиск по ежедневнику' })
  await search.fill('занавес')
  await expect(page.getByTestId('planner-row')).toHaveCount(1)
  await page.getByText('Проверить занавес', { exact: true }).click()
  await expect(title(page)).toHaveValue('Проверить занавес')
  await button(editor(page), 'Заметки').click()
  await expect(search).toHaveValue('занавес')
})

test('Быстрые заметки без чата, список с галочками, номер, архив и бессрочная запись', async ({ app, page, isMobile }) => {
  const now = new Date()
  await page.clock.install({ time: now })
  const daysAgo = (n: number) => new Date(now.getTime() - n * 86_400_000)
  await changeEntries([{ op: 'create', title: 'Дежурный', body: '+1 (202) 555-0137', quick: true }],
    { ...context(app.pool), now: new Date(daysAgo(6).getTime() + 10 * 60_000) })
  await changeEntries([{ op: 'create', title: 'Запасной эскиз', quick: true }],
    { ...context(app.pool), now: daysAgo(9) })
  let modelMessages = 0
  page.on('request', request => {
    if (request.method() === 'POST' && request.url().endsWith('/api/messages')) modelMessages++
  })
  await login(page, app)
  const quick = page.getByTestId('quick-notes')
  await expect(quick.getByRole('link')).toHaveAttribute('href', 'tel:+12025550137')
  await expect(quick).not.toContainText('ещё 1 день')
  await page.clock.fastForward(11 * 60_000)
  await expect(quick).toContainText('ещё 1 день')
  const input = quick.getByRole('textbox', { name: 'Быстрая заметка' })
  await input.fill('Кисти')
  await input.press('Shift+Enter')
  await input.pressSequentially('Бумага')
  await expect(input).toHaveValue('Кисти\nБумага')
  await input.fill('Кисти\nБумага\nМел\nЛента')
  await input.press('Enter')
  await expect(input).toHaveValue('')
  await expect(quick).toContainText('0 из 4')
  await screenshots(page, 'quick-home')
  const open = quick.getByRole('button', { name: /Открыть заметку «Кисти/ })
  if (isMobile) await open.tap()
  else await open.press('Enter')
  await expect(editor(page).getByRole('checkbox')).toHaveCount(4)
  await title(page).fill('Для мастерской')
  await editor(page).getByRole('checkbox', { name: 'Кисти' }).click()
  await saved(page)
  await expect(editor(page)).toContainText('Исчезнет через 7 дней')
  await screenshots(page, 'checklist')
  await button(editor(page), 'Главная').click()
  await expect(quick).toContainText('1 из 4')
  await planner(page).click()
  await notes(page).click()
  await quick.getByRole('button', { name: /Для мастерской/ }).click()
  await button(editor(page), 'Оставить').click()
  await expect(button(editor(page), 'Оставить')).toBeHidden()
  await page.goBack()
  await expect(quick).not.toContainText('Для мастерской')
  await expect(page.getByTestId('planner-row')).toContainText('Для мастерской')
  await page.getByTestId('section-menu').click()
  await item(page, 'Архив быстрых заметок').click()
  await expect(page.getByText('Запасной эскиз')).toBeVisible()
  await button(page, 'Вернуть').click()
  await expect(page.getByText('Архив пуст')).toBeVisible()
  await page.goBack()
  await expect(quick).toContainText('Запасной эскиз')
  expect(modelMessages).toBe(0)
  const all = await findEntries({}, context(app.pool))
  expect(all.items).toHaveLength(3)
  const kept = all.items.find(entry => entry.title === 'Для мастерской')!
  expect(kept).toMatchObject({ expiresAt: null, checkedLines: [0] })
  expect((await readEntry(kept.id, context(app.pool))).entry.body).toBe('Кисти\nБумага\nМел\nЛента')
})
test('Из календаря можно назначить время, добавить дело, изменить порядок и перенести ветку с меткой', async ({ app, page }) => {
  const { refs } = await applyPlan([{ op: 'createSection', name: 'Эскизы', ref: 's' }], context(app.pool))
  await changeEntries([{ op: 'create', title: 'Вторая папка', labelSectionId: refs.s }], context(app.pool))
  await login(page, app)
  await planner(page).click()
  const day = today(timeZone)
  const tomorrow = day.add({ days: 1 }).toString()
  await page.getByTestId('planner-calendar-date').and(page.locator('[data-selected="true"]')).press('ArrowRight')
  await button(page, 'Добавить запись в ежедневник').click()
  await expect(title(page)).toBeFocused()
  await title(page).fill('Развесить работы')
  await title(page).press('Enter')
  const body = editor(page).getByRole('textbox', { name: 'Текст записи', exact: true })
  await body.fill('## Зал\n**Нижний** ряд\n<script>alert(1)</script>\n[путь](javascript:alert)\n![картинка](https://example.invalid/path)')
  await body.press('Escape')
  await saved(page)
  await expect(editor(page).locator('strong')).toHaveText('Нижний')
  await expect(editor(page).locator('script, img, a')).toHaveCount(0)
  await action(page, 'Дата и время')
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByLabel('Начало', { exact: true })).toHaveValue(tomorrow)
  await dialog.getByRole('switch', { name: 'Весь день' }).click()
  await dialog.getByLabel('Время начала').fill('15:40')
  await dialog.getByLabel('Конец', { exact: true }).fill(day.add({ days: 2 }).toString())
  await dialog.getByLabel('Время окончания').fill('08:15')
  await button(dialog, 'Готово').click()
  await saved(page)
  await expect(editor(page)).toContainText('15:40')
  await expect(editor(page)).toContainText('08:15')
  await action(page, 'Метка раздела')
  await button(dialog, 'Эскизы').click()
  await expect(editor(page).getByText('Эскизы', { exact: true })).toBeVisible()
  await action(page, 'Изменить порядок')
  await button(dialog, 'Вторая папка').click()
  await expect(dialog).toBeHidden()
  await expect.poll(async () => (await findEntries({ parentId: null }, context(app.pool))).items[0]?.title).toBe('Развесить работы')
  await button(editor(page), 'Добавить подзапись').click()
  await title(page).fill('Проверить крепления')
  await action(page, 'Сделать делом')
  await saved(page)
  await page.goBack()
  await expect(editor(page).getByRole('heading', { name: 'Подзаписи, 0 из 1' })).toBeVisible()
  await action(page, 'Переместить')
  await button(dialog, 'Вторая папка').click()
  await expect(dialog).toBeHidden()
  const root = (await findEntries({ parentId: null }, context(app.pool))).items
  expect(root.map(entry => entry.title)).toEqual(['Вторая папка'])
  const parent = (await readEntry(root[0]!.id, context(app.pool))).children[0]!
  expect(parent.title).toBe('Развесить работы')
  expect(parent.startAt).toBe(tomorrow + 'T12:40:00.000Z')
  expect(parent.endAt).toBe(day.add({ days: 2 }).toString() + 'T05:15:00.000Z')
  const child = (await readEntry(parent.id, context(app.pool))).children[0]!
  expect(child).toMatchObject({ title: 'Проверить крепления', labelSectionId: refs.s, done: false })

  await action(page, 'Удалить')
  await expect(dialog).toContainText('Вместе с ней удалятся все подзаписи')
  await button(dialog, 'Удалить').click()
  await expect(editor(page)).toBeHidden()
  expect((await findEntries({}, context(app.pool))).items).toHaveLength(1)
  await button(page, 'Настройки').click()
  await item(page, 'Журнал').click()
  const row = page.getByTestId('journal-entry').filter({ hasText: 'Удалено 2 записи в ежедневнике' })
  const rowId = await row.getAttribute('id')
  await row.getByRole('button', { name: /Удалено 2 записи/ }).click()
  await button(row, 'Отменить').click()
  await expect(page.locator(`[id="${rowId}"]`)).toContainText('Отменено')
  const after = await readEntry(parent.id, context(app.pool))
  expect(after.children.map(entry => entry.id)).toEqual([child.id])
  expect(after.entry.body).toContain('**Нижний**')
})

test('Черновик переживает недоступность сервера и повторное открытие, конфликт решается явно', async ({ app, page }) => {
  const { entries } = await changeEntries([{ op: 'create', title: 'План стенда', body: 'Первая версия' }], context(app.pool))
  const id = entries[0]!.id
  await login(page, app)
  await planner(page).click()
  await notes(page).click()
  await page.getByText('План стенда', { exact: true }).click()
  const endpoint = app.origin + '/api/planner/entries'
  await page.route(endpoint, async route => route.abort())
  await editor(page).getByRole('group', { name: /Текст записи/ }).press('Enter')
  const field = editor(page).getByRole('textbox', { name: 'Текст записи', exact: true })
  await field.fill('Мой локальный текст')
  await expect(page.getByTestId('entry-save-status')).toContainText('Черновик остался')
  await page.goBack()
  await page.reload()
  await planner(page).click()
  await notes(page).click()
  await page.getByText('Черновик', { exact: true }).click()
  await expect(editor(page)).toContainText('Мой локальный текст')
  await expect(page.getByTestId('entry-save-status')).toContainText('Черновик остался')
  await changeEntries([{ op: 'update', id, expectedVersion: 1, body: 'Другая версия' }], context(app.pool))
  await page.unroute(endpoint)
  await button(editor(page), 'Повторить').click()
  const conflict = page.getByTestId('entry-conflict')
  await expect(conflict).toContainText('Мой локальный текст')
  await expect(conflict).toContainText('Другая версия')
  expect((await readEntry(id, context(app.pool))).entry.body).toBe('Другая версия')
  await button(conflict, 'Сохранить мой вариант').click()
  await saved(page)
  expect((await readEntry(id, context(app.pool))).entry).toMatchObject({ body: 'Мой локальный текст', version: 3 })
})

test('Чат ежедневника сразу показывает две записи, раскрывает детали и отменяет их одним действием', async ({ app, page, isMobile }) => {
  await login(page, app)
  await planner(page).click()
  await notes(page).click()
  const chat = page.getByTestId('chat-pane')
  const input = chat.getByRole('textbox', { name: 'Сообщение', exact: true })
  await expect(input).toHaveAttribute('placeholder', 'Запишите в ежедневник…')
  await input.focus()
  await expect(page.getByTestId('chat-messages')).toBeVisible()
  await input.fill('Создай заметку о выставке и дело внутри')
  await input.press('Enter')
  const outcome = chat.getByTestId('turn-outcome')
  await expect(outcome).toContainText('Добавлено 2 записи в ежедневнике')
  await outcome.getByRole('button', { name: /Добавлено 2 записи/ }).click()
  await expect(outcome.getByTestId('outcome-details')).toContainText('Сверить афиши')
  await screenshots(page, 'planner-chat')
  if (isMobile) await page.goBack()
  else await button(chat, 'Закрыть').click()
  await expect(page.getByTestId('planner-row')).toContainText('Выставка миниатюр')
  await input.focus()
  await button(chat, 'Отменить').click()
  await expect(outcome).toContainText('Отменено')
  await button(chat, 'Закрыть').click()
  await expect(page.getByTestId('planner-row')).toHaveCount(0)
  expect((await findEntries({}, context(app.pool))).items).toEqual([])
})
