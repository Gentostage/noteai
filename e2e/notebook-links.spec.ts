import type { Locator, Page } from '@playwright/test'
import type { EntryPage } from '../shared/planner'
import { editNote, editor, entriesPath, entry, headers, noteText, openNote, openTasks, readEntry, seedEntries, taskText, title } from './entries'
import { expect, test } from './server'

const link = (root: Locator, name: string) => root.getByRole('link', { name, exact: true })

async function noteIds(page: Page, origin: string, title: string) {
  const response = await page.request.get(origin + entriesPath, { headers, params: { area: 'notes', folder: 'false', query: title } })
  await expect(response).toBeOK()
  const { items } = await response.json() as EntryPage
  return items.filter(note => note.title === title).map(note => note.id)
}

test('Ссылки с псевдонимами и обратные ссылки связывают заметку с делом', async ({ app, page }) => {
  const noteTitle = 'Схема разворота'
  const taskTitle = 'Проверить масштаб'
  const { refs } = await seedEntries(page, app, [
    { op: 'create', area: 'notes', ref: 'note', title: noteTitle },
    { op: 'create', area: 'planner', ref: 'task', title: taskTitle, done: false, body: `Образец лежит в [[${noteTitle}|схеме]].` },
    { op: 'update', id: '$note', body: `Перед печатью [[${taskTitle}|сверить размеры]].` },
  ])

  await openNote(page, refs.note!)
  await expect(noteText(page)).not.toBeEditable()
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
  const { refs: { task } } = await seedEntries(page, app, [
    { op: 'create', area: 'planner', ref: 'task', title: taskTitle, done: false, body },
    { op: 'create', area: 'notes', title: missingTitle, folder: true },
  ])

  const planner = await openTasks(page)
  await entry(planner, task!).click()
  const missing = link(taskText(page), missingTitle)
  await missing.click()
  await expect(title(page)).toHaveValue(missingTitle)
  await expect(noteText(page)).toBeVisible()
  await expect(noteText(page)).toBeEditable()
  await expect.poll(() => noteIds(page, app.origin, missingTitle)).toHaveLength(1)
  const [created] = await noteIds(page, app.origin, missingTitle)

  await page.goBack()
  await expect(title(page)).toHaveValue(taskTitle)
  await missing.click()
  await expect(title(page)).toHaveValue(missingTitle)
  expect(await noteIds(page, app.origin, missingTitle)).toEqual([created])
  expect((await readEntry(page.request, app.origin, task!)).links).toEqual([
    { at: body.indexOf('[['), targetId: created, title: missingTitle, area: 'notes' },
  ])
})

test('После [[ подсказка различает одноимённые записи по пути и сохраняет выбор с клавиатуры', async ({ app, page }) => {
  const targetTitle = 'Метка выкройки'
  const noteParent = 'Альбом эскизов'
  const taskParent = 'Подготовить образцы'
  const { refs } = await seedEntries(page, app, [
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

  const tooltip = page.getByRole('listbox')
  const options = tooltip.getByRole('option').filter({ hasText: targetTitle })
  await expect(options).toHaveCount(2)
  await expect(options.filter({ hasText: noteParent })).toBeVisible()
  const choice = options.filter({ hasText: taskParent })
  await expect(choice).toBeVisible()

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
  await expect.poll(() => readEntry(page.request, app.origin, refs.source!)).toMatchObject({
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
  const { refs } = await seedEntries(page, app, [
    { op: 'create', area: 'notes', ref: 'a', title: label },
    { op: 'create', area: 'planner', ref: 'b', title: label },
    { op: 'create', area: 'notes', ref: 'source', title: 'Выбор примера', body, links: [{ at: 0, targetId: '$a' }] },
  ])
  await openNote(page, refs.source!)
  await editNote(page)
  const saved = () => readEntry(page.request, app.origin, refs.source!)
  const textBox = noteText(page)
  await textBox.focus()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.insertText('[[Пример')
  const choice = page.getByRole('option').filter({ hasText: 'Ежедневник' })
  await choice.click()
  await expect.poll(saved).toMatchObject({ entry: { body }, links: [{ targetId: refs.b }] })
  await page.keyboard.press('ControlOrMeta+z')
  if (!await link(textBox, label).isVisible()) await page.keyboard.press('ControlOrMeta+z')
  await expect.poll(saved).toMatchObject({ entry: { body }, links: [{ targetId: refs.a }] })
  // KeyZ даёт заглавную Z при зажатом Shift, как на физической клавиатуре.
  await page.keyboard.press('ControlOrMeta+Shift+KeyZ')
  if (!await link(textBox, label).isVisible()) await page.keyboard.press('ControlOrMeta+Shift+KeyZ')
  await expect.poll(saved).toMatchObject({ entry: { body }, links: [{ targetId: refs.b }] })
})
