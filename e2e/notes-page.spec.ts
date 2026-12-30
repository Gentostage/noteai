import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import { db } from '../server/db'
import { chats, messages } from '../server/db/schema'
import { applyPlan, changeEntries, describeCatalog } from '../server/engine'
import { heldNotePhrase, locateNotePhrase, noteTitle, openNotePhrase } from './chat-scenario'
import { button, editor, entryAction, noteText, openNote, openNotebook, seedEntries, title, writeEntries } from './entries'
import { closeChat, expect, openApp, openChat, openPanel, openSection, test } from './server'

const notes = (page: Page) => page.getByRole('main', { name: 'Список заметок' })
const recent = (page: Page) => notes(page).getByRole('region', { name: 'Недавние' })
const pinned = (page: Page) => notes(page).getByRole('region', { name: 'Закреплённые' })
const conversation = (page: Page) => page.getByTestId('chat-messages')
const links = (page: Page) => conversation(page).getByRole('link')

async function say(page: Page, phrase: string) {
  await openChat(page)
  await page.getByRole('textbox', { name: 'Сообщение', exact: true }).fill(phrase)
  await button(page.getByTestId('composer'), 'Отправить').click()
}

test('Страница заметок открывается отдельно от дерева и сохраняет адрес, список и прокрутку', async ({ app, page, isMobile }) => {
  const context = (days: number) => ({
    pool: app.pool, now: new Date(Date.now() - days * 86_400_000), clientId: randomUUID(), source: 'Тест списка',
  })
  const { refs } = await changeEntries([
    { op: 'create', folder: true, title: 'В мастерской', ref: 'studio' },
    { op: 'create', folder: true, title: 'Театр', ref: 'play' },
    { op: 'create', title: 'Палитра красок', parentId: '$studio', ref: 'colors' },
    { op: 'create', title: 'Список сцен', parentId: '$play', ref: 'scenes' },
    { op: 'create', title: 'Эскиз декораций', parentId: '$play' },
    { op: 'create', title: 'Бумага для макета', parentId: '$studio' },
  ], context(5))
  await changeEntries([
    { op: 'pin', id: refs.colors, expectedVersion: 1, pinned: true },
    { op: 'pin', id: refs.scenes, expectedVersion: 1, pinned: true },
    { op: 'create', title: 'Раскладка деталей на листе', parentId: refs.studio },
  ], context(1))
  await changeEntries([
    { op: 'create', title: 'Порядок выхода', parentId: refs.play },
    { op: 'create', title: 'Идеи для выходных', area: 'notes' },
  ], context(0))
  await openApp(page, app)
  const panel = await openPanel(page)
  const chevron = button(panel, 'Дерево заметок')
  const expanded = await chevron.getAttribute('aria-expanded')
  await chevron.press('Enter')
  await expect(chevron).toHaveAttribute('aria-expanded', String(expanded !== 'true'))
  await expect(page.getByTestId('home-page')).toBeVisible()
  if (expanded === 'true') await chevron.press('Enter')
  const notesButton = button(panel, 'Заметки')
  await expect(notesButton).toBeEnabled()
  await notesButton.press('Enter')
  if (isMobile) await expect(panel).toBeHidden()
  else await expect(notesButton).toHaveAttribute('aria-current', 'page')
  await expect(page).toHaveURL(/\?page=notes$/)
  await expect(pinned(page).getByRole('listitem')).toHaveCount(2)
  await page.reload()
  await expect(recent(page).getByRole('listitem')).toHaveCount(5)
  await expect(button(recent(page), 'Раскладка деталей на листе')).toContainText('вчера')
  await expect(button(pinned(page), 'Палитра красок')).toContainText('В мастерской')
  await expect(button(recent(page), 'Палитра красок')).toHaveCount(0)
  await expect(page.getByPlaceholder('Спросите или запишите…')).toBeEnabled()
  await page.evaluate(() => document.fonts.ready)
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme })
    await expect.poll(() => page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(colorScheme === 'dark')
    await page.screenshot({ path: test.info().outputPath('notes-' + colorScheme + '.png'), animations: 'disabled' })
  }
  await writeEntries(page.request, app.origin, Array.from({ length: 35 }, (_, i) => ({
    op: 'create', area: 'notes', title: 'Лист ' + (i + 1),
  })))
  await expect(recent(page).getByRole('listitem')).toHaveCount(30)
  await button(notes(page), 'Ещё').click()
  await expect(recent(page).getByRole('listitem')).toHaveCount(40)
  const row = button(recent(page), 'Эскиз декораций')
  await row.scrollIntoViewIfNeeded()
  const position = await notes(page).evaluate(node => node.scrollTop)
  expect(position).toBeGreaterThan(0)
  await row.click()
  await expect(title(page)).toHaveValue('Эскиз декораций')
  await page.goBack()
  await expect(row).toBeFocused()
  await expect(recent(page).getByRole('listitem')).toHaveCount(40)
  await expect.poll(() => notes(page).evaluate(node => node.scrollTop)).toBe(position)
  await page.goBack()
  await expect(page.getByTestId('home-page')).toBeVisible()
})

test('Пустой список, закрепление на странице, в редакторе и дереве сразу видны в другом окне', async ({ app, page, isMobile }) => {
  await openApp(page, app)
  await openSection(page, 'Заметки')
  await button(notes(page), 'Создать заметку').click()
  await expect(title(page)).toBeFocused()
  await expect(noteText(page)).toBeEditable()
  const name = 'Карточки образцов'
  await title(page).fill(name)
  await expect(page.getByTestId('entry-save-status')).toContainText('Сохранено')
  await expect(noteText(page)).toBeEditable()
  await page.goBack()
  await expect(button(recent(page), name)).toBeVisible()
  const other = await app.otherPage()
  await openApp(other, app)
  await openSection(other, 'Заметки')
  await expect(button(recent(other), name)).toBeVisible()
  await button(recent(page), 'Меню: ' + name).click()
  await page.getByRole('menuitem', { name: 'Закрепить', exact: true }).click()
  await expect(button(pinned(other), name)).toBeVisible()
  await button(pinned(page), name).click()
  await entryAction(page, 'Открепить')
  await expect(button(recent(other), name)).toBeVisible()
  await page.goBack()
  const tree = await openNotebook(page)
  await button(tree, 'Меню: ' + name).click()
  await page.getByRole('menuitem', { name: 'Закрепить', exact: true }).click()
  await expect(button(pinned(other), name)).toBeVisible()
  if (isMobile) await page.goBack()
  await expect(button(pinned(page), name)).toBeVisible()
  await button(page.getByRole('banner'), 'Новая заметка').click()
  await expect(title(page)).toHaveValue('')
  await title(page).fill('Новая выкройка')
  await expect(page.getByTestId('entry-save-status')).toContainText('Сохранено')
  await entryAction(page, 'Закрепить')
  await expect(button(pinned(other), 'Новая выкройка')).toBeVisible()
})

test('Запись и поиск дают ссылки, «открой» переносит только отправителя, Назад возвращает в чат', async ({ app, page, isMobile }) => {
  await openApp(page, app)
  await openSection(page, 'Заметки')
  await say(page, 'Запиши заметку «Схема подсветки»: Проверить лампы перед открытием.')
  await expect(links(page)).toHaveText([noteTitle])
  await expect(editor(page)).toBeHidden()
  await links(page).click()
  await expect(title(page)).toHaveValue(noteTitle)
  await expect(noteText(page)).toContainText('Проверить лампы перед открытием.')
  await expect(noteText(page)).not.toBeEditable()
  await expect(conversation(page)).toBeVisible({ visible: !isMobile })
  await page.goBack()
  await expect(conversation(page)).toBeVisible()
  await say(page, locateNotePhrase)
  await expect(links(page)).toHaveText([noteTitle, noteTitle])
  await expect(conversation(page).getByTestId('assistant-message').last()).toContainText('Вот «' + noteTitle + '».')
  await expect(editor(page)).toBeHidden()
  const other = await app.otherPage()
  await openApp(other, app)
  await openSection(other, 'Заметки')
  await openChat(other)
  await expect(links(other)).toHaveCount(2)
  await say(page, openNotePhrase)
  await expect(title(page)).toHaveValue(noteTitle)
  await expect(conversation(page)).toBeVisible({ visible: !isMobile })
  await expect(links(other)).toHaveCount(3)
  await expect(editor(other)).toBeHidden()
  await page.goBack()
  await expect(links(page)).toHaveCount(3)
  await expect(editor(page)).toBeHidden()
  await page.reload()
  await openChat(page)
  await expect(links(page)).toHaveCount(3)
  await expect(editor(page)).toBeHidden()
  const { notes: section } = await describeCatalog({ pool: app.pool })
  const { rows } = await app.pool.query('select section_id from app.chats where not archived')
  expect(rows).toEqual([{ section_id: section!.id }])
})

test('Возврат на исходную страницу до конца ответа оставляет ссылку без перехода', async ({ app, page }) => {
  await seedEntries(page, app, [{ op: 'create', area: 'notes', title: noteTitle }])
  await openSection(page, 'Заметки')
  await say(page, heldNotePhrase)
  await app.draft
  await closeChat(page)
  await openSection(page, 'Главная')
  await openSection(page, 'Заметки')
  await openChat(page)
  await app.completeResponse()
  await expect(links(page)).toHaveText([noteTitle])
  await expect(editor(page)).toBeHidden()
})

test('После переподключения остаётся только ссылка, переименование и удаление обновляют ответ', async ({ app, page }) => {
  const { refs } = await seedEntries(page, app, [{ op: 'create', area: 'notes', title: noteTitle, ref: 'note' }])
  await openSection(page, 'Заметки')
  await say(page, heldNotePhrase)
  await app.draft
  const status = page.getByTestId('connection-status')
  await page.evaluate(() => window.dispatchEvent(new Event('offline')))
  await expect(status).toHaveText('Нет связи')
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect(status).toHaveText('На связи')
  await app.completeResponse()
  await expect(links(page)).toHaveText([noteTitle])
  await expect(editor(page)).toBeHidden()
  const id = refs.note!
  const renamed = 'Лампы (сцена 2)'
  await writeEntries(page.request, app.origin, [{ op: 'update', id, expectedVersion: 1, title: renamed }])
  await expect(links(page)).toHaveText([renamed])
  await writeEntries(page.request, app.origin, [{ op: 'delete', id, expectedVersion: 2 }])
  await expect(links(page)).toHaveCount(0)
  await expect(conversation(page).getByTestId('assistant-message')).toContainText(noteTitle)
})

test('Фокус в редакторе защищает текущую запись от автоматического перехода @desktop', async ({ app, page }) => {
  const { refs } = await seedEntries(page, app, [
    { op: 'create', title: noteTitle, area: 'notes' },
    { op: 'create', title: 'Черновой набросок', area: 'notes', ref: 'draft' },
  ])
  await openNote(page, refs.draft!)
  await say(page, heldNotePhrase)
  await app.draft
  await title(page).focus()
  await app.completeResponse()
  await expect(links(page)).toHaveText([noteTitle])
  await expect(title(page)).toBeFocused()
  await expect(title(page)).toHaveValue('Черновой набросок')
})

test('Ссылки из разговора на Главной открывают раздел, вкладку и заметку с возвратом к месту чтения', async ({ app, page, isMobile }) => {
  const { pool } = app
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Постановки', ref: 'stage' },
    { op: 'createCollection', name: 'Декорации', sectionId: '$stage', ref: 'props' },
    { op: 'addField', collectionId: '$props', name: 'Описание', type: 'text' },
  ], { pool, clientId: randomUUID(), source: 'Тест переходов' })
  const note = await changeEntries([{ op: 'create', area: 'notes', title: 'Площадка', ref: 'hall' }],
    { pool, clientId: randomUUID(), source: 'Тест переходов' })
  const chatId = randomUUID()
  const questionId = randomUUID()
  const list = Array.from({ length: 60 }, (_, i) => 'Сцена ' + (i + 1)).join('\n')
  await db(pool).insert(chats).values({ id: chatId, title: 'Подготовка спектакля' })
  await db(pool).insert(messages).values([
    { id: questionId, chatId, clientId: randomUUID(), role: 'user', status: 'done', text: 'Что подготовить?' },
    { chatId, replyTo: questionId, role: 'assistant', status: 'done', resultKind: 'answer',
      text: list + '\nРаздел «Постановки», вкладка **Декорации**, заметка «Площадка».\n' + list,
      targets: [
        { kind: 'section', id: refs.stage!, label: 'Постановки' },
        { kind: 'collection', id: refs.props!, label: 'Декорации' },
        { kind: 'entry', id: note.refs.hall!, label: 'Площадка' },
      ] },
  ])
  // Ссылки должны обновляться и в уже прочитанной части предыдущей страницы.
  await db(pool).insert(messages).values(Array.from({ length: 20 }, (_, i) => {
    const id = randomUUID()
    return [
      { id, chatId, clientId: randomUUID(), role: 'user', status: 'done', text: 'Эпизод ' + (i + 1) },
      { chatId, replyTo: id, role: 'assistant', status: 'done', text: 'Проверили.' },
    ] satisfies (typeof messages.$inferInsert)[]
  }).flat())
  await openApp(page, app)
  await openChat(page)
  await button(conversation(page), 'Показать предыдущие').click()
  await expect(links(page)).toHaveText(['Постановки', 'Декорации', 'Площадка'])
  await links(page).first().evaluate(node => node.scrollIntoView({ block: 'center' }))
  const position = () => conversation(page).evaluate(node => node.scrollTop)
  const top = await position()
  expect(top).toBeGreaterThan(0)
  for (const [label, tab] of [['Постановки', 'Обзор'], ['Декорации', 'Декорации'], ['Площадка', null]] as const) {
    // Ссылки уже видны. При повторной проверке во время выезда чата
    // Playwright может сам выровнять ссылку по верхнему краю.
    await conversation(page).getByRole('link', { name: label }).click({ scroll: 'none' })
    if (tab) await expect(page.getByRole('tab', { name: tab, exact: true })).toHaveAttribute('aria-selected', 'true')
    else await expect(title(page)).toHaveValue(label)
    await expect(conversation(page)).toBeVisible({ visible: !isMobile })
    await page.goBack()
    await expect(links(page)).toHaveCount(3)
    await expect.poll(position).toBe(top)
  }
  await writeEntries(page.request, app.origin, [{ op: 'update', id: note.refs.hall!, expectedVersion: 1, title: 'Площадка у входа' }])
  await expect(links(page)).toHaveText(['Постановки', 'Декорации', 'Площадка у входа'])
})
