import type { EntryCommand } from '../shared/planner'
import { button, entry, entryAction, folder, openNote, openNotebook, openTasks, seedEntries, title } from './entries'
import { expect, openPanel, test } from './server'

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
  const dialog = page.getByRole('dialog', { name: 'Найти или создать заметку', exact: true })
  const query = dialog.getByRole('searchbox', { name: 'Найти или создать заметку', exact: true })
  await expect(query).toBeFocused()
  await query.fill('палеоген')
  const results = dialog.getByRole('option')
  await expect(results).toHaveCount(3)
  await expect(results.filter({ hasText: 'Альбом слепков' })).toContainText('Полевые записи')
  await expect(results.filter({ hasText: /^Каталог пород$/ })).toBeVisible()
  await expect(results.filter({ hasText: /^Создать «палеоген»$/ })).toBeVisible()
  await expect(results.getByText('Палеоген', { exact: true })).toHaveCount(0)
  await expect(results.getByText('Сверить список', { exact: true })).toHaveCount(0)
  await results.filter({ hasText: 'Альбом слепков' }).click()
  await expect(title(page)).toHaveValue('Альбом слепков')

  const newTitle = 'Образцы для витрины'
  await page.keyboard.press('Control+k')
  await expect(query).toBeFocused()
  await query.fill(newTitle)
  await expect(results).toHaveText([`Создать «${newTitle}»`])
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
