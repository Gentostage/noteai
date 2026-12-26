import { randomUUID } from 'node:crypto'
import type { Locator, Page, Request } from '@playwright/test'
import { eq, inArray } from 'drizzle-orm'
import { db } from '../server/db'
import { chats, messages, rules } from '../server/db/schema'
import { applyPlan } from '../server/engine'
import type { NoteItem, NotePreview } from '../shared/notes'
import { acceptedRule, declinedRule } from './rules-scenario'
import { expect, test } from './server'
import { expectContrast } from './ui-assertions'

function controls(page: Page, mobile: boolean, project: string) {
  const button = (name: string, scope: Locator | Page = page) => scope.getByRole('button', { name, exact: true })
  const pane = page.getByTestId('notes-pane')
  const tab = (name: string) => page.getByRole('tab', { name, exact: true })
  const row = (title: string) => button(title, pane)
  const heading = (name: 'Память' | 'Профиль') => pane.getByRole('heading', { name, level: 1, exact: true })
  const menuItem = (name: string) => page.getByRole('menuitem', { name, exact: true })
  const settings = button('Настройки')
  const sectionMenu = page.getByTestId('section-menu')
  const add = button('Добавить запись в память', pane)
  const title = pane.getByRole('textbox', { name: 'Название записи в памяти', exact: true })
  const text = pane.getByRole('textbox', { name: 'Текст записи в памяти', exact: true })
  const preview = pane.getByRole('group', { name: 'Текст записи в памяти. Нажмите Enter для редактирования', exact: true })
  const status = pane.getByTestId('note-save-status')
  const ai = pane.getByRole('switch', { name: 'Всегда учитывать', exact: true })

  async function activate(control: Locator, key = 'Enter') {
    if (mobile) {
      await expect.poll(async () => {
        const box = await control.boundingBox()
        return box ? Math.min(box.width, box.height) : 0
      }).toBeGreaterThanOrEqual(44)
      await control.tap()
    }
    else {
      await control.focus()
      await expect(control).toBeFocused()
      await page.keyboard.press(key)
    }
  }
  async function profile() {
    if (mobile) {
      await activate(settings)
      await activate(menuItem('Профиль'))
    }
    else await activate(button('Профиль'))
    await expect(heading('Профиль')).toBeVisible()
  }
  async function section(name: string) {
    await activate(button(name, page.getByRole('navigation', { name: 'Разделы', exact: true })))
    await expect(tab('Обзор')).toHaveAttribute('aria-selected', 'true')
  }
  async function openSectionMenu() {
    await activate(sectionMenu, 'ArrowDown')
    const menu = page.getByRole('menu')
    await expect(menu.getByRole('menuitem').first()).toHaveAccessibleName('Память')
    if (!mobile) {
      await menu.press('Home')
      await expect(menuItem('Память')).toBeFocused()
    }
  }
  async function selectMemory() {
    const item = menuItem('Память')
    if (mobile) await activate(item)
    else await page.keyboard.press('Enter')
    await expect(heading('Память')).toBeVisible()
  }
  async function openMemory() {
    await openSectionMenu()
    await selectMemory()
  }
  async function edit(value: string) {
    await expect(preview).toBeVisible()
    if (mobile) await preview.tap()
    else await preview.press('Enter')
    await expect(text).toBeFocused()
    await text.fill(value)
  }
  async function action(name: string) {
    await activate(button('Действия с записью в памяти', pane), 'ArrowDown')
    await activate(menuItem(name))
  }
  async function changeTheme(theme: 'light' | 'dark') {
    const html = page.locator('html')
    if (await html.evaluate(element => element.classList.contains('dark')) !== (theme === 'dark')) {
      await activate(settings)
      await activate(menuItem(theme === 'dark' ? 'Тёмная тема' : 'Светлая тема'))
    }
    if (theme === 'dark') await expect(html).toHaveClass(/(?:^|\s)dark(?:\s|$)/)
    else await expect(html).not.toHaveClass(/(?:^|\s)dark(?:\s|$)/)
  }
  async function screenshot(theme: string, screen: string, menuOpen = false) {
    if (menuOpen) await expect(page.getByRole('menu')).toBeVisible()
    else await expect(page.getByRole('menu')).toBeHidden()
    await page.evaluate(async () => { await document.fonts.ready })
    await page.screenshot({ path: `.data/screenshots/memory/${project}/${theme}/${screen}.png`, animations: 'disabled', caret: 'hide' })
  }

  return {
    activate, profile, section, openSectionMenu, selectMemory, openMemory, pane, button, tab, row, heading,
    sectionMenu, add, action, title, text, edit, preview, status, ai, changeTheme, screenshot, settings, menuItem,
  }
}

async function login(page: Page, app: { origin: string, password: string }) {
  await page.goto(app.origin)
  await page.getByLabel('Пароль', { exact: true }).fill(app.password)
  await page.getByRole('button', { name: 'Войти', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Настройки', exact: true })).toBeVisible()
}

async function createNote(page: Page, origin: string, title: string, text: string, sectionId: string | null = null, enabled = false) {
  const response = await page.request.post(origin + '/api/notes', {
    headers: { 'X-NoteAI': '1' }, data: { clientId: randomUUID(), note: { sectionId, title, text, enabled } },
  })
  expect(response.ok()).toBe(true)
  return await response.json() as { id: string, version: number }
}

async function listNotes(page: Page, origin: string, sectionId?: string) {
  const suffix = sectionId ? '?' + new URLSearchParams({ sectionId }) : ''
  const response = await page.request.get(origin + '/api/notes' + suffix)
  expect(response.ok()).toBe(true)
  return (await response.json() as { items: NotePreview[] }).items
}

async function readNote(page: Page, origin: string, id: string) {
  const response = await page.request.get(origin + '/api/notes?' + new URLSearchParams({ id }))
  expect(response.ok()).toBe(true)
  return await response.json() as NoteItem
}

async function updateNote(page: Page, origin: string, id: string, expectedVersion: number, text: string) {
  const response = await page.request.post(origin + '/api/notes', {
    headers: { 'X-NoteAI': '1' }, data: { clientId: randomUUID(), note: { id, expectedVersion, text } },
  })
  expect(response.ok()).toBe(true)
}

test('Профиль и память раздела сохраняют поиск, Markdown, проверку длины и отмену', async ({ app, page, isMobile }, testInfo) => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Проекты', ref: 'projects' },
    { op: 'createSection', name: 'Идеи', ref: 'ideas' },
  ], { pool: app.pool, clientId: randomUUID(), source: 'Тест памяти' })
  const ui = controls(page, isMobile, testInfo.project.name)
  await login(page, app)
  const profileTitle = 'Общий порядок'
  const markdown = '# План\n\n- [x] Согласовать **дату встречи**\n- [Ссылка](https://example.invalid/guide) на материалы'
  const note = await createNote(page, app.origin, profileTitle, markdown)
  await createNote(page, app.origin, 'Как отвечать', 'Коротко, без технических слов.', null, true)
  await createNote(page, app.origin, 'Обо мне', 'Для встреч удобно время после 18:00.', null, true)
  await ui.changeTheme('light')
  await ui.profile()
  const search = ui.pane.getByRole('searchbox', { name: 'Поиск в памяти', exact: true })
  await expect(ui.row(profileTitle)).toBeVisible()
  await expect(search).toHaveCount(0)
  await expect(ui.row(profileTitle)).toContainText('План · Согласовать дату встречи · Ссылка на материалы')
  await expect(ui.pane.getByRole('list').getByTestId('note-row')).toHaveCount(3)
  await expect(ui.row(profileTitle)).toHaveAccessibleDescription('Правило выключено')
  await expect(ui.row('Как отвечать')).toHaveAccessibleDescription('')
  await ui.screenshot('light', 'profile')
  await ui.changeTheme('dark')
  await ui.screenshot('dark', 'profile')
  await ui.changeTheme('light')
  for (let index = 1; index <= 7; index++) await createNote(page, app.origin, 'Образец ' + index, 'Краткое описание.')
  await expect(ui.pane.getByTestId('note-row')).toHaveCount(10)
  await expect(search).toHaveCount(0)
  await createNote(page, app.origin, 'Образец 8', 'Краткое описание.')
  await expect(search).toBeVisible()
  await search.fill('Общий порядок')
  await expect(ui.pane.getByTestId('note-row')).toHaveCount(1)
  await expect(ui.row(profileTitle)).toBeVisible()
  await expectContrast(ui.row(profileTitle))
  await ui.screenshot('light', 'search')

  await ui.activate(ui.row(profileTitle))
  await expect(ui.status).toHaveText('Сохранено')
  await expect(ui.preview.getByRole('heading', { name: 'План', exact: true })).toBeVisible()
  await expect(ui.preview.getByRole('listitem')).toHaveCount(2)
  const task = ui.preview.getByRole('checkbox', { name: 'Отметка выполнения' })
  await expect(task).toBeChecked()
  await expect(task).toBeDisabled()
  expect((await task.boundingBox())!.width).toBeLessThanOrEqual(20)
  await ui.screenshot('light', 'open-profile-entry')
  await ui.changeTheme('dark')
  await ui.screenshot('dark', 'open-profile-entry')
  await ui.changeTheme('light')
  const link = ui.preview.getByRole('link', { name: 'Ссылка', exact: true })
  await expect(link).toHaveAttribute('href', 'https://example.invalid/guide')
  await expect(link).toHaveAttribute('target', '_blank')
  await link.evaluate(element => element.addEventListener('click', (event) => {
    event.preventDefault()
    element.setAttribute('data-opened', 'true')
  }, { once: true }))
  if (!isMobile) {
    await link.focus()
    await expect(link).toBeFocused()
    await page.keyboard.press('Enter')
  }
  else await link.tap()
  await expect(link).toHaveAttribute('data-opened', 'true')
  await expect(ui.text).toBeHidden()
  await ui.edit('Обновлённый текст.')
  await expect.poll(async () => (await readNote(page, app.origin, note.id)).text).toBe('Обновлённый текст.')
  await ui.text.fill('Вторая правка.')
  await expect.poll(async () => (await readNote(page, app.origin, note.id)).text).toBe('Вторая правка.')
  await ui.activate(ui.button('Готово', ui.pane))
  await ui.action('Вернуть изменения')
  await expect(ui.preview.getByRole('heading', { name: 'План', exact: true })).toBeVisible()
  expect((await readNote(page, app.origin, note.id)).text).toBe(markdown)
  await ui.activate(ui.button('Профиль', ui.pane))
  await expect(ui.heading('Профиль')).toBeVisible()
  await expect(ui.row(profileTitle)).toBeFocused()

  await ui.section('Проекты')
  await ui.openMemory()
  await expect(ui.row(profileTitle)).toBeHidden()
  await expect(search).toHaveCount(0)
  await ui.activate(ui.add)
  await expect(ui.title).toBeFocused()
  await expect(ui.ai).toBeChecked()
  await ui.title.fill('Длинное описание проекта')
  await ui.activate(ui.ai, 'Space')
  await expect(ui.ai).not.toBeChecked()
  const long = '  Вводная строка.\n\n' + 'Описание этапа. '.repeat(3250) + '\n  '
  expect(long.length).toBeGreaterThan(50_000)
  await ui.edit(long)
  await expect(ui.status).toHaveText('Сохранено')
  const created = (await listNotes(page, app.origin, refs.projects)).find(item => item.title === 'Длинное описание проекта')!
  expect(created).toBeDefined()
  expect((await readNote(page, app.origin, created.id)).text).toBe(long)
  await ui.text.fill('д'.repeat(100_001))
  await expect(ui.status).toContainText('100 000')
  expect((await readNote(page, app.origin, created.id)).text).toBe(long)
  await ui.text.fill(long)
  await ui.activate(ui.button('Готово', ui.pane))
  await ui.activate(ui.ai, 'Space')
  await expect(ui.status).toContainText('1 000')
  expect((await readNote(page, app.origin, created.id)).enabled).toBe(false)
  await ui.activate(ui.ai, 'Space')
  await expect(ui.status).toHaveText('Сохранено')
  await ui.changeTheme('dark')
  await ui.action('Удалить из памяти')
  await expect(ui.pane.getByRole('status').filter({ hasText: 'Запись удалена из памяти' })).toHaveText('Запись удалена из памяти')
  await expect(ui.row(created.title)).toBeHidden()
  await ui.activate(ui.button('Отменить', ui.pane), 'Space')
  await expect(ui.row(created.title)).toContainText('Вводная строка')
  await expect(ui.row(created.title)).not.toContainText('Черновик')
  await createNote(page, app.origin, 'Встречи', 'Указывать время начала и окончания.', refs.projects, true)
  await createNote(page, app.origin, 'Подготовка', 'Обновить чертежи и проверить макет.', refs.projects)
  await expect(ui.row('Подготовка')).toBeVisible()
  await expectContrast(ui.row('Подготовка').getByText('Обновить чертежи и проверить макет.'))
  await ui.screenshot('dark', 'section-memory')
  await ui.changeTheme('light')
  await expectContrast(ui.row('Подготовка').getByText('Обновить чертежи и проверить макет.'))
  await ui.screenshot('light', 'section-memory')

  await ui.activate(ui.button('Проекты', ui.pane))
  await ui.section('Идеи')
  await ui.openMemory()
  await expect(ui.row(created.title)).toBeHidden()
  await ui.profile()
  await expect(ui.row(profileTitle)).toBeVisible()
  await expect(ui.row(created.title)).toBeHidden()
})

test('Память сохраняет вкладку и фокус при возврате, показывает правила одним списком и изолирует разделы', async ({ app, page, isMobile }, testInfo) => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Финансы', ref: 'finance' },
    { op: 'createCollection', sectionId: '$finance', name: 'Счета', ref: 'accounts' },
    { op: 'createCollection', sectionId: '$finance', name: 'Операции', ref: 'operations' },
    { op: 'addField', collectionId: '$operations', name: 'Описание', type: 'text', ref: 'description' },
    { op: 'setTitleField', collectionId: '$operations', fieldId: '$description' },
    { op: 'createRecord', collectionId: '$operations', values: { $description: 'Пополнение вклада' } },
    { op: 'createSection', name: 'Зал', ref: 'gym' },
  ], { pool: app.pool, clientId: randomUUID(), source: 'Тест навигации памяти' })
  const ui = controls(page, isMobile, testInfo.project.name)
  await login(page, app)
  const shortAmounts = 'Короткие суммы'
  const shortAmountsText = '37 означает 37 тысяч.'
  const bankQuestions = 'Вопросы к банку'
  const switchDescription = 'Выключенное правило остаётся в памяти'
  await createNote(page, app.origin, 'Погашение кредитов', 'Перевод на счёт кредитов ещё не платёж. Долг меняется в день списания.', refs.finance, true)
  await createNote(page, app.origin, shortAmounts, shortAmountsText, refs.finance, true)
  const movable = await createNote(page, app.origin, bankQuestions, bankQuestions, refs.finance)
  await createNote(page, app.origin, 'Восстановление', 'Отдыхать между подходами две минуты.', refs.gym)
  await ui.section('Финансы')

  const tabs = page.getByTestId('section-data').getByRole('tablist')
  const records = page.getByTestId('records')
  const list = ui.pane.getByRole('list')
  const shortAmountsRow = ui.row(shortAmounts)
  const bankQuestionsRow = ui.row(bankQuestions)
  await expect(tabs.getByRole('tab')).toHaveText(['Обзор', 'Счета', 'Операции'])

  async function expectMemoryList() {
    await expect(ui.heading('Память')).toBeVisible()
    await expect(ui.button('Финансы', ui.pane)).toBeVisible()
    await expect(ui.add).toHaveText('Добавить')
    await expect(tabs).toBeHidden()
    await expect(records).toBeHidden()
    await expect(list.getByTestId('note-row')).toHaveCount(3)
    await expect(ui.pane.getByRole('heading', { level: 2 })).toHaveCount(0)
    await expect(shortAmountsRow).toContainText(shortAmountsText)
    await expect(shortAmountsRow).toHaveAccessibleDescription('')
    await expect(bankQuestionsRow).toHaveText(bankQuestions)
    await expect(bankQuestionsRow).toHaveAccessibleDescription('Правило выключено')
    await expect(bankQuestionsRow.getByText(bankQuestions, { exact: true })).toHaveClass(/\btext-muted\b/)
    await expect(ui.pane.getByText('ИИ учитывает', { exact: true })).toHaveCount(0)
  }

  async function returnFromEntry(sectionTab: string, method: 'button' | 'browser', row: Locator) {
    if (method === 'browser') await page.goBack()
    else await ui.activate(ui.button('Память', ui.pane))
    await expect(ui.heading('Память')).toBeVisible()
    await expect(row).toBeFocused()
    if (method === 'browser') await page.goBack()
    else await ui.activate(ui.button('Финансы', ui.pane))
    await expect(ui.pane).toBeHidden()
    await expect(ui.sectionMenu).toBeFocused()
    await expect(ui.tab(sectionTab)).toHaveAttribute('aria-selected', 'true')
  }

  await test.step('Из обзора работают кнопки возврата и история браузера', async () => {
    for (const theme of ['light', 'dark'] as const) {
      await ui.changeTheme(theme)
      await ui.openSectionMenu()
      await ui.screenshot(theme, 'section-menu', true)
      await ui.selectMemory()
      await expectMemoryList()
      if (!isMobile) {
        await expect(ui.heading('Память')).toBeFocused()
        await page.keyboard.press('Tab')
        await expect(list.getByRole('button').first()).toBeFocused()
      }
      await expectContrast(ui.heading('Память'))
      await expectContrast(shortAmountsRow.getByText(shortAmountsText, { exact: true }))
      await ui.screenshot(theme, 'memory-list')
      await ui.activate(shortAmountsRow)
      await expect(ui.status).toHaveText('Сохранено')
      await expect(ui.ai).toBeChecked()
      await expect(ui.ai).toHaveAccessibleDescription(switchDescription)
      await expectContrast(ui.pane.getByText(switchDescription, { exact: true }))
      await ui.screenshot(theme, 'memory-entry')
      await returnFromEntry('Обзор', theme === 'light' ? 'button' : 'browser', shortAmountsRow)
    }
  })

  await test.step('Оба способа возврата восстанавливают вторую таблицу', async () => {
    if (isMobile) await ui.activate(ui.tab('Операции'))
    else {
      await ui.tab('Обзор').focus()
      await page.keyboard.press('ArrowRight')
      await expect(ui.tab('Счета')).toBeFocused()
      await page.keyboard.press('ArrowRight')
      await expect(ui.tab('Операции')).toBeFocused()
    }
    await expect(ui.tab('Операции')).toHaveAttribute('aria-selected', 'true')
    for (const method of ['button', 'browser'] as const) {
      await expect(records).toContainText('Пополнение вклада')
      await ui.openMemory()
      await expectMemoryList()
      await ui.activate(bankQuestionsRow)
      await expect(ui.ai).not.toBeChecked()
      await returnFromEntry('Операции', method, bankQuestionsRow)
      await expect(records).toContainText('Пополнение вклада')
    }
  })

  await test.step('Переключатель меняет правило в общем списке', async () => {
    await ui.openMemory()
    await ui.activate(bankQuestionsRow)
    await ui.activate(ui.ai, 'Space')
    await expect(ui.ai).toBeChecked()
    await expect(ui.status).toHaveText('Сохранено')
    const stored = await db(app.pool).select({ enabled: rules.enabled, sectionId: rules.sectionId, text: rules.text })
      .from(rules).where(eq(rules.id, movable.id))
    expect(stored).toEqual([{ enabled: true, sectionId: refs.finance, text: bankQuestions }])
    await ui.activate(ui.button('Память', ui.pane))
    await expect(bankQuestionsRow).toBeFocused()
    await expect(bankQuestionsRow).toHaveAccessibleDescription('')
    await expect(list.getByTestId('note-row')).toHaveCount(3)
    await ui.activate(bankQuestionsRow)
    await ui.activate(ui.ai, 'Space')
    await expect(ui.status).toHaveText('Сохранено')
    await page.goBack()
    await expect(bankQuestionsRow).toBeFocused()
    await expect(bankQuestionsRow).toHaveAccessibleDescription('Правило выключено')
    await ui.activate(ui.button('Финансы', page.getByRole('navigation', { name: 'Разделы', exact: true })))
    await expect(ui.tab('Операции')).toHaveAttribute('aria-selected', 'true')
    await ui.section('Зал')
    await ui.openMemory()
    await expect(ui.row('Восстановление')).toBeVisible()
    await expect(list.getByTestId('note-row')).toHaveCount(1)
    await expect(shortAmountsRow).toBeHidden()
    await expect(bankQuestionsRow).toBeHidden()
  })
})

test('При ошибке сохранения памяти повтор и меню доступны по отдельности', async ({ app, page, isMobile }, testInfo) => {
  const sectionName = 'Мастерская'
  const { refs } = await applyPlan([
    { op: 'createSection', name: sectionName, ref: 'workshop' },
  ], { pool: app.pool, clientId: randomUUID(), source: 'Тест повторного сохранения памяти' })
  const ui = controls(page, isMobile, testInfo.project.name)
  await login(page, app)
  await ui.changeTheme('light')
  const title = 'Проверка помещения'
  const duplicate = 'Проверять освещение перед открытием.'
  const existing = await createNote(page, app.origin, 'Утренний обход', duplicate, refs.workshop, true)
  const draft = await createNote(page, app.origin, title, duplicate, refs.workshop)
  await ui.section(sectionName)
  await ui.openMemory()
  await ui.activate(ui.row(title))
  await expect(ui.status).toHaveText('Сохранено')

  await ui.activate(ui.ai, 'Space')
  await expect(ui.pane.getByRole('status')).toHaveText('Запись в памяти с таким текстом уже учитывается.')
  expect((await readNote(page, app.origin, draft.id)).enabled).toBe(false)
  const retry = ui.button('Повторить', ui.pane)
  const actions = ui.button('Действия с записью в памяти', ui.pane)
  await expect(retry).toBeVisible()
  await expect(actions).toBeVisible()
  await page.evaluate(async () => { await document.fonts.ready })

  const retryBox = (await retry.boundingBox())!
  const actionsBox = (await actions.boundingBox())!
  const retryTextRight = await retry.evaluate((button) => {
    const range = document.createRange()
    range.selectNodeContents(button)
    return range.getBoundingClientRect().right
  })
  expect(Math.min(retryBox.width, retryBox.height)).toBeGreaterThanOrEqual(44)
  expect(Math.min(actionsBox.width, actionsBox.height)).toBeGreaterThanOrEqual(44)
  expect(retryBox.x + retryBox.width).toBeLessThanOrEqual(actionsBox.x)
  expect(retryTextRight, 'Текст кнопки «Повторить» не должен заходить на меню').toBeLessThanOrEqual(actionsBox.x)

  await page.screenshot({
    path: `.data/screenshots/clean/${testInfo.project.name}/memory-save-error.png`,
    animations: 'disabled', caret: 'hide',
  })
  await ui.activate(actions, 'ArrowDown')
  await expect(ui.menuItem('Удалить из памяти')).toBeDisabled()
  await page.keyboard.press('Escape')
  await expect(actions).toBeFocused()

  await updateNote(page, app.origin, existing.id, existing.version, 'Закрывать окна в конце дня.')
  await expect(retry).toBeVisible()
  const isWrite = (request: Request) => request.method() === 'POST' && new URL(request.url()).pathname === '/api/notes'
  const lostResponse = Promise.withResolvers<Request>()
  await page.route('**/api/notes', async (route) => {
    if (!isWrite(route.request())) return route.fallback()
    const response = await route.fetch()
    expect(response.ok()).toBe(true)
    lostResponse.resolve(route.request())
    await route.abort('failed')
  })
  await ui.activate(retry)
  const committed = await lostResponse.promise
  await expect(ui.status).toContainText('Черновик остался на этом устройстве')
  expect((await readNote(page, app.origin, draft.id)).version).toBe(draft.version + 1)

  await page.unroute('**/api/notes')
  const repeatedWrite = page.waitForRequest(isWrite)
  await ui.activate(retry)
  expect((await repeatedWrite).postDataJSON()).toEqual(committed.postDataJSON())
  await expect(ui.status).toHaveText('Сохранено')
  if (!isMobile) await expect(ui.status).toBeFocused()
  await expect(ui.ai).toBeChecked()
  expect(await readNote(page, app.origin, draft.id)).toMatchObject({ enabled: true, version: draft.version + 1 })
})

test('Журнал объединяет автосохранения и возвращает запись в памяти к тексту до открытия', async ({ app, page, isMobile }, testInfo) => {
  const ui = controls(page, isMobile, testInfo.project.name)
  await login(page, app)
  const title = 'Перед встречей'
  const original = 'Сверить список тем.'
  const note = await createNote(page, app.origin, title, original)
  await ui.profile()
  await ui.activate(ui.row(title))
  const read = async () => (await readNote(page, app.origin, note.id)).text
  await ui.edit('Первый вариант.')
  await expect.poll(read).toBe('Первый вариант.')
  await ui.text.fill('Подготовить чертежи.')
  await expect.poll(read).toBe('Подготовить чертежи.')
  await ui.activate(ui.button('Готово', ui.pane))
  await ui.activate(ui.button('Профиль', ui.pane))
  await ui.activate(ui.settings)
  await ui.activate(ui.menuItem('Журнал'))
  const journal = page.getByRole('dialog', { name: 'Журнал', exact: true })
  const item = journal.getByTestId('journal-entry').filter({ hasText: 'Изменена 1 запись в памяти' })
  await expect(journal.getByTestId('journal-entry')).toHaveCount(2)
  await expect(item).toContainText(title)
  await expect(item.getByTestId('journal-section')).toHaveText('Профиль')
  await ui.activate(ui.button('Изменена 1 запись в памяти', item))
  await expect(item.getByTestId('outcome-details')).toContainText(original + ' → Подготовить чертежи.')
  await expect(item).not.toContainText('Первый вариант.')
  await expect(item.getByTestId('outcome-usage')).toHaveCount(0)
  await ui.activate(ui.button('Отменить', item))
  await expect(journal.getByText('Отменено', { exact: true })).toBeVisible()
  expect(await read()).toBe(original)
})

test('Черновик переживает перезагрузку, конфликт требует явного выбора', async ({ app, context, page, isMobile }, testInfo) => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Проекты', ref: 'projects' },
    { op: 'createSection', name: 'Идеи' },
  ], { pool: app.pool, clientId: randomUUID(), source: 'Тест черновика' })
  const ui = controls(page, isMobile, testInfo.project.name)
  await login(page, app)
  const noteTitle = 'Подготовка'
  const original = 'Исходный текст.'
  const note = await createNote(page, app.origin, noteTitle, original, refs.projects!)
  await ui.section('Проекты')
  await ui.openMemory()
  await ui.activate(ui.row(noteTitle))
  await expect(ui.status).toHaveText('Сохранено')
  const local = 'Мой локальный черновик.'
  const draftKeys = () => page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith('noteai:note-draft:')))
  const blockWrite = (request: Request) => request.method() === 'POST' && new URL(request.url()).pathname === '/api/notes'
  await page.route('**/api/notes', route => blockWrite(route.request()) ? route.abort('failed') : route.fallback())
  await context.setOffline(true)
  await ui.edit(local)
  await expect(ui.status).toContainText('Черновик сохранён на устройстве')
  await expect.poll(async () => (await draftKeys()).length).toBe(1)
  await ui.activate(ui.button('Память', ui.pane))
  await ui.activate(ui.button('Проекты', ui.pane))
  await ui.section('Идеи')
  await ui.openMemory()
  await expect(ui.row(noteTitle)).toBeHidden()
  await context.setOffline(false)
  await page.reload()
  await ui.section('Проекты')
  await ui.openMemory()
  await expect(ui.row(noteTitle)).toContainText('Черновик')
  await expect(ui.row(noteTitle)).toContainText(local)
  expect((await readNote(page, app.origin, note.id)).text).toBe(original)

  await page.unroute('**/api/notes')
  await ui.activate(ui.row(noteTitle))
  await expect(ui.status).toHaveText('Сохранено')
  expect((await readNote(page, app.origin, note.id)).text).toBe(local)
  await expect.poll(async () => (await draftKeys()).length).toBe(0)

  const posted = Promise.withResolvers<Request>()
  const resolveRequest = Promise.withResolvers<undefined>()
  await page.route('**/api/notes', async (route) => {
    if (!blockWrite(route.request())) return route.fallback()
    posted.resolve(route.request())
    await resolveRequest.promise
    await route.continue()
  })
  const browserText = 'Моя правка после подключения.'
  const otherText = 'Правка другой сессии.'
  const current = await readNote(page, app.origin, note.id)
  let firstEditId: string | undefined
  try {
    await ui.edit(browserText)
    firstEditId = (await posted.promise).postDataJSON().editId
    await updateNote(page, app.origin, note.id, current.version, otherText)
  }
  finally { resolveRequest.resolve(undefined) }
  const conflict = ui.pane.getByTestId('note-conflict')
  await expect(ui.status).toHaveText('Запись в памяти изменилась')
  await expect(conflict.getByRole('region', { name: 'Ваш черновик' })).toContainText(browserText)
  await expect(conflict.getByRole('region', { name: 'Текущая версия' })).toContainText(otherText)
  expect((await readNote(page, app.origin, note.id)).text).toBe(otherText)
  await ui.changeTheme('light')
  await ui.screenshot('light', 'conflict')
  const resolution = page.waitForRequest(blockWrite)
  await ui.activate(ui.button('Сохранить мой вариант', conflict))
  expect((await resolution).postDataJSON().editId).not.toBe(firstEditId)
  await expect(conflict).toBeHidden()
  await expect(ui.status).toHaveText('Сохранено')
  await expect(ui.button('Память', ui.pane)).toBeFocused()
  expect((await readNote(page, app.origin, note.id)).text).toBe(browserText)
  await expect.poll(async () => (await draftKeys()).length).toBe(0)
})

test('Предложения из раздела можно принять в профиль или отклонить', async ({ app, page, isMobile }, testInfo) => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Проекты', ref: 'projects' },
  ], { pool: app.pool, clientId: randomUUID(), source: 'Тест предложения' })
  const ui = controls(page, isMobile, testInfo.project.name)
  await login(page, app)
  await ui.section('Проекты')
  const chat = page.getByTestId('chat-pane')
  if (isMobile) await ui.activate(ui.button('Открыть чат', chat))
  const input = chat.getByRole('textbox', { name: 'Сообщение', exact: true })
  const reply = (answer: string) => chat.getByTestId('assistant-message').filter({ hasText: answer })
  const sends: Request[] = []
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/messages') sends.push(request)
  })
  async function send(scenario: typeof declinedRule, prompt: string) {
    await input.fill(scenario.question)
    await ui.activate(ui.button('Отправить'))
    const card = reply(scenario.answer).getByTestId('rule-suggestion')
    await expect(card).toHaveCount(1)
    await expect(card.getByText(prompt, { exact: true })).toBeVisible()
    await expectContrast(card.getByText(scenario.text, { exact: true }))
    return card
  }
  await ui.changeTheme('light')
  const card = await send(acceptedRule, 'Запомнить в профиле?')
  await ui.screenshot('light', 'suggestion')
  const posted = Promise.withResolvers<Request>()
  const proceed = Promise.withResolvers<undefined>()
  await page.route('**/api/notes/suggestion', async (route) => {
    posted.resolve(route.request())
    await proceed.promise
    await route.continue()
  }, { times: 1 })
  try {
    await ui.activate(ui.button('Запомнить', card))
    expect((await posted.promise).postDataJSON()).toEqual({
      messageId: await reply(acceptedRule.answer).getAttribute('data-message-id'), decision: 'accept',
    })
    await ui.activate(ui.button('Новый чат'))
    await expect(card).toBeHidden()
  }
  finally { proceed.resolve(undefined) }
  await expect.poll(() => listNotes(page, app.origin)).toEqual(expect.arrayContaining([
    expect.objectContaining({ title: acceptedRule.title, sectionId: null, enabled: true, createdBy: 'ai' }),
  ]))
  await ui.activate(ui.button('Прошлые чаты'))
  await ui.activate(ui.button(acceptedRule.question, page.getByRole('dialog', { name: 'Прошлые чаты', exact: true })))
  await expect(reply(acceptedRule.answer).getByTestId('turn-outcome')).toContainText('Добавлена 1 запись в памяти')
  await expect(card).toBeHidden()

  await ui.changeTheme('dark')
  if (isMobile) await ui.activate(ui.button('К данным раздела', chat))
  await ui.openMemory()
  if (isMobile) await ui.activate(ui.button('Открыть чат', chat))
  await expect(reply(acceptedRule.answer)).toBeVisible()
  const rejected = await send(declinedRule, 'Запомнить для «Проекты»?')
  await ui.screenshot('dark', 'suggestion')
  await ui.activate(ui.button('Не надо', rejected), 'Space')
  await expect(rejected).toBeHidden()
  if (!isMobile) await expect(reply(declinedRule.answer)).toBeFocused()
  expect(sends).toHaveLength(2)
  const sent = await db(app.pool).select({ text: messages.text, chatId: messages.chatId, sectionId: chats.sectionId })
    .from(messages).innerJoin(chats, eq(chats.id, messages.chatId))
    .where(inArray(messages.text, [acceptedRule.question, declinedRule.question])).orderBy(messages.position)
  const originalChatId = sent[0]?.chatId
  expect(sends[1]!.postDataJSON()).toMatchObject({ chatId: originalChatId, sectionId: refs.projects })
  expect(sent).toEqual([
    { text: acceptedRule.question, chatId: originalChatId, sectionId: refs.projects },
    { text: declinedRule.question, chatId: originalChatId, sectionId: refs.projects },
  ])
  if (isMobile) await ui.activate(ui.button('К данным раздела', chat))
  await expect(ui.heading('Память')).toBeVisible()
  await ui.profile()
  await expect(ui.row(acceptedRule.title)).toBeVisible()
  await expect(ui.row(acceptedRule.title)).toHaveAccessibleDescription('')
  await expect(ui.row(declinedRule.title)).toBeHidden()
  await ui.activate(ui.settings)
  await ui.activate(ui.menuItem('Журнал'))
  const journal = page.getByRole('dialog', { name: 'Журнал', exact: true })
  await expect(journal.getByTestId('journal-entry').filter({ hasText: acceptedRule.question })).toContainText('Добавлена 1 запись в памяти')
  await expect(journal.getByTestId('journal-entry').filter({ hasText: declinedRule.question })).toContainText('Ничего не изменено')
})
