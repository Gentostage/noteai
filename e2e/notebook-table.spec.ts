import type { Locator, Page } from '@playwright/test'
import { png } from '../tests/image-fixtures'
import { button, editNote, editor, entriesPath, entryAction, noteText, openNote, readEntry, seedEntries, status, title, writeEntries } from './entries'
import { expect, test } from './server'

const table = (page: Page) => noteText(page).locator('.md-table > .md-table-grid > table')
const rows = (page: Page) => table(page).locator('tbody > tr')
const cell = (page: Page, row: number, col: number) => rows(page).nth(row).locator('td, th').nth(col)
const input = (page: Page) => table(page).locator('textarea.md-table-input')
const sample = '| Материал | Цвет |\n| --- | --- |\n| Бумага | Белый |\n| Картон | Серый |'

async function expectBody(page: Page, origin: string, id: string, body: string) {
  await expect.poll(async () => (await readEntry(page.request, origin, id)).entry.body).toBe(body)
  await expect(status(page)).toHaveText('Сохранено')
}

async function paste(cellInput: Locator, text: string) {
  await cellInput.evaluate((field, value) => {
    const clipboardData = new DataTransfer()
    clipboardData.setData('text/plain', value)
    field.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
  }, text)
}

test('Таблица из меню сохраняет Markdown вокруг, переносит фокус и отменяет правку из ячейки', { tag: '@desktop' }, async ({ app, page }) => {
  const prefix = 'Разворот  \n\n'
  const suffix = '\n\nДалее  дословно.\r\nПоследняя строка.\r'
  const { entries: [note] } = await seedEntries(page, app, [
    { op: 'create', area: 'notes', title: 'Оттиски', body: prefix + suffix },
  ])
  const id = note!.id
  await openNote(page, id)
  await editNote(page)
  const text = noteText(page)
  await text.press('ControlOrMeta+Home')
  await text.press('ArrowDown')
  await text.press('ArrowDown')
  await page.keyboard.insertText('/таб')
  await page.getByRole('listbox').getByRole('option', { name: 'Таблица', exact: true }).click()
  await expect(table(page)).toBeVisible()
  await expect(rows(page)).toHaveCount(3)
  await expect(cell(page, 0, 0).locator('textarea')).toBeFocused()

  const starter = '| Столбец 1 | Столбец 2 |\n| --- | --- |\n|  |  |\n|  |  |'
  const first = cell(page, 1, 0)
  await first.click()
  await expect(input(page)).toHaveCount(1)
  await expect(input(page)).toBeFocused()
  await page.keyboard.insertText('Лист')
  await expect(input(page)).toHaveValue('Лист')
  await input(page).press('Tab')
  await expect(cell(page, 1, 1).locator('textarea')).toBeFocused()
  await expect(first).toHaveText('Лист')
  await input(page).press('ControlOrMeta+z')
  await expect(first).toHaveText('')
  await expectBody(page, app.origin, id, prefix + starter + suffix)

  await first.click()
  await paste(input(page), 'Матовый|глянцевый\nлист')
  await expect(input(page)).toHaveValue('Матовый|глянцевый лист')
  await input(page).press('Tab')
  await expect(cell(page, 1, 1).locator('textarea')).toBeFocused()
  await expect(first).toHaveText('Матовый|глянцевый лист')
  await input(page).press('Shift+Tab')
  await expect(first.locator('textarea')).toBeFocused()
  await input(page).press('Tab')
  await input(page).press('Enter')
  await expect(cell(page, 2, 1).locator('textarea')).toBeFocused()
  const updated = starter.replace('|  |  |', '| Матовый\\|глянцевый лист |  |')
  await expectBody(page, app.origin, id, prefix + updated + suffix)

  await input(page).press('Tab')
  await expect(rows(page)).toHaveCount(4)
  await expect(cell(page, 3, 0).locator('textarea')).toBeFocused()
  await expect(input(page)).toHaveCount(1)
  await expect.poll(async () => {
    const body = (await readEntry(page.request, app.origin, id)).entry.body
    return [body.startsWith(prefix + updated + '\n'), body.endsWith(suffix)]
  }).toEqual([true, true])
})

test('На телефоне «Дальше» переключает ячейку, а меню строки вставляет соседнюю строку', { tag: '@touch' }, async ({ app, page }) => {
  const { entries: [note] } = await seedEntries(page, app, [{ op: 'create', area: 'notes', title: 'Цвета для печати', body: sample }])
  await openNote(page, note!.id)
  await editNote(page)
  await cell(page, 1, 0).tap()
  await expect(input(page)).toBeFocused()
  await input(page).fill('Лён')
  await button(page, 'Дальше').tap()
  await expect(cell(page, 1, 1).locator('textarea')).toBeFocused()
  await expect(cell(page, 1, 0)).toHaveText('Лён')
  await button(page, 'Строка').tap()
  await page.getByRole('menuitem', { name: 'Добавить ниже', exact: true }).tap()
  await expect(rows(page)).toHaveCount(4)
  await expect(cell(page, 3, 0)).toHaveText('Картон')
  await expect(cell(page, 2, 0)).toHaveText('')
  await expect(cell(page, 2, 1)).toHaveText('')
  await cell(page, 2, 1).tap()
  await input(page).fill('Зелёный')
  await button(page, 'Дальше').tap()
  await expect(cell(page, 3, 0).locator('textarea')).toBeFocused()
  await expect.poll(async () => (await readEntry(page.request, app.origin, note!.id)).entry.body).toMatch(
    /\| Лён \| Белый \|\n\| *\| Зелёный \|\n\| Картон \| Серый \|/,
  )
})

test('Поиск подсвечивает текст ячейки, ссылка открывает цель, вложение остаётся внутри таблицы', { tag: '@desktop' }, async ({ app, page }) => {
  const target = 'Паспорт пробы'
  const filename = 'схема.png'
  const { refs } = await seedEntries(page, app, [
    { op: 'create', area: 'notes', ref: 'target', title: target, body: 'Описание пробы' },
    { op: 'create', area: 'notes', ref: 'note', title: 'Материалы', body: sample + '\n\nПробная серия.' },
  ])
  const id = refs.note!
  await openNote(page, id)
  await editNote(page)
  await noteText(page).press('ControlOrMeta+End')
  const chooser = page.waitForEvent('filechooser')
  await button(editor(page), 'Добавить картинку или файл').click()
  await (await chooser).setFiles({ name: filename, mimeType: 'image/png', buffer: png() })
  const saved = () => readEntry(page.request, app.origin, id)
  await expect.poll(async () => (await saved()).files.map(file => file.name)).toContain(filename)
  await expect(status(page)).toHaveText('Сохранено')
  const { entry } = await saved()
  const body = [
    '| Образец | Сведения |', '| --- | --- |',
    '| Матовая | [[Паспорт пробы\\|паспорт]] |', '| Лицевая | ![[схема.png]] |', '', 'Пробная серия.',
  ].join('\n')
  await writeEntries(page.request, app.origin, [{ op: 'update', id, expectedVersion: entry.version, body }])
  await expect(cell(page, 1, 0)).toHaveText('Матовая')

  await entryAction(page, 'Найти и заменить')
  const search = page.getByRole('search', { name: 'Поиск внутри заметки' })
  await search.getByRole('textbox', { name: 'Найти в заметке' }).fill('матовая')
  await expect(search.getByRole('status')).toHaveText('1 из 1')
  await expect(cell(page, 1, 0).locator('.note-match-current')).toHaveText('Матовая')
  await expect(table(page)).toBeVisible()
  await expect(input(page)).toHaveCount(0)
  await button(search, 'Закрыть поиск').click()
  await button(editor(page), 'Просмотр').click()
  const file = button(cell(page, 2, 1), 'Открыть ' + filename)
  await expect(file.getByRole('img', { name: filename, exact: true })).toHaveJSProperty('naturalWidth', 3)
  await cell(page, 1, 1).getByRole('link', { name: 'паспорт', exact: true }).click()
  await expect(title(page)).toHaveValue(target)
  expect((await saved()).entry.body).toBe(body)
})

test('Ячейка сохраняет textarea и выделение при внешней правке, а составной ввод переживает конфликт', { tag: '@desktop' }, async ({ app, page }) => {
  const { entries: [note] } = await seedEntries(page, app, [{ op: 'create', area: 'notes', title: 'Сверка материалов', body: sample }])
  const { id, version } = note!
  const saved = () => readEntry(page.request, app.origin, id)
  const update = (expectedVersion: number, body: string, title?: string) =>
    writeEntries(page.request, app.origin, [{ op: 'update', id, expectedVersion, body, title }])
  const writes: string[] = []
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url() === app.origin + entriesPath) writes.push(request.postData() ?? '')
  })

  await openNote(page, id)
  await editNote(page)
  await cell(page, 1, 0).click()
  const active = input(page)
  await expect(active).toBeFocused()
  await active.evaluate((field: HTMLTextAreaElement) => field.setSelectionRange(1, 4, 'backward'))
  const node = await active.elementHandle()
  const current = () => node.evaluate((field: HTMLTextAreaElement) => ({
    focused: field.isConnected && document.activeElement === field,
    start: field.selectionStart, end: field.selectionEnd, direction: field.selectionDirection,
  }))
  const preceding = 'Примечание.\n\n'
  const initial = preceding + sample.replace('Серый', 'Синий').replace('Бумага', 'Крафт Бумага')
  const { entries: [outside] } = await update(version, initial, 'Сверка материалов уточнена')
  await expect(title(page)).toHaveValue('Сверка материалов уточнена')
  await expect(cell(page, 2, 1)).toHaveText('Синий')
  await expect(active).toHaveValue('Крафт Бумага')
  await expect.poll(current).toEqual({ focused: true, start: 7, end: 10, direction: 'backward' })

  await active.evaluate((field: HTMLTextAreaElement) => {
    field.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    field.value = 'Промежуточный набор'
    field.setSelectionRange(13, 13)
    field.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertCompositionText', isComposing: true }))
  })
  const actual = initial.replace('Крафт Бумага', 'Удалённая правка')
  const remoteVersion = outside!.version + 1
  const received = page.waitForResponse(async (response) => {
    const url = new URL(response.url())
    return response.ok() && response.request().method() === 'GET'
      && url.pathname === entriesPath && url.searchParams.get('id') === id
      && (await response.json()).entry.version === remoteVersion
  })
  await update(outside!.version, actual)
  await received
  await expect(active).toHaveValue('Промежуточный набор')
  expect(await current()).toMatchObject({ focused: true, start: 13, end: 13 })
  expect(writes).toEqual([])
  expect((await saved()).entry).toMatchObject({ body: actual, version: remoteVersion })

  const local = 'Готовый набор'
  await active.evaluate((field: HTMLTextAreaElement, value) => {
    field.value = value
    field.setSelectionRange(value.length, value.length)
    field.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertCompositionText', isComposing: true, data: value }))
    field.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: value }))
  }, local)
  const conflict = editor(page).getByTestId('entry-conflict')
  await expect(conflict).toContainText('Удалённая правка')
  await expect(conflict).toContainText(local)
  expect((await saved()).entry).toMatchObject({ body: actual, version: remoteVersion })
  await button(conflict, 'Сохранить мой вариант').click()
  await expect(conflict).toBeHidden()
  await expectBody(page, app.origin, id, initial.replace('Крафт Бумага', local))
  expect(writes.some(body => body.includes('Промежуточный набор'))).toBe(false)
})

test('У последней таблицы переносятся цели ссылок, стрелки выводят в текст и добавляют границу ровно один раз', { tag: '@desktop' }, async ({ app, page }) => {
  const name = 'Справочник'
  const first = '[[План\\|схема]]'
  const raw = 'До\n\n| Ссылка | Комментарий |\n| --- | --- |\n| ' + first + ' | Один |\n| ' + first + ' | Два |'
  const { refs } = await seedEntries(page, app, [
    { op: 'create', area: 'notes', title: 'План', ref: 'a' },
    { op: 'create', area: 'notes', title: 'План', ref: 'b' },
    { op: 'create', area: 'notes', title: name, ref: 'source', body: raw,
      links: [{ at: raw.indexOf('[['), targetId: '$a' }, { at: raw.lastIndexOf('[['), targetId: '$b' }] },
  ])
  const targets = async () => (await readEntry(page.request, app.origin, refs.source!)).links.map(link => link.targetId)
  await openNote(page, refs.source!, name)
  await editNote(page)
  await cell(page, 2, 1).click()
  await button(page, 'Строка').click()
  await page.getByRole('menuitem', { name: 'Поднять', exact: true }).click()
  await expect.poll(targets).toEqual([refs.b, refs.a])
  await input(page).press('ControlOrMeta+z')
  await expect.poll(targets).toEqual([refs.a, refs.b])
  await expectBody(page, app.origin, refs.source!, raw)
  await cell(page, 2, 1).click()
  await input(page).press('End')
  await page.keyboard.type(' 2 3')
  await input(page).press('ArrowDown')
  await expect(noteText(page)).toBeFocused()
  await page.keyboard.insertText('После')
  await expectBody(page, app.origin, refs.source!, raw.replace('Два', 'Два 2 3') + '\n\nПосле')
  await page.reload()
  await expect(rows(page)).toHaveCount(3)
  await expect(noteText(page).locator('.cm-line').filter({ hasText: 'После' })).toBeVisible()
})
