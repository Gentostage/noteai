import { editNote, noteText, openNote, readEntry, seedEntries } from './entries'
import { expect, test } from './server'

test('С клавиатуры можно открыть ячейку, удалить первую из одинаковых ссылок и вернуть её цель', { tag: '@desktop' }, async ({ app, page }) => {
  const link = '[[План\\|схема]]'
  const body = '| Ссылки |\n| --- |\n| ' + link + ' ' + link + ' |'
  const { refs } = await seedEntries(page, app, [
    { op: 'create', area: 'notes', title: 'План', ref: 'a' },
    { op: 'create', area: 'notes', title: 'План', ref: 'b' },
    { op: 'create', area: 'notes', title: 'Варианты', ref: 'note', body,
      links: [{ at: body.indexOf('[['), targetId: '$a' }, { at: body.lastIndexOf('[['), targetId: '$b' }] },
  ])
  const targets = async () => (await readEntry(page.request, app.origin, refs.note!)).links.map(link => link.targetId)
  await openNote(page, refs.note!)
  await editNote(page)
  const table = noteText(page).getByRole('table')
  await expect(table).toHaveAttribute('tabindex', '0')
  await table.focus()
  await page.keyboard.press('Enter')
  const field = table.locator('textarea')
  await expect(field).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(field).toHaveValue('[[План|схема]] [[План|схема]]')
  await field.press('Home')
  await field.evaluate((input: HTMLTextAreaElement) => input.setSelectionRange(0, '[[План|схема]] '.length))
  await page.keyboard.press('Delete')
  await expect(field).toHaveValue('[[План|схема]]')
  await expect.poll(targets).toEqual([refs.b])
  await page.keyboard.press('ControlOrMeta+z')
  await expect.poll(targets).toEqual([refs.a, refs.b])
  await page.keyboard.press('ControlOrMeta+Shift+KeyZ')
  await expect.poll(targets).toEqual([refs.b])
})
