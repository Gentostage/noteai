import { randomUUID } from 'node:crypto'
import type { Locator, Page } from '@playwright/test'
import type { EntryCommand, EntryResult } from '../shared/planner'
import { expect, test } from './server'

const headers = { 'X-NoteAI': '1' }
const entriesPath = '/api/planner/entries'
const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })
const navigation = (page: Page) => page.getByRole('navigation', { name: 'Разделы', exact: true })
const notebook = (page: Page) => page.getByTestId('notebook')
const planner = (page: Page) => page.getByTestId('planner')
const tasks = (page: Page) => planner(page).getByRole('tab', { name: 'Дела', exact: true })
const editor = (page: Page) => page.getByTestId('planner-editor')
const title = (page: Page) => editor(page).getByRole('textbox', { name: 'Заголовок', exact: true })
const entry = (root: Locator, id: string) => root.locator(`[data-open-entry="${id}"]`)
const folder = (root: Locator, id: string) => root.locator(`[data-folder-entry="${id}"]`)
const entryMutation = (page: Page, origin: string) =>
  page.waitForResponse(item => item.url() === origin + entriesPath && item.request().method() === 'POST')

async function seed(page: Page, app: { origin: string, password: string }, commands: EntryCommand[]) {
  const signedIn = await page.request.post(`${app.origin}/api/auth/login`, { headers, data: { password: app.password } })
  await expect(signedIn).toBeOK()
  const response = await page.request.post(app.origin + entriesPath, { headers, data: { clientId: randomUUID(), commands } })
  await expect(response).toBeOK()
  const { refs } = await response.json() as EntryResult
  await page.goto(app.origin)
  return refs
}

async function move(page: Page, origin: string, name: string) {
  await button(editor(page), 'Действия с записью').click()
  const response = entryMutation(page, origin)
  await page.getByRole('menuitem', { name, exact: true }).click()
  return await response
}

test('Папки и заметки различаются по действию, список сохраняет раскрытие и фокус', async ({ app, page }) => {
  const refs = await seed(page, app, [
    { op: 'create', ref: 'task', title: 'Промыть кисти', done: false },
    { op: 'create', ref: 'album', title: 'Альбом отпечатков', area: 'notes', folder: true },
    { op: 'create', ref: 'page', title: 'Пробный оттиск', parentId: '$album' },
    { op: 'create', ref: 'namesake', title: 'Альбом отпечатков', area: 'notes' },
    { op: 'create', title: 'Архив 10', area: 'notes', folder: true },
    { op: 'create', title: 'Архив 2', area: 'notes', folder: true },
    { op: 'create', title: 'Лист 10', area: 'notes' },
    { op: 'create', title: 'Лист 2', area: 'notes' },
  ])

  const nav = navigation(page)
  const navButtons = nav.getByRole('button')
  await expect(navButtons.nth(0)).toHaveAccessibleName('Главная')
  await expect(navButtons.nth(1)).toHaveAccessibleName('Ежедневник')
  await expect(navButtons.nth(2)).toHaveAccessibleName('Заметки')
  await expect(button(nav, 'Главная')).toHaveAttribute('aria-current', 'page')
  await expect(page.getByTestId('home-page')).toBeVisible()
  await button(nav, 'Ежедневник').click()
  await expect(planner(page).getByRole('tab', { name: 'Календарь', exact: true })).toBeVisible()
  await expect(planner(page).getByRole('tab', { name: 'Заметки', exact: true })).toHaveCount(0)
  await tasks(page).click()
  await expect(entry(planner(page), refs.task!)).toContainText('Промыть кисти')
  await expect(folder(planner(page), refs.album!)).toHaveCount(0)

  await button(nav, 'Заметки').click()
  const notes = notebook(page)
  await expect(notes.locator('[data-folder-entry], [data-open-entry]')).toHaveText([
    /Альбом отпечатков/, /Архив 2/, /Архив 10/, /Альбом отпечатков/, /Лист 2/, /Лист 10/,
  ])
  await expect(folder(notes, refs.album!)).toHaveAttribute('aria-expanded', 'false')
  await expect(entry(notes, refs.task!)).toHaveCount(0)
  const row = entry(notes, refs.page!)
  await expect(row).toBeHidden()
  await button(notes, 'Развернуть Альбом отпечатков').press('Enter')
  await expect(button(notes, 'Свернуть Альбом отпечатков')).toHaveAttribute('aria-expanded', 'true')
  await expect(editor(page)).toHaveCount(0)
  await expect(row).toContainText('Пробный оттиск')
  await row.press('Enter')
  await expect(title(page)).toHaveValue('Пробный оттиск')
  await expect(notes).toBeHidden()
  await button(editor(page), 'Заметки').click()
  await expect(row).toBeFocused()

  await row.press('Enter')
  const trail = editor(page).getByRole('navigation', { name: 'Путь к заметке', exact: true })
  await expect(trail.getByText('Альбом отпечатков', { exact: true })).toBeVisible()
  await expect(trail.getByRole('button')).toHaveCount(0)
  await expect(trail.getByRole('link')).toHaveCount(0)
  await button(editor(page), 'Заметки').click()
  await entry(notes, refs.namesake!).press('Enter')
  await expect(title(page)).toHaveValue('Альбом отпечатков')

  await button(editor(page), 'Действия с записью').click()
  await expect(page.getByRole('menuitem', { name: 'Добавить подзапись', exact: true })).toHaveCount(0)
  await expect(page.getByRole('menuitem', { name: 'Изменить порядок', exact: true })).toHaveCount(0)
  await page.getByRole('menuitem', { name: 'Переместить', exact: true }).click()
  const placement = page.getByRole('dialog', { name: 'Переместить в', exact: true })
  await expect(button(placement, 'Альбом отпечатков')).toBeVisible()
  await expect(button(placement, 'Архив 10')).toBeVisible()
  await expect(button(placement, 'Лист 2')).toHaveCount(0)
  const moved = entryMutation(page, app.origin)
  await button(placement, 'Архив 2').click()
  expect((await moved).ok()).toBe(true)
  await expect(trail.getByText('Архив 2', { exact: true })).toBeVisible()
})

test('Поиск по тексту из списка и редактора, создание заметки и переход с клавиатуры', async ({ app, page }) => {
  const refs = await seed(page, app, [
    { op: 'create', ref: 'root', title: 'Полевые записи', area: 'notes', folder: true },
    { op: 'create', ref: 'casting', title: 'Альбом слепков', body: 'Слой палеогена', parentId: '$root' },
    { op: 'create', ref: 'catalog', title: 'Каталог пород', body: 'Раздел о палеогене', area: 'notes' },
    { op: 'create', title: 'Каталог пород', area: 'notes', folder: true },
    { op: 'create', ref: 'era', title: 'Палеоген', area: 'notes', folder: true },
    { op: 'create', ref: 'task', title: 'Сверить список', body: 'Материалы о палеогене', done: false },
  ])
  await button(navigation(page), 'Заметки').click()
  const notes = notebook(page)
  const add = button(notes, 'Добавить заметку')
  await add.click()
  await expect(title(page)).toBeFocused()
  await expect(title(page)).toHaveValue('')
  await button(editor(page), 'Заметки').click()
  await expect(add).toBeFocused()

  const search = notes.getByLabel('Найти или создать', { exact: true })
  await page.keyboard.press('Control+k')
  await expect(search).toBeFocused()
  await expect(folder(notes, refs.root!)).toBeVisible()
  await expect(entry(notes, refs.casting!)).toBeHidden()
  await search.fill('палеоген')
  await expect(entry(notes, refs.casting!)).toBeVisible()
  await expect(entry(notes, refs.catalog!)).toBeVisible()
  await expect(folder(notes, refs.root!)).toHaveCount(0)
  await expect(folder(notes, refs.era!)).toHaveCount(0)
  await expect(entry(notes, refs.task!)).toHaveCount(0)

  const newTitle = 'Образцы для витрины'
  await search.fill(newTitle)
  const creation = entryMutation(page, app.origin)
  await search.press('Enter')
  const created = await creation
  expect(created.ok()).toBe(true)
  const { entries: [saved] } = await created.json() as EntryResult
  await expect(title(page)).toHaveValue(newTitle)
  await button(editor(page), 'Заметки').click()
  const createdRow = entry(notes, saved!.id)
  await expect(createdRow).toContainText(newTitle)
  await createdRow.press('Enter')
  await expect(title(page)).toHaveValue(newTitle)

  const openSearch = button(editor(page), 'Найти заметку')
  const dialog = page.getByRole('dialog', { name: 'Найти заметку', exact: true })
  const query = dialog.getByLabel('Поиск по заметкам', { exact: true })
  await openSearch.click()
  await expect(query).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await expect(openSearch).toBeFocused()

  await page.keyboard.press('Control+k')
  await expect(query).toBeFocused()
  await query.fill('палеоген')
  await expect(dialog.getByRole('option')).toHaveCount(2)
  const matches = dialog.getByText(/^(Альбом слепков|Каталог пород)$/)
  await expect(matches).toHaveCount(2)
  await expect(dialog.getByText('Сверить список', { exact: true })).toHaveCount(0)
  await expect(dialog.getByText('Палеоген', { exact: true })).toHaveCount(0)
  const firstTitle = await matches.first().innerText()
  await query.press('Enter')
  await expect(dialog).toBeHidden()
  await expect(title(page)).toHaveValue(firstTitle)

  await button(editor(page), 'Найти заметку').click()
  await query.fill('Каталог пород')
  await expect(dialog.getByRole('option')).toHaveCount(1)
  await expect(dialog.getByRole('option')).toContainText('Каталог пород')
  await query.press('Enter')
  await expect(dialog).toBeHidden()
  await expect(title(page)).toHaveValue('Каталог пород')
})

test('Ветка ежедневника переносится в папки, а отдельная заметка переносится в оба раздела', async ({ app, page }) => {
  const branch = ['Коллекция пород', 'Осадочные породы', 'Известняк', 'Обломки', 'Пробный образец']
  const dated = 'Забрать маркировку'
  const refs = await seed(page, app, [
    ...branch.map((title, level): EntryCommand => ({
      op: 'create', title, ref: `level${level}`, ...(level ? { parentId: `$level${level - 1}` } : {}),
    })),
    { op: 'create', ref: 'dated', title: dated, startDate: '2032-05-01' },
  ])

  async function expectBranch(list: Locator) {
    for (const parent of branch.slice(0, -1)) await button(list, `Развернуть ${parent}`).click()
    await expect(entry(list, refs.level4!)).toContainText('Пробный образец')
  }

  await button(navigation(page), 'Ежедневник').click()
  await tasks(page).click()
  await expect(tasks(page)).toHaveAttribute('aria-selected', 'true')
  await expectBranch(planner(page))

  await entry(planner(page), refs.dated!).press('Enter')
  await expect(title(page)).toHaveValue(dated)
  const refused = await move(page, app.origin, 'Перенести в заметки')
  expect(refused.status()).toBe(400)
  await expect(page.getByText('В заметках нет дат, дел и сроков хранения.', { exact: false })).toBeVisible()
  await expect(title(page)).toHaveValue(dated)
  await button(editor(page), 'Дела').click()
  await expect(entry(planner(page), refs.dated!)).toBeFocused()

  await entry(planner(page), refs.level0!).press('Enter')
  const toNotes = await move(page, app.origin, 'Перенести в заметки')
  expect(toNotes.ok()).toBe(true)
  const notes = notebook(page)
  await expect(notes).toBeVisible()
  await expectBranch(notes)
  await expect(entry(notes, refs.level0!)).toContainText('Коллекция пород')
  await expect(entry(notes, refs.dated!)).toHaveCount(0)

  const folderId = await button(notes, 'Свернуть Коллекция пород').getAttribute('data-folder-entry')
  expect(folderId).toBeTruthy()
  const rejectedFolder = await page.request.post(app.origin + entriesPath, { headers, data: {
    clientId: randomUUID(), commands: [{ op: 'move', id: folderId!, parentId: null, area: 'planner' }],
  } })
  expect(rejectedFolder.status()).toBe(400)
  await expect(folder(notes, folderId!)).toBeVisible()

  await entry(notes, refs.level4!).press('Enter')
  await expect(title(page)).toHaveValue('Пробный образец')
  expect((await move(page, app.origin, 'Перенести в ежедневник')).ok()).toBe(true)
  await expect(tasks(page)).toHaveAttribute('aria-selected', 'true')
  await expect(entry(planner(page), refs.dated!)).toBeVisible()
  await expect(entry(planner(page), refs.level0!)).toHaveCount(0)
  await entry(planner(page), refs.level4!).press('Enter')
  await expect(title(page)).toHaveValue('Пробный образец')
  expect((await move(page, app.origin, 'Перенести в заметки')).ok()).toBe(true)
  await expect(entry(notes, refs.level4!)).toBeVisible()
})
