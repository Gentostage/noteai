import type { Locator, Page } from '@playwright/test'
import { button, editNote, editor, noteText, openNote, openTasks, readEntry, seedEntries, taskText, title } from './entries'
import { expect, openSection, test } from './server'

test('Выноска меняет только вид по явному выбору, выделение не затрагивает код', async ({ app, page }) => {
  const name = 'Контроль оттиска'
  const body = [
    'Перед запуском', '', '> [!sample] Взять ==две **пробы**==.', '> Проверить толщину.', '',
    '> [!tip] Подписать край.', '', '`==в коде==` и x == 4',
  ].join('\n')
  const { refs } = await seedEntries(page, app, [{ op: 'create', area: 'notes', title: name, ref: 'note', body }])
  await openNote(page, refs.note!, name)
  const text = noteText(page)
  const setting = button(text, 'Вид выноски')
  await expect(text.getByRole('img', { name: 'Заметка' })).toBeVisible()
  await expect(text.getByRole('img', { name: 'Совет' })).toBeInViewport({ ratio: 1 })
  await expect(setting).toHaveCount(0)
  await expect(text.locator('mark.md-highlight')).toHaveText('две пробы')
  await expect(text.locator('code')).toHaveText('==в коде==')
  await editNote(page)
  await title(page).fill(name + ' на сегодня')
  const current = async () => (await readEntry(page.request, app.origin, refs.note!)).entry
  await expect.poll(current).toMatchObject({ title: name + ' на сегодня', body })
  await setting.first().click()
  await page.getByRole('menuitem', { name: 'Внимание' }).click()
  await expect.poll(current).toMatchObject({ body: body.replace('[!sample]', '[!warning]') })
  await button(editor(page), 'Просмотр').click()
  await expect(text.getByRole('img', { name: 'Внимание' })).toBeVisible()
  await expect(text.getByRole('img', { name: 'Совет' })).toBeInViewport({ ratio: 1 })
})

async function insertQuote(page: Page, field: Locator) {
  await field.focus()
  await field.press('ControlOrMeta+End')
  await page.keyboard.insertText('/цит')
  const option = page.getByRole('option', { name: /Цитата/ })
  await expect(option).toBeVisible()
  await expect(page.getByRole('option', { name: /Шаблон/ })).toHaveCount(0)
  await option.click()
  await page.keyboard.insertText('Вторая строка')
}

test('Вставка работает в деле и карточке, быстрая заметка оставляет команду как текст', async ({ page, app }) => {
  const { refs } = await seedEntries(page, app, [
    { op: 'create', quick: true, body: 'Быстрый набросок', ref: 'quick' },
    { op: 'create', title: 'Открыть стенд', done: false, ref: 'task' },
    { op: 'create', area: 'boards', title: 'Мастерская', folder: true, ref: 'board' },
    { op: 'create', title: 'Замысел', folder: true, parentId: '$board', ref: 'column' },
    { op: 'create', title: 'Эскиз стенда', parentId: '$column', ref: 'card' },
  ])
  const body = async (id: string) => (await readEntry(page.request, app.origin, id)).entry.body
  await page.getByTestId('quick-note-open').click()
  const quick = page.getByTestId('quick-note-editor').getByRole('textbox', { name: 'Текст заметки' })
  await quick.fill('/цит')
  await expect.poll(() => body(refs.quick!)).toBe('/цит')
  await expect(page.getByRole('listbox')).toHaveCount(0)
  await quick.press('Escape')
  const tasks = await openTasks(page)
  await tasks.getByText('Открыть стенд', { exact: true }).click()
  await insertQuote(page, taskText(page))
  await expect.poll(() => body(refs.task!)).toBe('> Вторая строка')
  await openSection(page, 'Мастерская')
  await page.getByTestId('board-card').filter({ hasText: 'Эскиз стенда' }).click()
  await insertQuote(page, page.getByRole('textbox', { name: 'Описание карточки' }))
  await expect.poll(() => body(refs.card!)).toBe('> Вторая строка')
  await page.keyboard.press('ControlOrMeta+a')
  await button(page.getByRole('toolbar', { name: 'Оформление' }), 'Курсив').click()
  await expect.poll(() => body(refs.card!)).toBe('> *Вторая строка*')
})
