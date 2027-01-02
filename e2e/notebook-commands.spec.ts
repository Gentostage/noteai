import { button, editNote, noteText, openNote, readEntry, seedEntries } from './entries'
import { expect, test } from './server'

test('Меню «/» открывается у курсора, ищет по словам и сохраняет запрос при Escape', { tag: '@desktop' }, async ({ app, page }) => {
  const title = 'План показа'
  const body = 'Подготовить лист\n'
  const { entries: [note] } = await seedEntries(page, app, [{ op: 'create', area: 'notes', title, body }])
  await openNote(page, note!.id, title)
  await editNote(page)
  const text = noteText(page)
  const menu = page.getByRole('listbox')
  await text.press('ControlOrMeta+End')
  await page.keyboard.insertText('/')
  await expect(menu.getByRole('option')).toHaveCount(10)
  await page.keyboard.insertText('неизвестно')
  await expect(menu).toBeHidden()
  await expect(text).toContainText('/неизвестно')

  await text.press('ControlOrMeta+a')
  await page.keyboard.insertText(body + '/фото')
  await expect(menu.getByRole('option')).toHaveText(['Картинка или файл'])
  await page.keyboard.press('Escape')
  await expect(menu).toBeHidden()
  await expect(text).toBeFocused()
  await expect(text).toContainText('/фото')

  await text.press('ControlOrMeta+a')
  await page.keyboard.insertText(body + '/')
  const list = menu.getByRole('option').filter({ hasText: 'Список' })
  await expect(list).toBeVisible()
  await expect.poll(async () => {
    await page.keyboard.press('ArrowDown')
    return list.getAttribute('aria-selected')
  }).toBe('true')
  await page.keyboard.press('Enter')
  await expect(menu).toBeHidden()
  await expect(text.getByRole('heading')).toHaveCount(0)
  await expect.poll(async () => (await readEntry(page.request, app.origin, note!.id)).entry.body).toBe(body + '- ')
})

test('Плавающая панель форматирует выделенный список, а повтор снимает оформление', { tag: '@desktop' }, async ({ app, page }) => {
  const title = 'Подписи к образцам'
  const body = '- [ ] Подписать край\n- Сверить поля'
  const { entries: [note] } = await seedEntries(page, app, [{ op: 'create', area: 'notes', title, body }])
  await openNote(page, note!.id, title)
  const toolbar = page.getByRole('toolbar', { name: 'Оформление' })
  await expect(toolbar).toBeHidden()
  await editNote(page)
  const text = noteText(page)
  await text.press('ControlOrMeta+a')
  await expect(toolbar).toBeVisible()
  const persisted = async () => (await readEntry(page.request, app.origin, note!.id)).entry.body
  await button(toolbar, 'Выделить цветом').click()
  await expect.poll(persisted).toBe('- [ ] ==Подписать край==\n- ==Сверить поля==')
  await button(toolbar, 'Выделить цветом').click()
  await expect.poll(persisted).toBe(body)
  await expect(text).toBeFocused()
  await text.press('ControlOrMeta+i')
  await expect.poll(persisted).toBe('- [ ] *Подписать край*\n- *Сверить поля*')
  await text.press('ControlOrMeta+b')
  await expect.poll(persisted).toBe('- [ ] ***Подписать край***\n- ***Сверить поля***')
})

test('Кнопка «Вставить» открывает меню на телефоне без добавления «/» в заметку', { tag: '@touch' }, async ({ app, page }) => {
  const title = 'Ход показа'
  const body = 'Подготовка\n'
  const { entries: [note] } = await seedEntries(page, app, [{ op: 'create', area: 'notes', title, body }])
  await openNote(page, note!.id, title)
  await editNote(page)
  const text = noteText(page)
  await text.tap()
  await text.press('ControlOrMeta+End')
  const toolbar = page.getByRole('toolbar', { name: 'Оформление' })
  await button(toolbar, 'Вставить').tap()
  const menu = page.getByRole('listbox')
  await expect(menu.getByRole('option', { name: 'Выноска', exact: true })).toBeVisible()
  await expect(text).not.toContainText('/')
  await menu.getByRole('option', { name: 'Выноска', exact: true }).tap()
  await expect(menu).toBeHidden()
  await expect(text).toBeFocused()
  await expect.poll(async () => (await readEntry(page.request, app.origin, note!.id)).entry.body).toBe(body + '> [!note] ')
})
