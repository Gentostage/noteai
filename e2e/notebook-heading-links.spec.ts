import { button, editor, noteText, openNote, readEntry, seedEntries, title } from './entries'
import { expect, test } from './server'

test('Ссылка на раздел после выбора сохраняет название с # и прокручивает к первому заголовку', async ({ app, page, isMobile }) => {
  const name = 'Образцы #3 для печати'
  const section = 'Сухие смеси'
  const body = ['# Лаборатория', ...Array(65).fill('Образцы в бумажных пакетах.'), '## Сухие **смеси**', 'Слой белой глины.',
    '## Сухие смеси', 'Известь в мешке.'].join('\n')
  const { refs } = await seedEntries(page, app, [
    { op: 'create', area: 'notes', title: 'Образцы' },
    { op: 'create', area: 'notes', ref: 'book', title: name, body },
    { op: 'create', area: 'planner', title: name, done: false },
    { op: 'create', area: 'notes', ref: 'index', title: 'Что взять с собой' },
  ])
  await openNote(page, refs.index!)
  const text = noteText(page)
  await text.click()
  await page.keyboard.insertText('[[Образцы #')
  const list = page.getByRole('listbox')
  const namesakes = list.getByRole('option').filter({ hasText: name })
  await expect(namesakes).toHaveCount(2)
  const choice = namesakes.filter({ hasText: 'Заметки' })
  if (isMobile) await choice.tap()
  else await choice.click()
  const heading = list.getByRole('option', { name: section, exact: true })
  await expect(heading).toHaveCount(1)
  await expect(list.getByRole('option')).toHaveText(['Вся заметка', 'Лаборатория', section])
  if (isMobile) {
    await expect.poll(() => list.evaluate((node) => {
      const { left, right } = node.closest('.cm-tooltip-autocomplete')!.getBoundingClientRect()
      return Math.min(left, document.documentElement.clientWidth - right)
    })).toBeGreaterThanOrEqual(8)
    await heading.tap()
  }
  else {
    await expect.poll(async () => {
      await page.keyboard.press('ArrowUp')
      return heading.getAttribute('aria-selected')
    }).toBe('true')
    await page.keyboard.press('Enter')
  }
  await expect(list).toBeHidden()
  const saved = () => readEntry(page.request, app.origin, refs.index!)
  const withSection = {
    entry: { body: `[[${name}#${section}]]` }, links: [{ targetId: refs.book, headingAt: name.length }],
  }
  await expect.poll(saved).toMatchObject(withSection)
  await text.press('ControlOrMeta+z')
  await expect.poll(saved).toMatchObject({
    entry: { body: `[[${name}]]` }, links: [{ targetId: refs.book, area: 'notes' }],
  })
  await text.press('ControlOrMeta+Shift+KeyZ')
  await expect.poll(saved).toMatchObject(withSection)
  await button(editor(page), 'Просмотр').click()
  await text.getByRole('link', { name: name + ' › ' + section }).click()
  await expect(title(page)).toHaveValue(name)
  await expect(text.getByText('Слой белой глины.', { exact: true })).toBeInViewport()
  await expect.poll(async () => editor(page).locator('[data-entry-scroll]').evaluate(el => el.scrollTop)).toBeGreaterThan(300)
})

test('Ссылка с подписью и утраченным заголовком открывает начало записи', async ({ app, page }) => {
  const { refs } = await seedEntries(page, app, [
    { op: 'create', area: 'notes', ref: 'book', title: 'Образцы', body: '## Состав\nСверить пропорции.' },
    { op: 'create', area: 'notes', ref: 'index', title: 'Каталог', body: '[[Образцы#Рецепты|список смесей]]' },
  ])
  await openNote(page, refs.index!)
  await noteText(page).getByRole('link', { name: 'список смесей' }).click()
  await expect(title(page)).toHaveValue('Образцы')
  await expect(page.getByText('Заголовок не найден. Открыто начало записи.', { exact: true })).toBeVisible()
  await expect(title(page)).toBeInViewport()
})
