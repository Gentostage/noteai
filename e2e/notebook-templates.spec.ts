import type { Page } from '@playwright/test'
import { button, editNote, editor, entriesPath, entryAction, noteText, openNote, readEntry, seedEntries, status, title } from './entries'
import { expect, openSection, test } from './server'

function action(page: Page, op: string) {
  return page.waitForResponse(response => response.url().endsWith(entriesPath)
    && response.request().method() === 'POST' && response.request().postDataJSON().commands?.[0]?.op === op)
}

async function startFromTemplate(page: Page, id: string) {
  await openNote(page, id)
  const marked = action(page, 'setTemplate')
  await entryAction(page, 'Сделать шаблоном')
  expect((await marked).ok()).toBe(true)
  await openSection(page, 'Заметки')
  await button(page.getByRole('banner'), 'Новая заметка').click()
}

test('В новой заметке шаблон переносит ссылки и теги, при вставке через меню сохраняет свои теги', async ({ app, page, isMobile }) => {
  const name = 'Лист наблюдений'
  const body = '## Место\nУказать [[Карта парка|площадку]].'
  const { refs } = await seedEntries(page, app, [
    { op: 'create', area: 'notes', ref: 'target', title: 'Карта парка', body: 'Восточная сторона' },
    { op: 'create', area: 'notes', ref: 'form', title: name, body, addTags: ['План'] },
    { op: 'create', area: 'notes', ref: 'trip', title: 'Утренний выход', body: 'Прогулка', addTags: ['Поход'] },
  ])
  await startFromTemplate(page, refs.form!)
  const text = noteText(page)
  const saved = action(page, 'applyTemplate')
  await expect(editor(page).getByText('Начать с шаблона')).toBeVisible()
  await button(editor(page), name).click()
  const { refs: created } = await (await saved).json()
  await expect(title(page)).toHaveValue('')
  await expect(text).toBeEditable()
  await expect(text).toContainText('Указать')
  expect(await readEntry(page.request, app.origin, created.note)).toMatchObject({
    entry: { body, tags: ['План'] }, links: [{ targetId: refs.target }],
  })
  await title(page).fill('Наблюдения на рассвете')
  await expect.poll(async () => (await readEntry(page.request, app.origin, created.note)).entry.title).toBe('Наблюдения на рассвете')

  await openNote(page, refs.trip!)
  await editNote(page)
  await text.press('ControlOrMeta+End')
  if (isMobile) await button(page.getByRole('toolbar', { name: 'Оформление' }), 'Вставить').tap()
  else await page.keyboard.insertText(' /шаб')
  await page.getByRole('option', { name: 'Шаблон', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Вставить шаблон' })
  await button(dialog, name).click()
  await expect(dialog).toBeHidden()
  await expect(text).toContainText('Указать')
  const prefix = isMobile ? 'Прогулка\n' : 'Прогулка \n'
  expect(await readEntry(page.request, app.origin, refs.trip!)).toMatchObject({
    entry: { body: prefix + body, tags: ['Поход'] }, links: [{ targetId: refs.target, at: prefix.length + body.indexOf('[[') }],
  })
})

test('Шаблон заменяет уже сохранённую команду в безымянной заметке', async ({ app, page }) => {
  const name = 'Лист для проверки'
  const body = '## Наблюдение\nПробная запись.'
  const { entries: [form] } = await seedEntries(page, app, [
    { op: 'create', area: 'notes', title: name, body, addTags: ['Образец'] },
  ])
  await startFromTemplate(page, form!.id)
  await expect(editor(page).getByText('Начать с шаблона')).toBeVisible()
  const text = noteText(page)
  await text.click()
  const created = action(page, 'create')
  await page.keyboard.insertText('/шаб')
  const creation = await created
  expect(creation.ok()).toBe(true)
  const { entries: [note] } = await creation.json()
  await expect(status(page)).toHaveText('Сохранено')
  expect((await readEntry(page.request, app.origin, note.id)).entry).toMatchObject({ title: '', body: '/шаб', version: note.version })

  const option = page.getByRole('option', { name: 'Шаблон', exact: true })
  await option.click()
  const dialog = page.getByRole('dialog', { name: 'Вставить шаблон' })
  await expect(dialog).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await expect(text).toContainText('/шаб')

  await text.press('ControlOrMeta+End')
  await text.press('Control+Space')
  await option.click()
  const inserted = action(page, 'applyTemplate')
  await button(dialog, name).click()
  const writing = await inserted
  expect(writing.ok()).toBe(true)
  expect(writing.request().postDataJSON().commands).toMatchObject([{ noteId: note.id, noteVersion: note.version, at: 0, to: 4 }])
  await expect(text).toContainText('Пробная запись.')
  await expect(title(page)).toHaveValue('')
  const stored = (await readEntry(page.request, app.origin, note.id)).entry
  expect(stored).toMatchObject({ body, version: note.version + 1 })
  expect(stored).not.toHaveProperty('tags')
})

test('Вынос сохраняет последнюю правку, оставляет ссылку вместо выделения и отменяется в один шаг', async ({ app, page }) => {
  const { refs } = await seedEntries(page, app, [
    { op: 'create', area: 'notes', ref: 'index', title: 'Лист обхода', body: '## Отметки\nПервые приметы' },
  ])
  await openNote(page, refs.index!)
  await editNote(page)
  const text = noteText(page)
  await text.press('ControlOrMeta+End')
  await page.keyboard.insertText(' весны')
  await text.press('ControlOrMeta+a')
  const saved = action(page, 'extractNote')
  await button(page.getByRole('toolbar', { name: 'Оформление' }), 'Вынести в новую заметку').click()
  const { refs: result } = await (await saved).json()
  await expect(text).toContainText('Отметки')
  expect(await readEntry(page.request, app.origin, refs.index!)).toMatchObject({
    entry: { body: '[[Отметки]]' }, links: [{ targetId: result.extracted }],
  })
  expect((await readEntry(page.request, app.origin, result.extracted)).entry).toMatchObject({
    title: 'Отметки', body: 'Первые приметы весны',
  })
  await button(page, 'Отменить').click()
  await expect(text).toContainText('Первые приметы весны')
})
