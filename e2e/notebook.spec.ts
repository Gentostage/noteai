import type { EntryCommand } from '../shared/planner'
import { button, entry, entryAction, folder, openNote, openNotebook, openTasks, seedEntries, title } from './entries'
import { expect, openPanel, test } from './server'

test('Меню папки остаётся открытым до выбора действия, создаёт вложенные папки и заметки', async ({ app, page, isMobile }) => {
  const { refs } = await seedEntries(page, app, [
    { op: 'create', area: 'notes', ref: 'box', title: 'Оттиски', folder: true },
  ])
  const tree = await openNotebook(page)
  const name = tree.getByRole('textbox', { name: 'Название', exact: true })
  async function nameFromMenu(parent: string, action: string, value: string) {
    const trigger = button(tree, 'Меню: ' + parent)
    if (isMobile) await trigger.tap()
    else {
      await tree.getByRole('treeitem', { name: parent, exact: true }).hover()
      await trigger.click()
    }
    const item = page.getByRole('menuitem', { name: action, exact: true })
    await expect(item).toBeVisible()
    await expect(trigger).toHaveAttribute('aria-expanded', 'true')
    if (isMobile) await item.tap()
    else await item.click()
    await expect(name).toBeFocused()
    await name.fill(value)
    await name.press('Enter')
  }

  await nameFromMenu('Оттиски', 'Переименовать', 'Гравюры')
  await expect(folder(tree, refs.box!)).toHaveText('Гравюры')
  await expect(folder(tree, refs.box!)).toBeFocused()
  await nameFromMenu('Гравюры', 'Новая папка', 'Эскизы')
  await expect(tree.getByRole('treeitem', { name: 'Эскизы' })).toHaveAttribute('aria-level', '2')
  await nameFromMenu('Эскизы', 'Новая заметка', 'Лист первый')
  await expect(title(page)).toHaveValue('Лист первый')
  await expect(page.getByRole('navigation', { name: 'Путь к заметке' })).toHaveText('Гравюры / Эскизы')
})

test('Меню папки по Shift+F10 возвращает фокус в дерево и позволяет переместить папку', async ({ app, page }) => {
  const { refs } = await seedEntries(page, app, [
    { op: 'create', area: 'notes', ref: 'box', title: 'Материалы', folder: true },
    { op: 'create', area: 'notes', title: 'Проекты', folder: true },
  ])
  const tree = await openNotebook(page)
  const row = folder(tree, refs.box!)
  const move = page.getByRole('menuitem', { name: 'Переместить', exact: true })
  await row.press('Shift+F10')
  await expect(move).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(move).toBeHidden()
  await expect(row).toBeFocused()

  await page.keyboard.press('Shift+F10')
  await move.press('Enter')
  const picker = page.getByRole('dialog', { name: 'Куда переместить' })
  const search = picker.getByRole('searchbox', { name: 'Найти папку' })
  await expect(search).toBeFocused()
  await search.fill('Проекты')
  await search.press('Enter')
  await expect(picker).toBeHidden()
  await expect(row).toHaveAttribute('aria-level', '2')
  await expect(row).toBeFocused()
})

test('Папки и заметки различаются по действию, раскрытие и путь сохраняются', async ({ app, page }) => {
  const name = 'Альбом отпечатков'
  const { refs } = await seedEntries(page, app, [
    { op: 'create', ref: 'album', title: name, area: 'notes', folder: true },
    { op: 'create', ref: 'page', title: 'Пробный оттиск', parentId: '$album' },
    { op: 'create', ref: 'namesake', title: name, area: 'notes' },
    { op: 'create', title: 'Архив 10', area: 'notes', folder: true },
    { op: 'create', title: 'Архив 2', area: 'notes', folder: true },
    { op: 'create', title: 'Лист 10', area: 'notes' },
    { op: 'create', title: 'Лист 2', area: 'notes' },
  ])

  const tree = await openNotebook(page)
  await expect(tree.getByRole('treeitem')).toHaveText([name, 'Архив 2', 'Архив 10', name, 'Лист 2', 'Лист 10'])
  const album = folder(tree, refs.album!)
  const row = entry(tree, refs.page!)
  await expect(album).toHaveAttribute('aria-expanded', 'false')
  await expect(row).toBeHidden()
  await album.press('Enter')
  await expect(album).toHaveAttribute('aria-expanded', 'true')
  await expect(page.getByTestId('home-page')).toBeVisible()
  await row.press('Enter')
  await expect(title(page)).toHaveValue('Пробный оттиск')
  const trail = page.getByRole('navigation', { name: 'Путь к заметке', exact: true })
  await expect(trail).toHaveText(name)

  await openNotebook(page)
  await expect(album).toHaveAttribute('aria-expanded', 'true')
  await expect(row).toHaveAttribute('aria-current', 'page')
  await entry(tree, refs.namesake!).press('Enter')
  await expect(title(page)).toHaveValue(name)
  await expect(trail).toBeHidden()
  await entryAction(page, 'Переместить')
  const placement = page.getByRole('dialog', { name: 'Переместить в', exact: true })
  await expect(button(placement, name)).toBeVisible()
  await expect(button(placement, 'Архив 10')).toBeVisible()
  await expect(button(placement, 'Лист 2')).toHaveCount(0)
  await button(placement, 'Архив 2').click()
  await expect(trail).toHaveText('Архив 2')
})

test('Поиск по тексту из панели и редактора, создание и переход с клавиатуры', async ({ app, page }) => {
  const { refs } = await seedEntries(page, app, [
    { op: 'create', ref: 'root', title: 'Полевые записи', area: 'notes', folder: true },
    { op: 'create', title: 'Альбом слепков', body: 'Слой палеогена', parentId: '$root' },
    { op: 'create', title: 'Каталог пород', body: 'Раздел о палеогене', area: 'notes' },
    { op: 'create', title: 'Палеоген', area: 'notes', folder: true },
    { op: 'create', title: 'Сверить список', body: 'Материалы о палеогене', done: false },
  ])
  const panel = await openPanel(page)
  await button(panel, 'Найти, Ctrl+K').click()
  const dialog = page.getByRole('dialog', { name: 'Поиск', exact: true })
  const query = dialog.getByRole('searchbox', { name: 'Поиск', exact: true })
  await expect(query).toBeFocused()
  await query.fill('палеоген')
  const results = dialog.getByRole('option')
  await expect(results).toHaveCount(4)
  const notes = dialog.getByRole('group', { name: 'Заметки' })
  await expect(notes.getByRole('option', { name: /Альбом слепков/ })).toContainText('Полевые записи')
  await expect(notes.getByRole('option', { name: /Каталог пород/ })).toContainText('Раздел о палеогене')
  await expect(results.filter({ hasText: /^Создать заметку «палеоген»$/ })).toBeVisible()
  await expect(notes.getByRole('option', { name: 'Палеоген', exact: true })).toHaveCount(0)
  await expect(dialog.getByRole('group', { name: 'Дела' }).getByRole('option')).toContainText('Сверить список')
  await results.filter({ hasText: 'Альбом слепков' }).click()
  await expect(title(page)).toHaveValue('Альбом слепков')

  const newTitle = 'Образцы для витрины'
  await page.keyboard.press('Control+k')
  await expect(query).toBeFocused()
  await query.fill(newTitle)
  await expect(results).toHaveText([`Создать заметку «${newTitle}»`])
  await expect(results).toHaveAttribute('aria-selected', 'true')
  await query.press('Enter')
  await expect(dialog).toBeHidden()
  await expect(title(page)).toHaveValue(newTitle)
  const tree = await openNotebook(page)
  await expect(tree.getByRole('treeitem', { name: newTitle, exact: true })).toHaveAttribute('aria-current', 'page')
  const root = folder(tree, refs.root!)
  if (await root.getAttribute('aria-expanded') === 'true') await root.click()
  await expect(tree.getByRole('treeitem', { name: 'Альбом слепков' })).toBeHidden()
})

test('Ветка ежедневника переносится в папки, отдельная заметка перемещается в оба раздела', async ({ app, page }) => {
  const branch = ['Коллекция пород', 'Осадочные породы', 'Известняк', 'Обломки', 'Пробный образец']
  const { refs } = await seedEntries(page, app, branch.map((name, level): EntryCommand => ({
    op: 'create', title: name, ref: `level${level}`, ...(level ? { parentId: `$level${level - 1}` } : {}),
  })))
  const planner = await openTasks(page)
  await entry(planner, refs.level0!).click()
  await expect(title(page)).toHaveValue(branch[0]!)
  await entryAction(page, 'Перенести в заметки')
  await expect(page.getByRole('main', { name: 'Заметка', exact: true })).toBeVisible()
  const tree = await openNotebook(page)
  for (const name of branch.slice(0, -1)) {
    const row = tree.getByRole('treeitem', { name, exact: true }).and(tree.locator('[aria-expanded]'))
    await expect(row).toBeVisible()
    if (await row.getAttribute('aria-expanded') === 'false') await row.click()
    await expect(row).toHaveAttribute('aria-expanded', 'true')
  }
  await expect(entry(tree, refs.level4!)).toBeVisible()
  await openNote(page, refs.level4!, branch[4])
  await expect(page.getByRole('navigation', { name: 'Путь к заметке', exact: true }))
    .toHaveText(branch.slice(0, -1).join(' / '))
  await entryAction(page, 'Перенести в ежедневник')
  await expect(planner.getByRole('tab', { name: 'Дела', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(entry(planner, refs.level0!)).toBeHidden()
  await entry(planner, refs.level4!).click()
  await expect(title(page)).toHaveValue(branch[4]!)
  await entryAction(page, 'Перенести в заметки')
  await expect(page.getByRole('main', { name: 'Заметка', exact: true })).toBeVisible()
  await expect(entry(await openNotebook(page), refs.level4!)).toHaveAttribute('aria-level', '1')
})
