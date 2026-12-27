import { randomUUID } from 'node:crypto'
import type { Locator, Page } from '@playwright/test'
import type { EntryCommand, EntryDetail, EntryResult } from '../shared/planner'
import { expect, test } from './server'

const headers = { 'X-NoteAI': '1' }
const entriesPath = '/api/planner/entries'
const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })
const notebook = (page: Page) => page.getByTestId('notebook')
const editor = (page: Page) => page.getByTestId('planner-editor')
const title = (page: Page) => editor(page).getByRole('textbox', { name: 'Заголовок', exact: true })
const textField = (page: Page) => editor(page).getByTestId('notebook-editor')
  .locator('.cm-content[role="textbox"][aria-label="Текст заметки"]')
const status = (page: Page) => page.getByTestId('entry-save-status')

async function changeEntry(page: Page, origin: string, command: EntryCommand) {
  const response = await page.request.post(origin + entriesPath, {
    headers, data: { clientId: randomUUID(), commands: [command] },
  })
  await expect(response).toBeOK()
  const { entries } = await response.json() as EntryResult
  return entries[0]!
}

async function readEntry(page: Page, origin: string, id: string) {
  const response = await page.request.get(origin + entriesPath, { headers, params: { id } })
  await expect(response).toBeOK()
  const { entry } = await response.json() as EntryDetail
  return entry
}

async function seedNote(page: Page, app: { origin: string, password: string }, title: string, body: string) {
  const signedIn = await page.request.post(`${app.origin}/api/auth/login`, { headers, data: { password: app.password } })
  await expect(signedIn).toBeOK()
  const note = await changeEntry(page, app.origin, { op: 'create', area: 'notes', title, body })
  await page.goto(app.origin)
  return note
}

async function showNotebook(page: Page) {
  const nav = page.getByRole('navigation', { name: 'Разделы', exact: true })
  if (!await notebook(page).isVisible()) await button(nav, 'Заметки').click()
  await expect(notebook(page)).toBeVisible()
}

async function openNote(page: Page, id: string, noteTitle: string) {
  await showNotebook(page)
  await notebook(page).locator(`[data-open-entry="${id}"]`).press('Enter')
  await expect(title(page)).toHaveValue(noteTitle)
  await expect(textField(page)).toBeVisible()
}

async function expectSaved(page: Page, origin: string, id: string, body: string) {
  await expect.poll(async () => (await readEntry(page, origin, id)).body).toBe(body)
  await expect(status(page)).toHaveText('Сохранено')
}

test('Markdown отображается внутри редактора без внешних загрузок, просмотр сохраняет текст и версию', async ({ app, page }) => {
  const probeOrigin = 'https://notebook-probe.invalid'
  const noteTitle = 'Журнал оттисков'
  const source = [
    '  Копия журнала с выезда.  ',
    '',
    '# Эскизы',
    '',
    '**Отпечаток**',
    '',
    '`образец`',
    '',
    '- [x] Сверить края',
    '',
    '| Материал | Номер |',
    '| --- | --- |',
    '| Бумага | 7 |',
    '|  | 8 |',
    '',
    '[Ссылка со сценарием](javascript:void(0))',
    `![Внешняя схема](${probeOrigin}/markdown.png)`,
    `<img src="${probeOrigin}/raw.png" alt="Разметка">`,
    '<mark data-notebook-probe="raw">Служебная пометка</mark>',
    '',
    '  ',
    '',
  ].join('\r\n')
  const { id, version } = await seedNote(page, app, noteTitle, source)
  expect(await readEntry(page, app.origin, id)).toMatchObject({ body: source, version })
  const imageRequests: string[] = []
  const writes: string[] = []
  page.on('request', (request) => {
    if (new URL(request.url()).origin === probeOrigin) imageRequests.push(request.url())
    if (request.url() === app.origin + entriesPath && request.method() === 'POST') writes.push(request.url())
  })

  await openNote(page, id, noteTitle)
  const body = textField(page)
  await expect(body.getByRole('heading', { name: 'Эскизы', exact: true })).toBeVisible()
  await expect(body.locator('strong')).toHaveText('Отпечаток')
  await expect(body.locator('code')).toHaveText('образец')
  await expect(body.getByRole('checkbox')).toBeChecked()
  await expect(body.getByRole('table').getByRole('cell', { name: 'Бумага', exact: true })).toBeVisible()
  await expect(body.getByRole('table').getByRole('row').last().getByRole('cell')).toHaveText(['', '8'])
  await expect(body.locator('.cm-line').filter({ hasText: 'Служебная пометка' })).toBeVisible()
  // CodeMirror оставляет у границ виджетов пустые img для движения каретки.
  await expect(body.locator('img:not(.cm-widgetBuffer), img[src], img[srcset], [data-notebook-probe="raw"], [href^="javascript:" i]')).toHaveCount(0)

  const boldLine = body.locator('.cm-line').filter({ hasText: 'Отпечаток' })
  await boldLine.click()
  await expect(body).toBeFocused()
  await expect(boldLine).toContainText('**Отпечаток**', { useInnerText: true })
  await page.keyboard.press('Control+Home')
  await expect(boldLine.locator('strong')).toHaveText('Отпечаток')
  await expect(boldLine).not.toContainText('**', { useInnerText: true })
  await page.keyboard.press('Escape')
  await expect(body).not.toBeFocused()
  await expect(status(page)).toHaveText('Сохранено')
  await button(editor(page), 'Заметки').click()
  await expect(notebook(page)).toBeVisible()

  expect(await readEntry(page, app.origin, id)).toMatchObject({ body: source, version })
  expect(writes).toEqual([])
  expect(imageRequests).toEqual([])
})

test('Вставка 100 000 знаков кириллицы, отмена и повтор сохраняются и переживают перезагрузку', async ({ app, page }) => {
  const noteTitle = 'Опись образцов'
  const initial = 'Исходный перечень.'
  const firstLine = '**Начало описи**\n'
  const lastLine = '\nОтчёт завершён.'
  const row = 'Образец осмотрен. Маркировка сверена.\n'
  const middleLength = 100_000 - firstLine.length - lastLine.length
  const pasted = firstLine + row.repeat(Math.ceil(middleLength / row.length)).slice(0, middleLength) + lastLine
  const { id } = await seedNote(page, app, noteTitle, initial)

  await openNote(page, id, noteTitle)
  const body = textField(page)
  await body.click()
  await page.keyboard.press('Control+a')
  await body.evaluate((element, value) => {
    const data = new DataTransfer()
    data.setData('text/plain', value)
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
  }, pasted)
  await expectSaved(page, app.origin, id, pasted)

  await page.keyboard.press('Control+z')
  await expect(body).toHaveText(initial)
  await expectSaved(page, app.origin, id, initial)
  await page.keyboard.press('Control+Shift+KeyZ')
  await expectSaved(page, app.origin, id, pasted)

  await page.reload()
  await openNote(page, id, noteTitle)
  await expect(body.locator('strong')).toHaveText('Начало описи')
  await body.locator('strong').click()
  await page.keyboard.press('Control+End')
  await expect(body.getByText('Отчёт завершён.', { exact: true })).toBeVisible()
  expect((await readEntry(page, app.origin, id)).body).toBe(pasted)
})

test('Редактор восстанавливает черновик после обрыва связи и сохраняет его по выбору при конфликте версий', async ({ app, page }) => {
  const noteTitle = 'План витрины'
  const initial = 'Первая раскладка'
  const local = 'Выставить голубые образцы'
  const remote = 'Выставить белые образцы'
  const { id, version } = await seedNote(page, app, noteTitle, initial)
  await openNote(page, id, noteTitle)

  const endpoint = app.origin + entriesPath
  await page.route(endpoint, route => route.abort('internetdisconnected'))
  await textField(page).click()
  await page.keyboard.press('Control+a')
  await page.keyboard.insertText(local)
  await expect(status(page)).toContainText('Черновик остался')
  expect(await readEntry(page, app.origin, id)).toMatchObject({ body: initial, version })

  await button(editor(page), 'Заметки').click()
  await expect(notebook(page)).toBeVisible()
  await page.reload()
  await showNotebook(page)
  await notebook(page).getByText('Черновик', { exact: true }).click()
  await expect(title(page)).toHaveValue(noteTitle)
  await expect(textField(page)).toHaveText(local)
  await expect(status(page)).toContainText('Черновик остался')

  const updated = await changeEntry(page, app.origin, { op: 'update', id, expectedVersion: version, body: remote })
  await page.unroute(endpoint)
  await button(editor(page), 'Повторить').click()
  const conflict = editor(page).getByTestId('entry-conflict')
  await expect(conflict).toContainText(local)
  await expect(conflict).toContainText(remote)
  expect(await readEntry(page, app.origin, id)).toMatchObject({ body: remote, version: updated.version })
  await button(conflict, 'Сохранить мой вариант').click()
  await expect(conflict).toBeHidden()
  await expectSaved(page, app.origin, id, local)
  expect((await readEntry(page, app.origin, id)).version).toBe(updated.version + 1)
})

test('Составной ввод сохраняет кириллицу, Ctrl+К по физической клавише открывает поиск из текста', async ({ app, page }) => {
  const { id } = await seedNote(page, app, 'Набор', 'Цвет')
  await openNote(page, id, 'Набор')
  const body = textField(page)
  await body.click()
  await page.keyboard.press('Control+End')
  const input = await page.context().newCDPSession(page)
  try {
    await input.send('Input.imeSetComposition', { text: ' зел', selectionStart: 4, selectionEnd: 4 })
    await input.send('Input.insertText', { text: ' зелёный' })
  }
  finally {
    await input.detach()
  }
  await expectSaved(page, app.origin, id, 'Цвет зелёный')
  await body.dispatchEvent('keydown', { code: 'KeyK', key: 'л', ctrlKey: true })
  const query = page.getByRole('combobox', { name: 'Поиск по заметкам' })
  await expect(query).toBeFocused()
  await query.fill('зелёный')
  await expect(page.getByRole('option', { name: /Набор/ })).toBeVisible()
  await query.dispatchEvent('keydown', { key: 'Enter', isComposing: true })
  await expect(query).toBeFocused()
  await query.press('Escape')
  await expect(query).toBeHidden()
  await expect(body).toHaveText('Цвет зелёный')
})

test('Нижняя панель форматирует касанием и возвращает фокус в текст заметки', async ({ app, page, isMobile }) => {
  const noteTitle = 'Упаковка для отправки'
  const initial = 'Подписать пакет'
  const { id } = await seedNote(page, app, noteTitle, initial)
  await openNote(page, id, noteTitle)
  const body = textField(page)
  const toolbar = page.getByRole('toolbar', { name: 'Оформление', exact: true })
  await expect(toolbar).toBeHidden()

  if (!isMobile) {
    await body.click()
    await expect(body).toBeFocused()
    await expect(toolbar).toBeHidden()
    return
  }

  await body.getByText(initial, { exact: true }).tap()
  await expect(body).toBeFocused()
  await expect(toolbar).toBeInViewport()
  expect((await toolbar.boundingBox())!.y).toBeGreaterThan(page.viewportSize()!.height * 0.75)
  await page.keyboard.press('Control+a')
  await button(toolbar, 'Жирный').tap()
  await expect(body).toBeFocused()
  await expect(body).toHaveText('**Подписать пакет**', { useInnerText: true })
  await button(toolbar, 'Дело').tap()
  await expect(body).toBeFocused()
  await expect(body).toHaveText('- [ ] **Подписать пакет**', { useInnerText: true })
  await expectSaved(page, app.origin, id, '- [ ] **Подписать пакет**')

  await title(page).tap()
  await expect(title(page)).toBeFocused()
  await expect(toolbar).toBeHidden()
})
