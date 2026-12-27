import { randomUUID } from 'node:crypto'
import type { APIRequestContext, Locator, Page } from '@playwright/test'
import type { EntryCommand, EntryDetail, EntryResult } from '../shared/planner'
import { expect, test } from './server'

const headers = { 'X-NoteAI': '1' }
const path = '/api/planner/entries'
const notebook = (page: Page) => page.getByTestId('notebook')
const editor = (page: Page) => page.getByTestId('planner-editor')
const text = (page: Page) => page.getByTestId('notebook-editor').getByRole('textbox', { name: 'Текст заметки' })

async function signIn(request: APIRequestContext, app: { origin: string, password: string }) {
  const response = await request.post(app.origin + '/api/auth/login', { headers, data: { password: app.password } })
  await expect(response).toBeOK()
}

async function write(request: APIRequestContext, origin: string, commands: EntryCommand[]) {
  const response = await request.post(origin + path, { headers, data: { clientId: randomUUID(), commands } })
  await expect(response).toBeOK()
  return await response.json() as EntryResult
}

async function read(request: APIRequestContext, origin: string, id: string) {
  const response = await request.get(origin + path, { headers, params: { id } })
  await expect(response).toBeOK()
  return await response.json() as EntryDetail
}

async function openNote(page: Page, origin: string, id: string) {
  await page.goto(origin)
  if (!await notebook(page).isVisible()) {
    await page.getByRole('navigation', { name: 'Разделы', exact: true })
      .getByRole('button', { name: 'Заметки', exact: true }).click()
  }
  await notebook(page).locator(`[data-open-entry="${id}"]`).press('Enter')
  await expect(text(page)).toBeVisible()
}

async function selection(line: Locator) {
  return line.evaluate((el) => {
    const selection = document.getSelection()!
    return {
      anchor: el.contains(selection.anchorNode) ? selection.anchorOffset : -1,
      head: el.contains(selection.focusNode) ? selection.focusOffset : -1,
      text: selection.toString(),
    }
  })
}

test('Выделение в заголовке сохраняется при удалённой правке', async ({ app, page, request }) => {
  await signIn(page.request, app)
  await signIn(request, app)
  const title = 'Каталог выставки'
  const { entries } = await write(request, app.origin, [{ op: 'create', area: 'notes', title, body: 'Пробный набор' }])
  const { id, version } = entries[0]!
  await openNote(page, app.origin, id)
  const heading = editor(page).getByRole('textbox', { name: 'Заголовок', exact: true })
  await heading.focus()
  await heading.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(8, 16, 'backward'))
  const prefix = 'Новый '
  await write(request, app.origin, [{ op: 'update', id, expectedVersion: version, title: prefix + title + ' готов' }])
  await expect(heading).toHaveValue(prefix + title + ' готов')
  await expect(heading).toBeFocused()
  await expect.poll(() => heading.evaluate((el: HTMLTextAreaElement) => ({
    text: el.value.slice(el.selectionStart, el.selectionEnd), direction: el.selectionDirection,
  }))).toEqual({ text: 'выставки', direction: 'backward' })
})

test('Чужие правки сохраняют каретку, выделение, прокрутку и локальную отмену', async ({ app, page, request }) => {
  await signIn(page.request, app)
  await signIn(request, app)
  const title = 'Раскладка образцов'
  const label = 'Подпись к оттиску'
  const local = ' добавлена'
  const row = 'Лист осмотрен. Маркировка и формат сверены.\n'
  const rows = row.repeat(1100)
  const tail = '\n' + rows
  const initial = rows + label + tail
  const { entries } = await write(request, app.origin, [{ op: 'create', area: 'notes', title, body: initial }])
  const { id, version } = entries[0]!
  const writes: string[] = []
  page.on('request', (request) => {
    if (request.url() === app.origin + path && request.method() === 'POST') writes.push(request.url())
  })
  const saved = () => read(request, app.origin, id)
  const update = (expectedVersion: number, body: string, title: string) =>
    write(request, app.origin, [{ op: 'update', id, expectedVersion, body, title }])
  const expected = async (version: number, body: string) => {
    await expect.poll(async () => (await saved()).entry).toMatchObject({ version, body })
    await expect(page.getByTestId('entry-save-status')).toHaveText('Сохранено')
  }
  await openNote(page, app.origin, id)
  const body = text(page)
  const scroller = editor(page).locator('.overflow-y-auto.overscroll-contain')
  const line = body.locator('.cm-line').filter({ hasText: label })
  await scroller.evaluate(el => { el.scrollTop = (el.scrollHeight - el.clientHeight) / 2 })
  await expect(line).toBeInViewport()
  await line.click()
  await page.keyboard.press('End')
  await page.keyboard.insertText(local)
  await expected(version + 1, rows + label + local + tail)
  const lineText = label + local
  const position = await line.evaluate(el => el.getBoundingClientRect().top)
  const samePosition = async () => {
    await expect.poll(async () => Math.abs(await line.evaluate(el => el.getBoundingClientRect().top) - position)).toBeLessThan(3)
  }
  await expect.poll(() => selection(line)).toEqual({ anchor: lineText.length, head: lineText.length, text: '' })
  const heading = editor(page).getByRole('textbox', { name: 'Заголовок', exact: true })
  const prefix = 'Вступление\nПроверка\n'
  const suffix = 'Итог записи.\n'
  const annotation = 'Эскиз: '
  const annotated = annotation + lineText
  await update(version + 1, prefix + rows + annotated + tail + suffix, 'Раскладка образцов уточнена')
  await expect(heading).toHaveValue('Раскладка образцов уточнена')
  await expect(line).toHaveText(annotated)
  await samePosition()
  await expect(body).toBeFocused()
  await expect.poll(() => selection(line)).toEqual({ anchor: annotated.length, head: annotated.length, text: '' })

  await page.keyboard.press('Shift+Home')
  await expect.poll(() => selection(line)).toEqual({ anchor: annotated.length, head: 0, text: annotated })
  const secondPrefix = 'Черновой план со списком исправлений. '.repeat(5) + '\n' + prefix
  const secondTail = tail + suffix + 'Проверено.\n'
  const comment = 'Цвет. '
  await update(version + 2, secondPrefix + rows + comment + annotated + secondTail, 'Раскладка образцов проверена')
  await expect(heading).toHaveValue('Раскладка образцов проверена')
  await expect(line).toHaveText(comment + annotated)
  await samePosition()
  await expect(body).toBeFocused()
  await expect.poll(() => selection(line)).toEqual({ anchor: comment.length + annotated.length, head: comment.length, text: annotated })
  expect(writes).toHaveLength(1)

  await page.keyboard.press('Control+z')
  const withoutLocal = secondPrefix + rows + comment + annotation + label
  await expected(version + 4, withoutLocal + secondTail)
  const thirdTail = secondTail + 'В архив.\n'
  await update(version + 4, withoutLocal + thirdTail, 'Раскладка образцов в архиве')
  await expect(heading).toHaveValue('Раскладка образцов в архиве')
  await page.keyboard.press('Control+Shift+KeyZ')
  await expected(version + 6, withoutLocal + local + thirdTail)
  expect(writes).toHaveLength(3)
})

test('Локальные отмена и повтор учитывают сдвиг ссылок после чужой правки', async ({ app, page, request }) => {
  await signIn(page.request, app)
  await signIn(request, app)
  const name = 'Образец переплёта'
  const previous = `См. [[${name}|местную ссылку]].`
  const tail = '\nЛист для пояснений.'
  const { refs } = await write(request, app.origin, [
    { op: 'create', area: 'notes', ref: 'a', title: name },
    { op: 'create', area: 'planner', ref: 'b', title: name },
    { op: 'create', area: 'notes', ref: 'note', title: 'Памятка переплётчика',
      body: previous + tail, links: [{ at: previous.indexOf('[['), targetId: '$a' }] },
  ])
  const id = refs.note!
  const saved = () => read(request, app.origin, id)
  const { entry: { version } } = await saved()
  await openNote(page, app.origin, id)
  const body = text(page)
  await body.focus()
  await page.keyboard.press('Control+Home')
  await page.keyboard.press('Shift+End')
  const local = 'Местная пометка.'
  await page.keyboard.insertText(local)
  await expect.poll(saved).toMatchObject({ entry: { body: local + tail, version: version + 1 }, links: [] })
  await expect(page.getByTestId('entry-save-status')).toHaveText('Сохранено')

  const remote = `Добавлена [[${name}|общая ссылка]].\n`
  const remoteLink = { at: remote.indexOf('[['), targetId: refs.b! }
  await write(request, app.origin, [{
    op: 'update', id, expectedVersion: version + 1, body: remote + local + tail, links: [remoteLink],
  }])
  await expect(body.getByRole('link', { name: 'общая ссылка', exact: true })).toBeVisible()
  await page.keyboard.press('Control+z')
  await expect.poll(saved).toMatchObject({
    entry: { body: remote + previous + tail, version: version + 3 },
    links: [remoteLink, { at: remote.length + previous.indexOf('[['), targetId: refs.a }],
  })
  await expect(page.getByTestId('entry-save-status')).toHaveText('Сохранено')
  await page.keyboard.press('Control+Shift+KeyZ')
  await expect.poll(saved).toMatchObject({
    entry: { body: remote + local + tail, version: version + 4 },
    links: [remoteLink],
  })
})
