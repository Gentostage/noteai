import type { EntryCommand } from '../shared/planner'
import { button, editNote, editor, entriesPath, entry, noteText, seedEntries, title, writeEntries } from './entries'
import { expect, openSection, test } from './server'

test('Общий тег заметки открывает отбор и удаляется с отдельными счётчиками', async ({ app, page, isMobile }) => {
  const tag = 'Керамика'
  const pinned = 'Каталог чашек'
  const oldTitle = 'Глиняные образцы'
  const newTitle = 'Новые глиняные образцы'
  const body = 'Сверить цвет глазури.'
  const { refs } = await seedEntries(page, app, [
    { op: 'create', area: 'boards', ref: 'board', title: 'Выставка', folder: true },
    { op: 'create', parentId: '$board', ref: 'column', title: 'Подготовка', folder: true },
    { op: 'create', parentId: '$column', title: 'Обжиг', addTags: [tag, 'Только на доске'] },
    { op: 'create', title: 'Выбрать печь', addTags: [tag] },
    { op: 'create', title: 'Заказать глину', addTags: [tag] },
    { op: 'create', area: 'notes', ref: 'pinned', title: pinned, addTags: [tag] },
    { op: 'create', area: 'notes', ref: 'folder', title: 'Мастерская', folder: true },
    { op: 'create', parentId: '$folder', title: 'Пробный обжиг', addTags: [tag] },
    { op: 'create', area: 'notes', title: 'Рамы для стендов', addTags: ['Оформление'] },
    { op: 'create', area: 'notes', ref: 'note', title: oldTitle, body },
  ])
  await writeEntries(page.request, app.origin, [{ op: 'pin', id: refs.pinned!, expectedVersion: 1, pinned: true }])
  await openSection(page, 'Заметки')

  const list = page.getByRole('main', { name: 'Список заметок', exact: true })
  const filters = list.getByRole('group', { name: 'Отбор по тегам', exact: true })
  async function checkRowCenters() {
    await expect(list.getByText('Мастерская', { exact: true })).toBeVisible()
    const offsets = await list.getByRole('listitem').evaluateAll((rows, mobile) => {
      function center(element: Element) {
        const { top, height } = element.getBoundingClientRect()
        return top + height / 2
      }
      const labels = mobile ? '.note-labels' : '.note-title, .note-folder'
      return rows.flatMap((row) => {
        const parts = row.querySelectorAll(`${labels}, .note-time, .note-row-tags [aria-hidden="true"], .note-menu`)
        return Array.from(parts, part => Math.abs(center(part) - center(row)))
      })
    }, isMobile)
    expect(Math.max(...offsets)).toBeLessThan(1)
  }
  await expect(button(filters, tag)).toHaveAttribute('aria-pressed', 'false')
  await expect(button(filters, 'Только на доске')).toHaveCount(0)
  await checkRowCenters()
  await button(list, oldTitle).click()
  await editNote(page)
  await title(page).fill(newTitle)
  await button(editor(page), 'Добавить тег').click()
  const search = page.getByRole('textbox', { name: 'Найти или создать тег' })
  await search.fill('керамика')
  await search.press('Enter')
  await expect(button(page, tag)).toHaveAttribute('aria-pressed', 'true')
  await expect(search).toHaveValue('')
  await search.press('Escape')
  await expect(search).toBeHidden()
  await button(editor(page), 'Просмотр').click()

  const filter = `Отобрать по тегу «${tag}»`
  await button(editor(page), filter).click()
  const clear = button(filters, `Снять отбор по тегу «${tag}»`)
  await expect(clear).toHaveAttribute('aria-pressed', 'true')
  await expect(button(list.getByRole('region', { name: 'Закреплённые' }), pinned)).toBeVisible()
  const otherNotes = list.getByRole('region', { name: 'Остальные' })
  const saved = entry(otherNotes, refs.note!)
  await expect(saved).toHaveAccessibleName(newTitle)
  await expect(button(otherNotes, 'Пробный обжиг')).toBeVisible()
  await expect(button(list, 'Рамы для стендов')).toHaveCount(0)
  await checkRowCenters()
  if (isMobile) await expect(saved).toHaveAccessibleDescription(/Керамика/)
  else await expect(button(otherNotes.getByRole('listitem').filter({ has: button(page, newTitle) }), filter)).toBeVisible()

  await clear.click()
  await expect(button(filters, tag)).toHaveAttribute('aria-pressed', 'false')
  await expect(button(list, 'Рамы для стендов')).toBeVisible()
  await button(list, newTitle).click()
  await expect(noteText(page)).toHaveText(body)
  await editNote(page)
  await button(editor(page), 'Добавить тег').click()
  await button(page, `Настройки тега «${tag}»`).click()
  await button(page, 'Удалить').click()
  const confirm = page.getByRole('dialog', { name: `Удалить тег «${tag}»?`, exact: true })
  await expect(confirm).toHaveAccessibleDescription('Карточек 1 · Дел 2 · Заметок 3')
  const [response] = await Promise.all([
    page.waitForResponse((response) => {
      const request = response.request()
      return request.method() === 'POST' && new URL(request.url()).pathname === entriesPath
        && (request.postDataJSON() as { commands: EntryCommand[] }).commands.some(command => command.op === 'deleteTag')
    }),
    button(confirm, 'Удалить').click(),
  ])
  expect(response.ok()).toBe(true)
  expect(response.request().postDataJSON().commands).toMatchObject([
    { op: 'deleteTag', expectedCardCount: 1, expectedTaskCount: 2, expectedNoteCount: 3 },
  ])
  await expect(confirm).toBeHidden()
  await expect(button(page, tag)).toHaveCount(0)
  await search.press('Escape')
  await expect(search).toBeHidden()
  await button(editor(page), 'Просмотр').click()
  await expect(button(editor(page), filter)).toHaveCount(0)
  await openSection(page, 'Заметки')
  await expect(button(filters, 'Оформление')).toBeVisible()
  await expect(button(filters, tag)).toHaveCount(0)
})
