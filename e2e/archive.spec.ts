import { editNote, noteText, openNote, seedEntries, status } from './entries'
import { expect, openSection, test } from './server'

test('Скачать всё, восстановить заметку из ZIP и вернуться к данным до замены', async ({ app, page }) => {
  const title = 'Шрифт афиши'
  const first = 'Вариант из архива'
  const second = 'Новая редакция'
  const { entries } = await seedEntries(page, app, [{ op: 'create', area: 'notes', title, body: first }])
  const id = entries[0]!.id
  await openSection(page, 'Профиль')
  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Скачать всё' }).click()
  const file = await download
  expect(file.suggestedFilename()).toMatch(/\.zip$/i)
  const archive = await file.path()

  await openNote(page, id, title)
  await editNote(page)
  await noteText(page).press('ControlOrMeta+a')
  await page.keyboard.insertText(second)
  await expect(noteText(page)).toHaveText(second)
  await expect(status(page)).toHaveText('Сохранено')

  await openSection(page, 'Профиль')
  const picker = page.waitForEvent('filechooser')
  await page.getByRole('button', { name: 'Загрузить архив' }).click()
  await (await picker).setFiles(archive)
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('heading', { name: /^Архив от/ })).toBeVisible()
  await expect(dialog.getByText('Заметки', { exact: true }).locator('+ dd')).toHaveText('1')
  await expect(dialog).toContainText('7 дней')
  await dialog.getByRole('button', { name: 'Заменить' }).click()
  await expect(page.getByTestId('home-page')).toBeVisible()
  await openNote(page, id, title)
  await expect(noteText(page)).toHaveText(first)

  await openSection(page, 'Профиль')
  await page.getByRole('button', { name: /^Вернуть данные до/ }).click()
  await dialog.getByRole('button', { name: 'Вернуть', exact: true }).click()
  await expect(page.getByTestId('home-page')).toBeVisible()
  await openNote(page, id, title)
  await expect(noteText(page)).toHaveText(second)
})
