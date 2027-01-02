import { button, editNote, editor, entryAction, noteText, openNote, readEntry, seedEntries, title } from './entries'
import { expect, test } from './server'

test('Одна замена и замена всех сохраняют название и отменяются отдельно', async ({ app, page }) => {
  const heading = 'Ёлка во дворе'
  const { entries } = await seedEntries(page, app, [
    { op: 'create', area: 'notes', title: heading, body: 'Ёлка, ЕЛКА и елка.' },
  ])
  const id = entries[0]!.id
  await openNote(page, id)
  await editNote(page)
  await entryAction(page, 'Найти и заменить')

  const panel = page.getByRole('search', { name: 'Поиск внутри заметки' })
  const find = panel.getByRole('textbox', { name: 'Найти в заметке' })
  const replacement = panel.getByRole('textbox', { name: 'Заменить на' })
  const counter = panel.getByRole('status')
  const replace = button(panel, 'Заменить')
  const all = button(panel, 'Все')
  const undo = button(page, 'Отменить')

  await expect(find).toBeFocused()
  await find.fill('елка')
  await expect(counter).toHaveText('1 из 4')
  await expect(replace).toBeDisabled()
  await find.press('Enter')
  await expect(counter).toHaveText('2 из 4')
  await replacement.fill('Лес')
  await replace.click()
  await expect(noteText(page)).toHaveText('Лес, ЕЛКА и елка.')
  await expect(counter).toHaveText('2 из 3')

  await all.click()
  await expect(page.getByText('Заменено: 2', { exact: true })).toBeVisible()
  await expect(noteText(page)).toHaveText('Лес, Лес и Лес.')
  await expect(title(page)).toHaveValue(heading)
  await expect(counter).toHaveText('1 из 1')
  await replacement.press('ControlOrMeta+z')
  await expect(noteText(page)).toHaveText('Лес, ЕЛКА и елка.')
  await expect(undo).toHaveCount(0)

  await all.click()
  await undo.click()
  await expect(noteText(page)).toHaveText('Лес, ЕЛКА и елка.')

  await all.click()
  await find.press('End')
  await page.keyboard.type('!')
  await find.press('ControlOrMeta+z')
  await expect(find).toHaveValue('елка')
  await expect(noteText(page)).toHaveText('Лес, Лес и Лес.')

  await noteText(page).press('End')
  await page.keyboard.insertText(' Рядом парк.')
  await expect(noteText(page)).toHaveText('Лес, Лес и Лес. Рядом парк.')
  await expect(undo).toHaveCount(0)
  await noteText(page).press('ControlOrMeta+z')
  await expect(noteText(page)).toHaveText('Лес, Лес и Лес.')
  await noteText(page).press('ControlOrMeta+z')
  await expect(noteText(page)).toHaveText('Лес, ЕЛКА и елка.')

  await all.click()
  await expect(undo).toBeVisible()
  await button(editor(page), 'Просмотр').click()
  await expect(panel).toBeVisible()
  await expect(replacement).toHaveCount(0)
  await expect(all).toHaveCount(0)
  await expect(undo).toHaveCount(0)
  await expect(noteText(page)).not.toBeEditable()
  await expect(counter).toHaveText('1 из 1')
  await expect.poll(async () => (await readEntry(page.request, app.origin, id)).entry).toMatchObject({
    title: heading, body: 'Лес, Лес и Лес.',
  })
})

test('Поиск из второй ячейки заменяет выбранное совпадение', async ({ app, page }) => {
  const firstName = 'Первая колонка'
  const secondName = 'Вторая колонка'
  const body = `| ${firstName} | ${secondName} |\n| --- | --- |\n| Тест | До \\| Тест |`
  const { entries } = await seedEntries(page, app, [
    { op: 'create', area: 'notes', title: 'Пробный лист', body },
  ])
  const id = entries[0]!.id
  await openNote(page, id)
  await editNote(page)

  const first = noteText(page).getByRole('cell', { name: 'Тест', exact: true })
  const second = noteText(page).getByRole('cell', { name: 'До | Тест', exact: true })
  await second.click()
  const cell = noteText(page).getByRole('textbox', { name: 'Строка 2, столбец 2', exact: true })
  await expect(cell).toHaveValue('До | Тест')
  await cell.press('End')
  for (const _ of 'Тест') await cell.press('Shift+ArrowLeft')
  await cell.press('ControlOrMeta+f')

  const panel = page.getByRole('search', { name: 'Поиск внутри заметки' })
  const find = panel.getByRole('textbox', { name: 'Найти в заметке' })
  await expect(find).toHaveValue('Тест')
  await expect(panel.getByRole('status')).toHaveText('2 из 2')
  await expect(second.locator('mark.note-match-current')).toHaveText('Тест')
  await panel.getByRole('textbox', { name: 'Заменить на' }).fill('Готово')
  await button(panel, 'Заменить').click()
  await expect(first).toHaveText('Тест')
  await expect(noteText(page).getByRole('cell', { name: 'До | Готово', exact: true })).toBeVisible()
  await find.press('Escape')
  await expect(find).toBeHidden()
  await expect(noteText(page)).toBeFocused()
  await expect.poll(async () => (await readEntry(page.request, app.origin, id)).entry.body)
    .toBe(`| ${firstName} | ${secondName} |\n| --- | --- |\n| Тест | До \\| Готово |`)
})
