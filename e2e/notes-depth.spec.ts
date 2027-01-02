import { button, editor, entryAction, entriesPath, noteText, openNote, readEntry, seedEntries, title } from './entries'
import { expect, test } from './server'

test('Меню заметки запоминает шаблон и открывает обычную копию с теми же тегами', async ({ app, page }) => {
  const name = 'Лист наблюдений'
  const { refs } = await seedEntries(page, app, [
    { op: 'create', area: 'notes', title: name, ref: 'note', body: '## Оттенок\nТёплый', addTags: ['Палитра'] },
  ])
  await openNote(page, refs.note!, name)
  await entryAction(page, 'Сделать шаблоном')
  await expect.poll(async () => (await readEntry(page.request, app.origin, refs.note!)).entry.template).toBe(true)
  await button(editor(page), 'Действия с записью').click()
  await expect(page.getByRole('menuitem', { name: 'Убрать из шаблонов' })).toBeVisible()
  const saved = page.waitForResponse(response => response.url().endsWith(entriesPath) && response.request().method() === 'POST')
  await page.getByRole('menuitem', { name: 'Сделать копию' }).click()
  const { refs: copies } = await (await saved).json()
  await expect(title(page)).toHaveValue(name + ', копия')
  await expect(noteText(page)).toContainText('Тёплый')
  await expect(button(editor(page), 'Отобрать по тегу «Палитра»')).toBeVisible()
  expect((await readEntry(page.request, app.origin, copies.copy)).entry.template).toBeUndefined()
  await page.goBack()
  await expect(title(page)).toHaveValue(name)
  await entryAction(page, 'Убрать из шаблонов')
  await expect.poll(async () => (await readEntry(page.request, app.origin, refs.note!)).entry.template).toBeUndefined()
})
