import { button, editNote, entryAction, noteText, openNote, readEntry, seedEntries } from './entries'
import { expect, test } from './server'

test('Оглавление и поиск раскрывают вложенный раздел, сворачивание сохраняет Markdown', async ({ app, page }) => {
  const initial = '# Материалы\nРазложить листы\n\n## Эскиз\nОбразец разметки\n\n# Сборка\nПроверить края'
  const { entries } = await seedEntries(page, app, [{ op: 'create', area: 'notes', title: 'Подготовка', body: initial }])
  const { id, version } = entries[0]!
  await openNote(page, id)
  const body = noteText(page)
  const materials = body.getByRole('heading', { name: 'Материалы', exact: true })
  const sketch = body.getByRole('heading', { name: 'Эскиз', exact: true })
  const sample = body.getByText('Образец разметки', { exact: true })

  await button(sketch, 'Свернуть раздел').click()
  await expect(button(sketch, 'Развернуть раздел')).toHaveAttribute('aria-expanded', 'false')
  await expect(sample).toBeHidden()
  await button(materials, 'Свернуть раздел').click()
  await expect(sketch).toBeHidden()
  await expect(body.getByText('Проверить края', { exact: true })).toBeVisible()
  await button(page, 'Оглавление').click()
  await button(page.getByRole('navigation', { name: 'Заголовки заметки' }), 'Эскиз').click()
  await expect(sample).toBeInViewport()
  await expect(button(materials, 'Свернуть раздел')).toHaveAttribute('aria-expanded', 'true')
  await expect(button(sketch, 'Свернуть раздел')).toHaveAttribute('aria-expanded', 'true')

  await button(materials, 'Свернуть раздел').click()
  await entryAction(page, 'Найти в заметке')
  await page.getByRole('textbox', { name: 'Найти в заметке' }).fill('Образец')
  await expect(body.locator('.note-match-current')).toHaveText('Образец')
  await expect(button(materials, 'Свернуть раздел')).toHaveAttribute('aria-expanded', 'true')
  await button(page, 'Закрыть поиск').click()
  expect((await readEntry(page.request, app.origin, id)).entry).toMatchObject({ body: initial, version })

  await editNote(page)
  await button(materials, 'Свернуть раздел').click()
  await body.press('ControlOrMeta+Home')
  await body.press('Shift+End')
  await page.keyboard.insertText('Материалы для работы')
  await expect(materials).toHaveCount(0)
  await expect(sample).toBeVisible()
  await expect.poll(async () => (await readEntry(page.request, app.origin, id)).entry.body)
    .toBe(initial.replace('# Материалы', 'Материалы для работы'))
})
