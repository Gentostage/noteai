import { randomUUID } from 'node:crypto'
import type { Locator, Page } from '@playwright/test'
import type { EntryCommand, EntryDetail, EntryPage, EntryResult } from '../shared/planner'
import { expect, test } from './server'

const headers = { 'X-NoteAI': '1' }
const entriesPath = '/api/planner/entries'
const navigation = (page: Page) => page.getByRole('navigation', { name: 'Разделы', exact: true })
const notebook = (page: Page) => page.getByTestId('notebook')
const editor = (page: Page) => page.getByTestId('planner-editor')
const title = (page: Page) => editor(page).getByRole('textbox', { name: 'Заголовок', exact: true })
const text = (page: Page, name: string) => editor(page).locator(`.cm-content[aria-label="${name}"]`)
const noteText = (page: Page) => text(page, 'Текст заметки')
const taskText = (page: Page) => text(page, 'Текст записи')
const link = (root: Locator, name: string) => root.getByRole('link', { name, exact: true })
const entry = (root: Locator, id: string) => root.locator(`button[data-open-entry="${id}"]`)

async function seed(page: Page, app: { origin: string, password: string }, commands: EntryCommand[]) {
  const signedIn = await page.request.post(`${app.origin}/api/auth/login`, { headers, data: { password: app.password } })
  await expect(signedIn).toBeOK()
  const response = await page.request.post(app.origin + entriesPath, { headers, data: { clientId: randomUUID(), commands } })
  await expect(response).toBeOK()
  const { refs } = await response.json() as EntryResult
  await page.goto(app.origin)
  return refs
}

async function readEntry(page: Page, origin: string, id: string) {
  const response = await page.request.get(origin + entriesPath, { headers, params: { id } })
  await expect(response).toBeOK()
  return await response.json() as EntryDetail
}

async function noteIds(page: Page, origin: string, title: string) {
  const response = await page.request.get(origin + entriesPath, { headers, params: { area: 'notes', folder: 'false', query: title } })
  await expect(response).toBeOK()
  const { items } = await response.json() as EntryPage
  return items.filter(note => note.title === title).map(note => note.id)
}

async function openNote(page: Page, id: string) {
  if (!await notebook(page).isVisible()) await navigation(page).getByRole('button', { name: 'Заметки', exact: true }).click()
  await entry(notebook(page), id).press('Enter')
}

test('Ссылки с псевдонимами и обратные ссылки связывают заметку с делом', async ({ app, page }) => {
  const noteTitle = 'Схема разворота'
  const taskTitle = 'Проверить масштаб'
  const refs = await seed(page, app, [
    { op: 'create', area: 'notes', ref: 'note', title: noteTitle },
    { op: 'create', area: 'planner', ref: 'task', title: taskTitle, done: false, body: `Образец лежит в [[${noteTitle}|схеме]].` },
    { op: 'update', id: '$note', body: `Перед печатью [[${taskTitle}|сверить размеры]].` },
  ])

  await openNote(page, refs.note!)
  await link(noteText(page), 'сверить размеры').click()
  await expect(title(page)).toHaveValue(taskTitle)
  const backlinks = editor(page).getByRole('region', { name: 'Ссылаются сюда', exact: true })
  const source = entry(backlinks, refs.note!)
  await expect(source).toContainText(noteTitle)
  await expect(backlinks.getByText('Перед печатью', { exact: false })).toBeVisible()

  await link(taskText(page), 'схеме').click()
  await expect(title(page)).toHaveValue(noteTitle)
  await page.goBack()
  await expect(title(page)).toHaveValue(taskTitle)

  await source.click()
  await expect(title(page)).toHaveValue(noteTitle)
  await expect(link(noteText(page), 'сверить размеры')).toBeVisible()
})

test('Ссылка из дела создаёт и открывает заметку при наличии одноимённой папки', async ({ app, page }) => {
  const taskTitle = 'Разложить цветные нити'
  const missingTitle = 'Памятка по нитям'
  const body = `Материалы: [[${missingTitle}]].`
  const { task } = await seed(page, app, [
    { op: 'create', area: 'planner', ref: 'task', title: taskTitle, done: false, body },
    { op: 'create', area: 'notes', title: missingTitle, folder: true },
  ])

  const planner = page.getByTestId('planner')
  await navigation(page).getByRole('button', { name: 'Ежедневник', exact: true }).click()
  await planner.getByRole('tab', { name: 'Дела', exact: true }).click()
  await entry(planner, task!).press('Enter')
  const missing = link(taskText(page), missingTitle)
  await missing.click()
  await expect(title(page)).toHaveValue(missingTitle)
  await expect(noteText(page)).toBeVisible()
  await expect.poll(() => noteIds(page, app.origin, missingTitle)).toHaveLength(1)
  const [created] = await noteIds(page, app.origin, missingTitle)

  await page.goBack()
  await expect(title(page)).toHaveValue(taskTitle)
  await missing.click()
  await expect(title(page)).toHaveValue(missingTitle)
  expect(await noteIds(page, app.origin, missingTitle)).toEqual([created])
  expect((await readEntry(page, app.origin, task!)).links).toEqual([
    { at: body.indexOf('[['), targetId: created, title: missingTitle, area: 'notes' },
  ])
})

test('После [[ подсказка различает одноимённые записи по пути и сохраняет выбор с клавиатуры', async ({ app, page }) => {
  const targetTitle = 'Метка выкройки'
  const noteParent = 'Альбом эскизов'
  const taskParent = 'Подготовить образцы'
  const refs = await seed(page, app, [
    { op: 'create', area: 'notes', ref: 'album', title: noteParent, folder: true },
    { op: 'create', parentId: '$album', title: targetTitle },
    { op: 'create', area: 'notes', title: targetTitle, folder: true },
    { op: 'create', area: 'planner', ref: 'samples', title: taskParent },
    { op: 'create', parentId: '$samples', ref: 'target', title: targetTitle, done: false },
    { op: 'create', area: 'notes', ref: 'source', title: 'Подписи к образцам' },
  ])

  await openNote(page, refs.source!)
  await noteText(page).click()
  await page.keyboard.insertText('[[Метка')

  const tooltip = page.locator('.cm-tooltip-autocomplete')
  const options = tooltip.getByRole('option').filter({ hasText: targetTitle })
  await expect(options.locator('.cm-completionLabel')).toHaveText([targetTitle, targetTitle])
  await expect(options.filter({ hasText: noteParent }).locator('.cm-completionDetail')).toContainText(noteParent)
  const choice = options.filter({ hasText: taskParent })
  await expect(choice.locator('.cm-completionDetail')).toContainText(taskParent)

  // CodeMirror игнорирует клавиши сразу после появления списка.
  if (await choice.getAttribute('aria-selected') === 'true') {
    await expect.poll(async () => {
      await page.keyboard.press('ArrowUp')
      return choice.getAttribute('aria-selected')
    }).toBeNull()
  }
  await expect.poll(async () => {
    await page.keyboard.press('ArrowDown')
    return choice.getAttribute('aria-selected')
  }).toBe('true')
  await page.keyboard.press('Enter')
  await expect(tooltip).toBeHidden()
  await expect.poll(() => readEntry(page, app.origin, refs.source!)).toMatchObject({
    entry: { body: `[[${targetTitle}]]` },
    links: [{ at: 0, targetId: refs.target, title: targetTitle, area: 'planner' }],
  })

  await page.reload()
  await openNote(page, refs.source!)
  await link(noteText(page), targetTitle).click()
  await expect(title(page)).toHaveValue(targetTitle)
  await expect(editor(page).getByRole('checkbox', { name: 'Дело выполнено', exact: true })).toBeVisible()
})

test('Отмена и повтор набора возвращают выбранный ID даже при одинаковом Markdown', async ({ app, page }) => {
  const label = 'Пример обложки'
  const body = `[[${label}]]`
  const refs = await seed(page, app, [
    { op: 'create', area: 'notes', ref: 'a', title: label },
    { op: 'create', area: 'planner', ref: 'b', title: label },
    { op: 'create', area: 'notes', ref: 'source', title: 'Выбор примера', body, links: [{ at: 0, targetId: '$a' }] },
  ])
  await openNote(page, refs.source!)
  const saved = () => readEntry(page, app.origin, refs.source!)
  const textBox = noteText(page)
  await textBox.focus()
  await page.keyboard.press('Control+a')
  await page.keyboard.insertText('[[Пример')
  const choice = page.locator('.cm-tooltip-autocomplete').getByRole('option').filter({ hasText: 'Ежедневник' })
  await choice.click()
  await expect.poll(saved).toMatchObject({ entry: { body }, links: [{ targetId: refs.b }] })
  await page.keyboard.press('Control+z')
  if (!await link(textBox, label).isVisible()) await page.keyboard.press('Control+z')
  await expect.poll(saved).toMatchObject({ entry: { body }, links: [{ targetId: refs.a }] })
  // KeyZ даёт заглавную Z при зажатом Shift, как на физической клавиатуре.
  await page.keyboard.press('Control+Shift+KeyZ')
  if (!await link(textBox, label).isVisible()) await page.keyboard.press('Control+Shift+KeyZ')
  await expect.poll(saved).toMatchObject({ entry: { body }, links: [{ targetId: refs.b }] })
})
