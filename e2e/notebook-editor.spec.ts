import { deflateSync } from 'node:zlib'
import type { Page } from '@playwright/test'
import { pngChunk, uint32 } from '../tests/image-fixtures'
import { button, editor, entriesPath, entry, noteText as textField, openNote, openNotebook, readEntry, seedEntries, status, title, writeEntries } from './entries'
import { type App, expect, openPanel, test } from './server'

async function seedNote(page: Page, app: Pick<App, 'origin' | 'password'>, title: string, body: string) {
  const { entries } = await seedEntries(page, app, [{ op: 'create', area: 'notes', title, body }])
  return entries[0]!
}

async function expectSaved(page: Page, origin: string, id: string, body: string) {
  await expect.poll(async () => (await readEntry(page.request, origin, id)).entry.body).toBe(body)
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
  expect((await readEntry(page.request, app.origin, id)).entry).toMatchObject({ body: source, version })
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
  await expect(body.getByText('Служебная пометка', { exact: false })).toBeVisible()
  await expect(body.locator('img[src], img[srcset], [data-notebook-probe="raw"], [href^="javascript:" i]')).toHaveCount(0)

  await body.locator('strong').click()
  await expect(body).toBeFocused()
  await expect(body.getByText('**Отпечаток**', { exact: true })).toBeVisible()
  await page.keyboard.press('Control+Home')
  await expect(body.locator('strong')).toHaveText('Отпечаток')
  await page.keyboard.press('Escape')
  await expect(body).not.toBeFocused()
  await expect(status(page)).toHaveText('Сохранено')
  await openNotebook(page)

  expect((await readEntry(page.request, app.origin, id)).entry).toMatchObject({ body: source, version })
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
  expect((await readEntry(page.request, app.origin, id)).entry.body).toBe(pasted)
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
  expect((await readEntry(page.request, app.origin, id)).entry).toMatchObject({ body: initial, version })

  await openNotebook(page)
  await page.reload()
  await openNotebook(page)
  const panel = await openPanel(page)
  await panel.getByRole('button', { name: /План витрины Черновик/ }).click()
  await expect(title(page)).toHaveValue(noteTitle)
  await expect(textField(page)).toHaveText(local)
  await expect(status(page)).toContainText('Черновик остался')

  const { entries: [updated] } = await writeEntries(page.request, app.origin, [{ op: 'update', id, expectedVersion: version, body: remote }])
  app.allowApiFailure(entriesPath, 409)
  await page.unroute(endpoint)
  await button(editor(page), 'Повторить').click()
  const conflict = editor(page).getByTestId('entry-conflict')
  await expect(conflict).toContainText(local)
  await expect(conflict).toContainText(remote)
  expect((await readEntry(page.request, app.origin, id)).entry).toMatchObject({ body: remote, version: updated!.version })
  await button(conflict, 'Сохранить мой вариант').click()
  await expect(conflict).toBeHidden()
  await expectSaved(page, app.origin, id, local)
  expect((await readEntry(page.request, app.origin, id)).entry.version).toBe(updated!.version + 1)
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
  const query = page.getByRole('searchbox', { name: 'Поиск', exact: true })
  await expect(query).toBeFocused()
  await query.fill('зелёный')
  await expect(page.getByRole('option', { name: /Набор/ })).toBeVisible()
  await query.dispatchEvent('keydown', { key: 'Enter', isComposing: true })
  await expect(query).toBeFocused()
  await query.press('Escape')
  await expect(query).toBeHidden()
  await expect(body).toBeFocused()
  await expect(body).toHaveText('Цвет зелёный')
})

test('Нижняя панель форматирует касанием и возвращает фокус в текст заметки', { tag: '@touch' }, async ({ app, page }) => {
  const noteTitle = 'Упаковка для отправки'
  const initial = 'Подписать пакет'
  const { id } = await seedNote(page, app, noteTitle, initial)
  await openNote(page, id, noteTitle)
  const body = textField(page)
  const toolbar = page.getByRole('toolbar', { name: 'Оформление', exact: true })
  await expect(toolbar).toBeHidden()

  await body.getByText(initial, { exact: true }).tap()
  await expect(body).toBeFocused()
  await expect(toolbar).toBeVisible()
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

test('Изображение прикрепляется к заметке, сохраняется и открывается в просмотре', async ({ app, page }) => {
  const name = 'Схема разворота'
  const file = 'эскиз.png'
  const width = 128
  const height = 80
  const picture = Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    pngChunk('IHDR', Buffer.concat([uint32(width), uint32(height), Buffer.from([8, 2, 0, 0, 0])])),
    pngChunk('IDAT', deflateSync(Buffer.alloc(height * (1 + width * 3)))),
    pngChunk('IEND'),
  ])
  const { id } = await seedNote(page, app, name, 'Вариант для печати.')
  await openNote(page, id, name)

  const chooser = page.waitForEvent('filechooser')
  await button(editor(page), 'Добавить картинку или файл').click()
  await (await chooser).setFiles({ name: file, mimeType: 'image/png', buffer: picture })
  const preview = button(textField(page), 'Открыть ' + file)
  await expect(preview.getByRole('img', { name: file, exact: true })).toHaveJSProperty('naturalWidth', width)
  await expectSaved(page, app.origin, id, 'Вариант для печати.\n![[' + file + ']]\n')

  // Дерево уже доступно, пока Главная ещё загружает каталог.
  const home = Promise.withResolvers<undefined>()
  await page.route('**/api/home', async (route) => {
    await home.promise
    await route.continue()
  })
  try {
    await page.reload()
    await entry(await openNotebook(page), id).click()
  }
  finally { home.resolve(undefined) }
  await expect(title(page)).toHaveValue(name)
  await preview.click()
  const viewer = page.getByRole('dialog', { name: file, exact: true })
  await expect(viewer.getByRole('img', { name: file, exact: true })).toHaveJSProperty('naturalWidth', width)
  const downloading = page.waitForEvent('download')
  await viewer.getByRole('link', { name: 'Скачать', exact: true }).click()
  const download = await downloading
  expect(download.suggestedFilename()).toBe(file)
  expect(await download.failure()).toBeNull()
  await button(viewer, 'Закрыть').click()
  await expect(viewer).toBeHidden()
  await expect(preview).toBeFocused()
})
