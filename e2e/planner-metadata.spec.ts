import { today } from '@internationalized/date'
import type { Page, Request } from '@playwright/test'
import type { EntryCommand, EntryResult } from '../shared/planner'
import { button, editor, entriesPath, entryAction, noteText, openTasks, readEntry, seedEntries, status, taskText, title } from './entries'
import { expect, openApp, test } from './server'

const timeZone = 'Europe/Moscow'
const upcoming = (page: Page) => page.getByTestId('home-upcoming-item')
const flag = (page: Page) => button(editor(page), 'Важное')
const eventsReady = (page: Page) => page.waitForResponse(response => new URL(response.url()).pathname === '/api/events' && response.ok())
const entryWrite = (request: Request): { editId?: string, commands: EntryCommand[] } | undefined =>
  request.method() === 'POST' && new URL(request.url()).pathname === entriesPath ? request.postDataJSON() : undefined

test('Важность меняется между окнами и не переставляет дела на Главной', async ({ app, page }) => {
  const day = today(timeZone)
  const first = 'Подписать пакеты'
  const second = 'Забрать эскизы'
  const edited = 'Забрать готовые эскизы'
  const [, { refs }] = await Promise.all([eventsReady(page), seedEntries(page, app, [
    { op: 'create', title: first, startDate: day.add({ days: 1 }).toString(), done: false },
    { op: 'create', title: second, startDate: day.add({ days: 2 }).toString(), done: false, ref: 'second' },
  ])])
  await expect(upcoming(page)).toHaveText([new RegExp(first), new RegExp(second)])
  const other = await app.otherPage()
  await Promise.all([eventsReady(other), openApp(other, app)])
  for (const window of [page, other]) {
    await upcoming(window).filter({ hasText: second }).click()
    await expect(flag(window)).toHaveAttribute('aria-pressed', 'false')
  }

  const editing = Promise.withResolvers<Request>()
  const release = Promise.withResolvers<undefined>()
  const endpoint = app.origin + entriesPath
  app.allowApiFailure(entriesPath, 409)
  let delayed = false
  await page.route(endpoint, async (route) => {
    const request = route.request()
    if (!delayed && entryWrite(request)?.commands.some(command =>
      command.op === 'update' && command.id === refs.second && command.title === edited)) {
      delayed = true
      editing.resolve(request)
      await release.promise
    }
    await route.continue()
  })

  try {
    await title(page).fill(edited)
    const write = entryWrite(await editing.promise)
    expect(write?.editId).toBeTruthy()
    expect(write?.commands[0]).not.toHaveProperty('important')
    const metadata = other.waitForRequest(request => entryWrite(request)?.commands.some(command =>
      command.op === 'update' && command.important === true) ?? false)
    await flag(other).click()
    expect(entryWrite(await metadata)?.editId).toBeUndefined()
    await expect(flag(other)).toHaveAttribute('aria-pressed', 'true')
  }
  finally { release.resolve(undefined) }

  await expect(flag(page)).toHaveAttribute('aria-pressed', 'true')
  await expect(title(page)).toHaveValue(edited)
  await expect(status(page)).toHaveText('Сохранено')
  await expect(title(other)).toHaveValue(edited)
  expect((await readEntry(page.request, app.origin, refs.second!)).entry).toMatchObject({ title: edited, important: true })
  await button(editor(page), 'Главная').click()
  await expect(upcoming(page)).toHaveText([new RegExp(first), new RegExp(edited)])
  await expect(upcoming(page).nth(0).getByRole('img', { name: 'Важное' })).toHaveCount(0)
  await expect(upcoming(page).nth(1).getByRole('img', { name: 'Важное' })).toBeVisible()
})

test('Редактор назначает общие теги и открывает копию ветки с прежней ссылкой', async ({ app, page }) => {
  const day = today(timeZone).add({ days: 1 }).toString()
  const original = 'Сверить макет'
  const edited = 'Сверить новый макет'
  const body = 'Вариант [[Эскиз|из заметки]].'
  const { refs } = await seedEntries(page, app, [
    { op: 'create', area: 'boards', title: 'Оформление', folder: true, ref: 'board' },
    { op: 'create', area: 'boards', title: 'В работе', folder: true, parentId: '$board', ref: 'column' },
    { op: 'create', area: 'boards', title: 'Обложка', parentId: '$column', addTags: ['Бумага'] },
    { op: 'create', area: 'notes', title: 'Эскиз', body: 'Рамка вокруг рисунка.', ref: 'note' },
    { op: 'create', area: 'notes', title: 'Эскиз', body: 'Другой вариант.' },
    { op: 'create', title: original, body, links: [{ at: 8, targetId: '$note' }],
      startDate: day, done: false, important: true, ref: 'original' },
    { op: 'create', title: 'Полный размер', parentId: '$original', startDate: day, done: true, addTags: ['Бумага'] },
    { op: 'create', title: 'Открытие', startDate: day, addTags: ['Бумага'] },
  ])
  await upcoming(page).filter({ hasText: original }).click()
  await expect(flag(page)).toHaveAttribute('aria-pressed', 'true')
  await button(editor(page), 'Теги').click()
  const field = page.getByRole('textbox', { name: 'Найти или создать тег' })
  await field.fill('Печать')
  await field.press('Enter')
  await expect(button(page, 'Печать')).toHaveAttribute('aria-pressed', 'true')
  await expect(field).toHaveValue('')
  await button(page, 'Печать').click()
  await expect(button(page, 'Печать')).toHaveAttribute('aria-pressed', 'false')
  await field.fill('бумага')
  await field.press('Enter')
  await expect(button(page, 'Бумага')).toHaveAttribute('aria-pressed', 'true')
  await expect(field).toHaveValue('')
  await button(page, 'Настройки тега «Бумага»').click()
  await button(page, 'Удалить').click()
  const confirm = page.getByRole('dialog', { name: 'Удалить тег «Бумага»?', exact: true })
  await expect(confirm).toHaveAccessibleDescription('Карточек 1 · Дел 3 · Заметок 0')
  await button(confirm, 'Отмена').click()
  await field.press('Escape')
  await expect(field).toBeHidden()

  // Копируем сразу после изменения, пока сохранение текста ещё может выполняться.
  await title(page).fill(edited)
  const copied = page.waitForResponse(response => entryWrite(response.request())?.commands.some(command => command.op === 'copy') ?? false)
  await entryAction(page, 'Сделать копию')
  const response = await copied
  expect(response.status()).toBe(200)
  expect(entryWrite(response.request())?.editId).toBeUndefined()
  const { refs: copies } = await response.json() as EntryResult
  expect(copies.copy).not.toBe(refs.original)
  await expect(title(page)).toHaveValue(edited + ', копия')
  await expect(button(editor(page), 'Теги Бумага')).toBeVisible()
  await expect(flag(page)).toHaveAttribute('aria-pressed', 'true')
  const copy = await readEntry(page.request, app.origin, copies.copy!)
  expect(copy.entry).toMatchObject({ body, startDate: day, done: false })
  expect(copy.children).toMatchObject([{ title: 'Полный размер', startDate: day, done: false, tags: ['Бумага'] }])
  expect(copy.links).toMatchObject([{ targetId: refs.note }])
  await taskText(page).getByRole('link', { name: 'из заметки', exact: true }).click()
  await expect(title(page)).toHaveValue('Эскиз')
  await expect(noteText(page)).toHaveText('Рамка вокруг рисунка.')
})

test('Перенос записи в заметки открывает прежний редактор заметки', async ({ app, page }) => {
  const name = 'Схема рамки'
  const body = 'Линия вдоль верхнего края.'
  const { refs } = await seedEntries(page, app, [
    { op: 'create', title: name, body, important: true, addTags: ['Оформление'], ref: 'entry' },
  ])
  const tasks = await openTasks(page)
  await tasks.getByText(name, { exact: true }).click()
  await expect(flag(page)).toHaveAttribute('aria-pressed', 'true')
  await entryAction(page, 'Перенести в заметки')
  await expect(title(page)).toHaveValue(name)
  await expect(noteText(page)).toHaveText(body)
  await expect(noteText(page)).not.toBeEditable()
  await expect(flag(page)).toHaveCount(0)
  await expect(button(editor(page), 'Отобрать по тегу «Оформление»')).toBeVisible()
  const note = (await readEntry(page.request, app.origin, refs.entry!)).entry
  expect(note.area).toBe('notes')
  expect(note.important).not.toBe(true)
  expect(note.tags).toEqual(['Оформление'])
  await button(editor(page), 'Редактировать').click()
  await expect(noteText(page)).toBeEditable()
})
