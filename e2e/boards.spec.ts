import type { Locator, Page, Request } from '@playwright/test'
import type { EntryCommand } from '../shared/planner'
import { png } from '../tests/image-fixtures'
import { button, editor, entriesPath, entry, noteText, readEntry, seedEntries, title, writeEntries } from './entries'
import { expect, openApp, openPanel, openSection, test } from './server'

const ideas = 'Идеи'
const progress = 'В работе'
const done = 'Готово'
const board = (page: Page) => page.getByTestId('board-page')
const column = (page: Page, name: string) => board(page).getByRole('region', { name, exact: true })
const cards = (column: Locator) => column.getByTestId('board-card')
const cardDialog = (page: Page) => page.getByTestId('board-card-dialog')
const cardTitle = (page: Page) => cardDialog(page).getByLabel('Название карточки', { exact: true })
const cardColumn = (page: Page) => cardDialog(page).getByLabel('Колонка', { exact: true })
const description = (page: Page) => cardDialog(page).locator('.cm-content')

function boardEntries(title: string, entries: EntryCommand[]): EntryCommand[] {
  return [
    { op: 'create', area: 'boards', ref: 'board', title, folder: true },
    { op: 'create', parentId: '$board', ref: 'ideas', title: ideas, folder: true },
    { op: 'create', parentId: '$board', ref: 'progress', title: progress, folder: true },
    { op: 'create', parentId: '$board', ref: 'done', title: done, folder: true },
    ...entries,
  ]
}

async function openBoard(page: Page, name: string) {
  await openSection(page, name)
  await expect(board(page)).toHaveAccessibleName(name)
}

function commandsOf(request: Request): EntryCommand[] {
  if (request.method() !== 'POST' || new URL(request.url()).pathname !== entriesPath) return []
  return (request.postDataJSON() as { commands: EntryCommand[] }).commands
}

function watchMoves(page: Page) {
  const writes: EntryCommand[][] = []
  page.on('request', (request) => {
    const commands = commandsOf(request)
    if (commands.some(command => command.op === 'move')) writes.push(commands)
  })
  return writes
}

async function saveMove(page: Page, move: () => Promise<unknown>) {
  const [response] = await Promise.all([
    page.waitForResponse(response => commandsOf(response.request()).some(command => command.op === 'move')),
    move(),
  ])
  expect(response.ok()).toBe(true)
  await response.finished()
}

async function bounds(locator: Locator) {
  const rect = await locator.boundingBox()
  if (!rect) throw new Error('Карточка или колонка для переноса не видна')
  return rect
}

async function point(locator: Locator, height = 0.5) {
  const rect = await bounds(locator)
  return { x: rect.x + rect.width / 2, y: rect.y + height * rect.height }
}

async function cardGesture(page: Page, isMobile: boolean) {
  const session = isMobile ? await page.context().newCDPSession(page) : undefined
  return {
    async start(source: Locator) {
      await source.scrollIntoViewIfNeeded()
      const start = await point(source)
      if (session) {
        await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [start] })
        await expect(board(page).locator('.board-card-placeholder')).toBeVisible()
      }
      else {
        await page.mouse.move(start.x, start.y)
        await page.mouse.down()
      }
      return start
    },
    async move(to: { x: number, y: number }) {
      if (session) await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [to] })
      else await page.mouse.move(to.x, to.y, { steps: 6 })
    },
    async end() {
      if (session) await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      else await page.mouse.up()
    },
    async dispose() { await session?.detach() },
  }
}

test('Доска создаётся в панели, карточки вводятся подряд, удаление колонки показывает число карточек', async ({ app, page }) => {
  const name = 'Выставка работ'
  const moved = 'Подписать работу'
  const drafts = ['Подобрать раму', 'Подготовить лист']
  await openApp(page, app)
  const panel = await openPanel(page)
  await button(panel, 'Новая доска').click()
  const nameField = panel.getByRole('textbox', { name: 'Название', exact: true })
  await expect(nameField).toBeFocused()
  await nameField.fill(name)
  await nameField.press('Enter')
  await expect(board(page)).toHaveAccessibleName(name)
  await expect(board(page).getByTestId('board-column').getByRole('heading')).toHaveText([ideas, progress, done])

  const first = column(page, ideas)
  const quickAdd = first.getByTestId('board-add-card')
  await quickAdd.click()
  const input = first.getByRole('textbox', { name: 'Новая карточка', exact: true })
  for (const cardName of [...drafts, moved]) {
    await expect(input).toBeFocused()
    await input.fill(cardName)
    await input.press('Enter')
    await expect(button(first, cardName)).toBeVisible()
    await expect(input).toHaveValue('')
  }
  await input.press('Escape')
  await expect(input).toBeHidden()
  await expect(quickAdd).toBeFocused()

  await button(first, moved).click()
  await expect(cardTitle(page)).toHaveValue(moved)
  await saveMove(page, () => cardColumn(page).selectOption({ label: progress }))
  await button(cardDialog(page), 'Закрыть').click()
  await expect(cardDialog(page)).toBeHidden()
  await expect(cards(column(page, progress))).toHaveText([moved])
  await expect(cards(first)).toHaveText(drafts)

  await first.getByTestId('board-column-menu').click()
  await page.getByRole('menuitem', { name: 'Удалить', exact: true }).click()
  const confirmation = page.getByRole('dialog', { name: 'Удалить колонку «Идеи»?', exact: true })
  await expect(confirmation).toContainText('В колонке 2 карточки.')
  await button(confirmation, 'Удалить').click()
  await expect(confirmation).toBeHidden()
  await expect(first).toHaveCount(0)
  await page.reload()
  await expect(board(page)).toHaveAccessibleName(name)
  await expect(board(page).getByTestId('board-column').getByRole('heading')).toHaveText([progress, done])
  await expect(cards(column(page, progress))).toHaveText([moved])
})

test('Прокрутка от карточки не начинает перенос, «Назад» оставляет видимую колонку @touch', async ({ app, page }) => {
  const name = 'Маршруты по острову'
  await seedEntries(page, app, boardEntries(name, [
    { op: 'create', parentId: '$ideas', title: 'Прогулка к маяку' },
    { op: 'create', parentId: '$progress', title: 'Тропа у озера' },
    { op: 'create', parentId: '$done', title: 'Крутой берег' },
  ]))
  await openBoard(page, name)
  const moves = watchMoves(page)
  const session = await page.context().newCDPSession(page)
  const strip = page.getByTestId('board-columns')
  const card = await bounds(button(column(page, ideas), 'Прогулка к маяку'))
  const from = { x: card.x + card.width - 16, y: card.y + card.height / 2 }
  const scrolled = strip.evaluate(el => new Promise<number>((resolve) => {
    el.addEventListener('scrollend', () => resolve(el.scrollLeft), { once: true })
  }))
  await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [from] })
  for (let i = 1; i <= 12; i++) {
    await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: from.x - i * 19, y: from.y }] })
  }
  await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await session.detach()
  const position = () => strip.evaluate(el => el.scrollLeft)
  const left = await scrolled
  expect(left).toBeGreaterThan(0)
  await expect(cardDialog(page)).toBeHidden()
  // Инерция прокрутки зависит от устройства.
  const next = cards(column(page, progress)).or(cards(column(page, done)))
  const visible = await next.evaluateAll(rows => rows.findIndex(row => {
    const rect = row.getBoundingClientRect()
    return rect.left >= 0 && rect.right <= window.innerWidth
  }))
  expect(visible).toBeGreaterThanOrEqual(0)
  await next.nth(visible).tap()
  await expect(cardTitle(page)).toHaveValue(visible === 0 ? 'Тропа у озера' : 'Крутой берег')
  await page.goBack()
  await expect(cardDialog(page)).toBeHidden()
  expect(await position()).toBe(left)
  expect(moves).toEqual([])
})

test('При переносе на другую доску загрузка файла продолжается в открытом редакторе', async ({ app, page }) => {
  const name = 'Чертежи'
  const { refs } = await seedEntries(page, app, boardEntries(name, [
    { op: 'create', ref: 'card', title: 'Эскиз', parentId: '$ideas', body: 'Вид сверху.' },
    { op: 'create', ref: 'next', area: 'boards', title: 'Стенды', folder: true },
    { op: 'create', ref: 'place', parentId: '$next', title: 'Принятые', folder: true },
  ]))
  await openBoard(page, name)
  await button(column(page, ideas), 'Эскиз').click()
  const body = description(page)
  await expect(body).toHaveText('Вид сверху.')
  await body.press('ControlOrMeta+End')
  const upload = Promise.withResolvers<undefined>()
  await page.route(app.origin + '/api/files', async (route) => {
    await upload.promise
    await route.continue()
  }, { times: 1 })
  try {
    const chooser = page.waitForEvent('filechooser')
    await button(cardDialog(page), 'Добавить картинку или файл').click()
    await (await chooser).setFiles({ name: 'вид.png', mimeType: 'image/png', buffer: png() })
    await expect(button(body, 'Отменить загрузку')).toBeVisible()
    await writeEntries(page.request, app.origin, [{ op: 'move', id: refs.card!, parentId: refs.place! }])
    await expect(cardColumn(page)).toHaveValue(refs.place!)
    await expect(button(body, 'Отменить загрузку')).toBeVisible()
  }
  finally { upload.resolve(undefined) }
  await expect(button(body, 'Открыть вид.png')).toBeVisible()
  await expect.poll(() => readEntry(page.request, app.origin, refs.card!)).toMatchObject({
    entry: { body: 'Вид сверху.\n![[вид.png]]\n', parentId: refs.place },
  })
  await page.goBack()
  await expect(cardDialog(page)).toBeHidden()
  await expect(board(page)).toHaveAccessibleName('Стенды')
  await expect(button(column(page, 'Принятые'), 'Эскиз')).toBeVisible()
})

test('Перенос мышью и удержанием, отмена и Alt со стрелками сохраняют порядок карточек', async ({ app, page, isMobile }) => {
  const name = 'Сборка макета'
  const [moving, second, third, neighbor] = ['Стенка', 'Основание', 'Крышка', 'Крепление'] as const
  const { refs } = await seedEntries(page, app, boardEntries(name, [
    { op: 'create', ref: 'moving', parentId: '$ideas', title: moving },
    { op: 'create', parentId: '$ideas', title: second },
    { op: 'create', parentId: '$ideas', title: third },
    { op: 'create', ref: 'neighbor', parentId: '$progress', title: neighbor },
  ]))
  await openBoard(page, name)
  const first = column(page, ideas)
  const next = column(page, progress)
  const placeholder = '.board-card-placeholder'
  const previewEnd = (column: Locator) => column.locator(`${placeholder}:last-child`)
  const previewBefore = (column: Locator) => column.locator(`${placeholder} + [data-testid="board-card"]`)
  const moves = watchMoves(page)
  const gesture = await cardGesture(page, isMobile)
  async function saveOrder(move: () => Promise<unknown>) {
    const [refresh] = await Promise.all([
      page.waitForResponse((response) => {
        const url = new URL(response.url())
        return url.pathname === '/api/boards' && url.searchParams.get('id') === refs.board
      }),
      saveMove(page, move),
    ])
    expect(refresh.ok()).toBe(true)
    await refresh.finished()
  }
  try {
    const end = await point(button(first, third), 0.8)
    await gesture.start(button(first, moving))
    await gesture.move(end)
    await expect(previewEnd(first)).toBeVisible()
    expect(moves).toEqual([])
    await saveOrder(gesture.end)
    await expect(cards(first)).toHaveText([second, third, moving])

    const start = await gesture.start(button(first, moving))
    await gesture.move({ x: start.x + 12, y: start.y })
    await expect(previewEnd(first)).toBeVisible()
    await gesture.end()
    await expect(cards(first)).toHaveText([second, third, moving])
    expect(moves).toHaveLength(1)

    const beforeFirst = await point(button(first, second), 0.2)
    await gesture.start(button(first, moving))
    await gesture.move(beforeFirst)
    await expect(previewBefore(first)).toHaveAccessibleName(second)
    await page.keyboard.press('Escape')
    await gesture.end()
    await expect(cards(first)).toHaveText([second, third, moving])
    await expect(cardDialog(page)).toBeHidden()
    expect(moves).toHaveLength(1)

    const beforeNeighbor = await point(button(next, neighbor), 0.2)
    await gesture.start(button(first, moving))
    if (isMobile) {
      const strip = page.getByTestId('board-columns')
      const frame = await bounds(strip)
      const scrollFrom = await strip.evaluate(element => element.scrollLeft)
      await gesture.move({ x: frame.x + frame.width - 4, y: beforeNeighbor.y })
      await expect.poll(() => strip.evaluate(element => element.scrollLeft), { intervals: [20] }).toBeGreaterThan(scrollFrom + 70)
      const target = await bounds(next)
      await gesture.move({ x: Math.min(target.x + target.width / 2, frame.x + frame.width - 55), y: beforeNeighbor.y })
    }
    else await gesture.move(beforeNeighbor)
    await expect(previewBefore(next)).toHaveAccessibleName(neighbor)
    expect(moves).toHaveLength(1)
    await saveOrder(gesture.end)
    await expect(cards(first)).toHaveText([second, third])
    await expect(cards(next)).toHaveText([moving, neighbor])
  }
  finally { await gesture.dispose() }

  const moved = button(next, moving)
  await saveOrder(() => moved.press('Alt+ArrowDown'))
  await expect(cards(next)).toHaveText([neighbor, moving])
  await moved.press('Alt+ArrowDown')
  await saveOrder(() => moved.press('Alt+ArrowUp'))
  await expect(cards(next)).toHaveText([moving, neighbor])
  expect(moves).toEqual([
    [{ op: 'move', area: 'boards', id: refs.moving, parentId: refs.ideas, beforeId: null, expectedVersion: 1 }],
    [{ op: 'move', area: 'boards', id: refs.moving, parentId: refs.progress, beforeId: refs.neighbor, expectedVersion: 2 }],
    [{ op: 'move', area: 'boards', id: refs.moving, parentId: refs.progress, beforeId: null, expectedVersion: 3 }],
    [{ op: 'move', area: 'boards', id: refs.moving, parentId: refs.progress, beforeId: refs.neighbor, expectedVersion: 4 }],
  ])
  if (isMobile) await moved.tap()
  else await moved.click()
  await expect(cardTitle(page)).toHaveValue(moving)
})

test('В карточке можно связать заметку и дело, вернуться из заметки и найти карточку по описанию', async ({ app, page }) => {
  const name = 'Полевой атлас'
  const cardName = 'Подготовить маршрут'
  const note = 'Набросок тропы'
  const task = 'Сверить координаты'
  const text = `Проверить седловину по [[${note}]].`
  const { refs } = await seedEntries(page, app, boardEntries(name, [
    { op: 'create', area: 'notes', ref: 'note', title: note, body: 'Тропа проходит по краю леса.' },
    { op: 'create', ref: 'card', title: cardName, parentId: '$ideas', body: text, links: [{ at: text.indexOf('[['), targetId: '$note' }] },
  ]))
  await openBoard(page, name)
  await button(column(page, ideas), cardName).click()
  await expect(cardTitle(page)).toHaveValue(cardName)
  const dialog = cardDialog(page)
  const picker = dialog.getByLabel('Найти заметку или дело', { exact: true })
  await button(dialog, 'Заметка или дело').click()
  await picker.fill(note)
  await button(dialog, note).click()
  await expect(picker).toBeHidden()
  await expect(button(dialog, note)).toBeVisible()

  await button(dialog, 'Заметка или дело').click()
  await picker.fill(task)
  await button(dialog, `Новое дело «${task}»`).click()
  await expect(picker).toBeHidden()
  const check = dialog.getByRole('checkbox', { name: `Отметить дело ${task}`, exact: true })
  await expect(check).toBeVisible()
  await saveMove(page, () => cardColumn(page).selectOption({ label: done }))
  await expect(check).not.toBeChecked()
  await check.click()
  await expect(check).toBeChecked()
  const linked = (await readEntry(page.request, app.origin, refs.card!)).related!.find(item => item.area === 'planner')!
  await writeEntries(page.request, app.origin, [
    { op: 'update', id: linked.id, title: 'Проверить точки', startDate: '2034-05-22' },
    { op: 'mark', id: linked.id, done: false },
  ])
  await expect(dialog.getByRole('checkbox', { name: 'Отметить дело Проверить точки' })).not.toBeChecked()
  await expect(dialog).toContainText('2034')
  await button(dialog, note).click()
  await expect(title(page)).toHaveValue(note)
  await expect(noteText(page)).toHaveText('Тропа проходит по краю леса.')
  const backlinks = editor(page).getByRole('region', { name: 'Ссылаются сюда', exact: true })
  const backlink = entry(backlinks, refs.card!)
  await expect(backlink).toHaveCount(1)
  await expect(backlink).toContainText(cardName)
  await expect(backlink).toContainText(name)
  const { refs: extra } = await writeEntries(page.request, app.origin, [
    { op: 'create', parentId: refs.ideas, title: 'Найти второй маршрут', ref: 'second', relate: [refs.note!] },
  ])
  await expect(entry(backlinks, extra.second!)).toContainText(name)
  await writeEntries(page.request, app.origin, [{ op: 'update', id: extra.second!, unrelate: [refs.note!] }])
  await expect(entry(backlinks, extra.second!)).toHaveCount(0)

  await page.goBack()
  await expect(cardTitle(page)).toHaveValue(cardName)
  await expect(cardColumn(page)).toHaveValue(refs.done!)
  await expect(dialog.getByRole('checkbox', { name: 'Отметить дело Проверить точки' })).not.toBeChecked()
  // В ежедневнике у записи можно убрать статус дела, сохранив саму запись и её дату.
  await writeEntries(page.request, app.origin, [{ op: 'update', id: linked.id, done: null }])
  await expect(dialog.getByRole('checkbox')).toHaveCount(0)
  await expect(button(dialog, 'Проверить точки')).toBeVisible()
  await expect(dialog).toContainText('2034')
  await button(dialog, 'Закрыть').click()
  await expect(dialog).toBeHidden()
  await expect(button(column(page, done), cardName)).toContainText('Проверить точки')

  await page.keyboard.press('ControlOrMeta+k')
  const search = page.getByRole('dialog', { name: 'Поиск', exact: true })
  await search.getByRole('searchbox').fill('седловину')
  const result = search.getByRole('group', { name: 'Карточки', exact: true }).getByRole('option')
  await expect(result).toHaveCount(1)
  await expect(result).toContainText(cardName)
  await expect(result).toContainText(name)
  await result.click()
  await expect(search).toBeHidden()
  await expect(cardTitle(page)).toHaveValue(cardName)
  await expect(cardColumn(page)).toHaveValue(refs.done!)
})

test('Теги создаются из карточки, переименовываются и удаляются со всех карточек', async ({ app, page }) => {
  const name = 'Работа с деревом'
  const first = 'Подготовить стойки'
  const second = 'Покрыть полку'
  await seedEntries(page, app, boardEntries(name, [
    { op: 'create', parentId: '$ideas', title: first },
    { op: 'create', parentId: '$ideas', title: second, addTags: ['Лак'] },
  ]))
  await openBoard(page, name)
  await button(column(page, ideas), first).click()
  const dialog = cardDialog(page)
  await button(dialog, 'Теги').click()
  const field = page.getByRole('textbox', { name: 'Найти или создать тег' })
  await field.fill('Шлифовка')
  await field.press('Enter')
  await expect(button(page, 'Шлифовка')).toHaveAttribute('aria-pressed', 'true')
  await expect(field).toHaveValue('')

  await field.fill('лак')
  await field.press('Enter')
  await expect(button(page, 'Лак')).toHaveAttribute('aria-pressed', 'true')
  await expect(field).toHaveValue('')
  await expect(button(dialog, 'Теги Шлифовка, Лак')).toBeVisible()

  await button(page, 'Настройки тега «Лак»').click()
  const colors = page.getByRole('group', { name: 'Цвет тега «Лак»', exact: true })
  await button(colors, 'Фиолетовый').click()
  await expect(button(colors, 'Фиолетовый')).toHaveAttribute('aria-pressed', 'true')
  await button(page, 'Переименовать').click()
  const rename = page.getByRole('textbox', { name: 'Название тега', exact: true })
  await rename.fill('Покрытие')
  await rename.press('Enter')
  await expect(button(page, 'Покрытие')).toHaveAttribute('aria-pressed', 'true')
  await expect(button(page, 'Лак')).toHaveCount(0)

  await button(page, 'Удалить').click()
  const confirm = page.getByRole('dialog', { name: 'Удалить тег «Покрытие»?', exact: true })
  await expect(confirm).toHaveAccessibleDescription('Тег исчезнет со всех карточек с этой меткой. Сейчас их 2.')
  await button(confirm, 'Удалить').click()
  await expect(confirm).toBeHidden()
  await expect(button(dialog, 'Теги Шлифовка')).toBeVisible()
  await field.press('Escape')
  await expect(field).toBeHidden()
  await button(dialog, 'Закрыть').click()
  await expect(button(column(page, ideas), first)).toHaveAccessibleDescription('Шлифовка')
  await expect(button(column(page, ideas), second)).toHaveAccessibleDescription('')
})

test('Срок карточки виден на доске и в календаре, из карточки можно вернуться на тот же день', async ({ app, page }) => {
  const name = 'Подготовка афиши'
  const current = 'Отправить макет'
  const late = 'Сверить текст'
  const complete = 'Собрать черновик'
  const day = '2027-01-19'
  await page.clock.setFixedTime(new Date(`${day}T13:00:00+03:00`))
  await seedEntries(page, app, boardEntries(name, [
    { op: 'create', parentId: '$ideas', title: current,
      body: '- [x] Сверстать\n- [ ] Вычитать\n\n```md\n- [ ] Пример\n```' },
    { op: 'create', parentId: '$ideas', title: late, dueDate: '2027-01-18' },
    { op: 'create', parentId: '$done', title: complete, dueDate: day },
  ]))
  await openBoard(page, name)
  const card = button(column(page, ideas), current)
  const dialog = cardDialog(page)
  await card.click()
  await button(dialog, 'Срок').click()
  await button(page, 'Сегодня').click()
  await expect(button(dialog, 'Срок сегодня')).toBeVisible()
  await button(dialog, 'Закрыть').click()
  await expect(card).toHaveAccessibleDescription(/Срок\. сегодня.*Выполнено пунктов 1 из 2/)
  await expect(button(column(page, ideas), late)).toHaveAccessibleDescription('Просрочено. вчера')
  await card.click()
  await button(dialog, 'Добавить пункт').click()
  const description = dialog.locator('.cm-content')
  await expect(description).toBeFocused()
  await page.keyboard.insertText('Подписать')
  await expect(description).toContainText('Подписать')
  await button(dialog, 'Закрыть').click()
  await expect(card).toHaveAccessibleDescription(/Срок\. сегодня.*Выполнено пунктов 1 из 3/)

  await openSection(page, 'Ежедневник')
  const agenda = page.getByTestId('planner-calendar-agenda-day')
  const allDay = agenda.getByRole('region', { name: 'Весь день', exact: true })
  const scheduled = allDay.getByTestId('planner-calendar-board-card')
  await expect(agenda).toHaveAttribute('data-date', day)
  await expect(scheduled).toHaveCount(1)
  await expect(scheduled).toContainText(current)
  await expect(scheduled).toContainText(name)
  await expect(allDay.getByRole('checkbox')).toHaveCount(0)
  await expect(page.getByTestId('planner-calendar-overdue')).toHaveCount(0)
  await scheduled.click()
  await expect(cardTitle(page)).toHaveValue(current)
  await expect(button(dialog, 'Срок сегодня')).toBeVisible()
  await page.goBack()
  await expect(dialog).toBeHidden()
  await expect(agenda).toHaveAttribute('data-date', day)
  await expect(scheduled).toBeVisible()

  await scheduled.click()
  await button(dialog, 'Срок сегодня').click()
  await button(page, 'Убрать срок').click()
  await expect(button(dialog, 'Срок')).toBeVisible()
  await page.goBack()
  await expect(agenda).toHaveAttribute('data-date', day)
  await expect(scheduled).toHaveCount(0)
})

test('Отбор по тегам и названию сохраняет порядок скрытых карточек и назначает теги новой', async ({ app, page, isMobile }) => {
  const name = 'Переплёт'
  const [first, hidden, second, last, moving, added] = [
    'Подготовить лист', 'Замерить стол', 'Вырезать обложку', 'Убрать обрезки', 'Проверить сгиб', 'Склеить блок',
  ] as const
  await seedEntries(page, app, boardEntries(name, [
    { op: 'create', parentId: '$ideas', title: first, addTags: ['Бумага'] },
    { op: 'create', parentId: '$ideas', title: hidden },
    { op: 'create', parentId: '$ideas', title: second, addTags: ['Инструменты'] },
    { op: 'create', parentId: '$ideas', title: last },
    { op: 'create', parentId: '$ideas', title: moving, addTags: ['Бумага'] },
  ]))
  await openBoard(page, name)
  const list = column(page, ideas)
  const titles = () => cards(list).evaluateAll(rows => rows.map(row => row.getAttribute('aria-label')))
  const filter = button(page, 'Отбор карточек')
  await filter.click()
  const search = page.getByRole('searchbox', { name: 'Найти по названию карточки', exact: true })
  await expect(search).toBeFocused()
  const tags = page.getByRole('group', { name: 'Отбор по тегам', exact: true })
  await button(tags, 'Бумага').click()
  await expect.poll(titles).toEqual([first, moving])
  await button(tags, 'Инструменты').click()
  await expect.poll(titles).toEqual([first, second, moving])
  await expect(list.getByRole('heading', { name: ideas, exact: true })).toHaveAccessibleDescription('3 карточки')
  await search.fill('ЛИСТ')
  await expect.poll(titles).toEqual([first])
  await search.fill('')
  await expect.poll(titles).toEqual([first, second, moving])

  await list.getByTestId('board-add-card').click()
  const input = list.getByRole('textbox', { name: 'Новая карточка', exact: true })
  await input.fill(added)
  await input.press('Enter')
  const addedCard = button(list, added)
  await expect(addedCard.getByText('Бумага', { exact: true })).toBeVisible()
  await expect(addedCard.getByText('Инструменты', { exact: true })).toBeVisible()
  await expect(input).toHaveValue('')
  await input.press('Escape')

  const gesture = await cardGesture(page, isMobile)
  try {
    await gesture.start(button(list, moving))
    await gesture.move(await point(button(list, second), 0.2))
    await saveMove(page, gesture.end)
    await expect.poll(titles).toEqual([first, moving, second, added])
  }
  finally { await gesture.dispose() }

  await search.press('Escape')
  await expect(search).toBeHidden()
  await expect(filter).toBeFocused()
  await expect.poll(titles).toEqual([first, hidden, moving, second, last, added])
})

test('Перенос из второго окна сохраняет несохранённое описание карточки и полученный тег', async ({ app, page }) => {
  const name = 'Мастерская печати'
  const cardName = 'Подготовить пробный лист'
  const saved = 'Выбрана бумага.'
  const draft = 'Выбрана бумага и проверены поля.'
  const ready = (page: Page) => page.waitForResponse(response => new URL(response.url()).pathname === '/api/events' && response.ok())
  const [, { refs }] = await Promise.all([ready(page), seedEntries(page, app, boardEntries(name, [
    { op: 'create', ref: 'card', title: cardName, parentId: '$ideas', body: saved },
  ]))])
  const other = await app.otherPage()
  // Панель показывает список досок до загрузки встроенных разделов Главной.
  const catalog = Promise.withResolvers<undefined>()
  await other.route(app.origin + '/api/home', async route => {
    await catalog.promise
    await route.continue()
  }, { times: 1 })
  try {
    await Promise.all([ready(other), openApp(other, app)])
    await button(await openPanel(other), name).click()
  }
  finally { catalog.resolve(undefined) }
  await expect(board(other)).toHaveAccessibleName(name)
  await openBoard(page, name)
  await Promise.all([page, other].map(async (window) => {
    await button(column(window, ideas), cardName).click()
    await expect(description(window)).toHaveText(saved)
  }))

  const writing = Promise.withResolvers<Request>()
  const release = Promise.withResolvers<undefined>()
  let delayed = false
  app.allowApiFailure(entriesPath, 409)
  await page.route(app.origin + entriesPath, async (route) => {
    const request = route.request()
    if (!delayed && commandsOf(request).some(command => command.op === 'update' && command.id === refs.card && command.body === draft)) {
      delayed = true
      writing.resolve(request)
      // Перенос должен прийти в редактор до записи новой версии текста.
      await release.promise
    }
    await route.continue()
  })

  const current = () => readEntry(page.request, app.origin, refs.card!)
  let staleResponse: Promise<number> | undefined
  try {
    await description(page).press('ControlOrMeta+a')
    await page.keyboard.insertText(draft)
    const request = await writing.promise
    expect(commandsOf(request)).toMatchObject([{ op: 'update', body: draft, expectedVersion: 1 }])
    staleResponse = page.waitForResponse(response => response.request() === request).then(response => response.status())
    await saveMove(other, () => cardColumn(other).selectOption({ label: progress }))
    await expect(cardColumn(page)).toHaveValue(refs.progress!)
    await writeEntries(other.request, app.origin, [{ op: 'update', id: refs.card!, addTags: ['Проба'] }])
    await expect(button(cardDialog(page), 'Теги Проба')).toBeVisible()
    await expect(description(page)).toHaveText(draft)
    expect((await current()).entry).toMatchObject({ parentId: refs.progress, body: saved })
  }
  finally { release.resolve(undefined) }
  expect(await staleResponse).toBe(409)
  await expect(description(other)).toHaveText(draft)
  await expect(cardColumn(other)).toHaveValue(refs.progress!)
  await expect(button(cardDialog(other), 'Теги Проба')).toBeVisible()
  expect((await current()).entry).toMatchObject({ parentId: refs.progress, body: draft })
})

const menuItem = (page: Page, name: string) => page.getByRole('menuitem', { name, exact: true })
async function cardAction(page: Page, action: string) {
  await button(cardDialog(page), 'Действия с карточкой').click()
  await menuItem(page, action).click()
}

async function boardAction(page: Page, action: string) {
  await button(page, 'Меню доски').click()
  await menuItem(page, action).click()
}

test('В архиве можно открыть и вернуть карточку, удаление колонки учитывает архив', async ({ app, page }) => {
  const name = 'Отбор листов'
  await seedEntries(page, app, boardEntries(name, [
    { op: 'create', parentId: '$ideas', title: 'Пробный лист', body: 'Второй тираж.' },
    { op: 'create', parentId: '$ideas', title: 'Вкладыш', ref: 'inside' },
    { op: 'shelve', id: '$inside', shelved: true },
  ]))
  await openBoard(page, name)
  const first = column(page, ideas)
  const card = button(first, 'Пробный лист')
  await card.click()
  await cardAction(page, 'В архив')
  await expect(cardDialog(page)).toBeHidden()
  await expect(cards(first)).toHaveCount(0)
  await button(page, 'Вернуть').click()
  await expect(card).toBeVisible()
  await card.click()
  await cardAction(page, 'В архив')
  await expect(cardDialog(page)).toBeHidden()
  await expect(cards(first)).toHaveCount(0)
  await page.reload()
  await expect(board(page)).toHaveAccessibleName(name)
  await first.getByTestId('board-column-menu').click()
  await menuItem(page, 'Удалить').click()
  const confirmation = page.getByRole('dialog', { name: 'Удалить колонку «Идеи»?' })
  await expect(confirmation).toContainText('В колонке 2 карточки.')
  await button(confirmation, 'Отмена').click()

  const archive = page.getByRole('dialog', { name: 'Архив', exact: true })
  await boardAction(page, 'Архив')
  const rows = archive.getByTestId('board-archive-card')
  await expect(rows).toHaveCount(2)
  await button(rows.last(), 'Вернуть').click()
  await expect(rows).toHaveCount(1)
  await button(archive, 'Пробный лист').click()
  await expect(description(page)).toHaveText('Второй тираж.')
  await cardAction(page, 'Вернуть')
  await expect(cardColumn(page)).toBeEnabled()
  await button(cardDialog(page), 'Закрыть').click()
  await expect(cards(first)).toHaveText(['Вкладыш', 'Пробный лист'])
  await boardAction(page, 'Память')
  await expect(page.getByRole('heading', { name: 'Память', level: 1, exact: true })).toBeVisible()
  await page.goBack()
  await expect(button(page, 'Меню доски')).toBeFocused()
})

test('У копии карточки открывается картинка после удаления оригинала, доска копируется без архива', async ({ app, page, isMobile }) => {
  const name = 'Эскизы'
  await seedEntries(page, app, boardEntries(name, [
    { op: 'create', parentId: '$ideas', title: 'Витрина', addTags: ['Форма'] },
    { op: 'create', parentId: '$ideas', title: 'Эталон' },
    { op: 'create', parentId: '$ideas', title: 'Проба', ref: 'old' },
    { op: 'shelve', id: '$old', shelved: true },
  ]))
  await openBoard(page, name)
  const first = column(page, ideas)
  await button(first, 'Витрина').click()
  const chooser = page.waitForEvent('filechooser')
  await button(cardDialog(page), 'Добавить картинку или файл').click()
  await (await chooser).setFiles({ name: 'эскиз.png', mimeType: 'image/png', buffer: png() })
  const image = button(description(page), 'Открыть эскиз.png')
  await expect(image).toBeVisible()
  await cardAction(page, 'Копия')
  await expect(cardTitle(page)).toHaveValue('Витрина, копия')
  await expect(button(cardDialog(page), 'Теги Форма')).toBeVisible()
  await button(cardDialog(page), 'Закрыть').click()
  await expect(cards(first)).toHaveCount(3)
  await expect(cards(first).nth(1)).toHaveAccessibleName('Витрина, копия')
  await expect(first.getByTestId('board-card-cover')).toHaveCount(2)
  const panel = await openPanel(page)
  if (!isMobile) await button(panel, name).hover()
  await button(panel, `Меню доски ${name}`).click()
  await menuItem(page, 'Удалить').click()
  const confirmation = page.getByRole('dialog', { name: `Удалить доску «${name}»?` })
  await expect(confirmation).toHaveAccessibleDescription('На доске 4 карточки.')
  await button(confirmation, 'Отмена').click()
  if (isMobile) await openSection(page, name)
  await button(first, 'Витрина').click()
  await cardAction(page, 'Удалить')
  await button(page.getByRole('dialog', { name: 'Удалить карточку «Витрина»?' }), 'Удалить').click()
  await expect(cardDialog(page)).toBeHidden()
  await expect(cards(first)).toHaveCount(2)
  await page.reload()
  await expect(button(first, 'Витрина, копия').getByTestId('board-card-cover')).toHaveJSProperty('naturalWidth', 3)
  await button(first, 'Витрина, копия').click()
  await image.click()
  const viewer = page.getByRole('dialog', { name: /эскиз\.png/ })
  await expect(viewer.locator('img')).toHaveJSProperty('naturalWidth', 3)
  await button(viewer, 'Закрыть').click()
  await expect(viewer).toBeHidden()
  await image.click()
  await expect(viewer).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(viewer).toBeHidden()
  await expect(cardTitle(page)).toHaveValue('Витрина, копия')
  await button(cardDialog(page), 'Закрыть').click()
  await boardAction(page, 'Копия доски')
  await expect(board(page)).toHaveAccessibleName('Эскизы, копия')
  await expect(cards(first)).toHaveCount(2)
  await boardAction(page, 'Архив')
  await expect(page.getByTestId('board-archive')).toHaveText('Архив пуст')
})

test('Перенос через меню оставляет на исходной доске, «Вернуть» отменяет его во втором окне', async ({ app, page }) => {
  const name = 'Печать'
  await seedEntries(page, app, boardEntries(name, [
    { op: 'create', parentId: '$ideas', title: 'Оттиск' },
    { op: 'create', area: 'boards', title: 'Гравюры', folder: true, ref: 'prints' },
    { op: 'create', parentId: '$prints', title: 'Листы', folder: true },
    { op: 'create', parentId: '$prints', title: ideas, folder: true },
    { op: 'create', area: 'boards', title: 'Пустая', folder: true },
  ]))
  await openBoard(page, name)
  const other = await app.otherPage()
  await openApp(other, app)
  await openBoard(other, 'Гравюры')
  const current = button(column(page, ideas), 'Оттиск')
  const moved = button(column(other, ideas), 'Оттиск')
  await current.click()
  await description(page).click()
  await page.keyboard.insertText('Проверить поля')
  await cardAction(page, 'На другую доску')
  await expect(menuItem(page, 'Пустая')).toBeDisabled()
  await menuItem(page, 'Гравюры').click()
  await expect(cardDialog(page)).toBeHidden()
  await expect(board(page)).toHaveAccessibleName(name)
  await expect(current).toHaveCount(0)
  await expect(moved).toBeVisible()
  await button(page, 'Вернуть').click()
  await expect(moved).toHaveCount(0)
  await current.click()
  await expect(description(page)).toHaveText('Проверить поля')
})

test('Цвет и разовая сортировка колонки сохраняются, «Всё в архив» можно вернуть', async ({ app, page }) => {
  const name = 'Съёмка'
  await seedEntries(page, app, boardEntries(name, [
    { op: 'create', parentId: '$ideas', title: 'Альбом' },
    { op: 'create', parentId: '$ideas', title: 'Штатив', dueDate: '2032-04-04' },
    { op: 'create', parentId: '$ideas', title: 'Плёнка', dueDate: '2032-04-01' },
    { op: 'create', parentId: '$progress', title: 'Кадр' },
  ]))
  await openBoard(page, name)
  const list = column(page, ideas)
  const menu = list.getByTestId('board-column-menu')
  const blue = page.getByRole('menuitemcheckbox', { name: 'Синий', exact: true })
  const titles = () => cards(list).evaluateAll(rows => rows.map(row => row.getAttribute('aria-label')))
  await menu.click()
  await blue.click()
  await expect(blue).toBeHidden()
  await menu.click()
  await menuItem(page, 'Сначала ближайший срок').click()
  await expect.poll(titles).toEqual(['Плёнка', 'Штатив', 'Альбом'])
  await page.reload()
  await menu.click()
  await expect(blue).toBeChecked()
  await menuItem(page, 'По названию').click()
  await expect.poll(titles).toEqual(['Альбом', 'Плёнка', 'Штатив'])
  await saveMove(page, () => button(list, 'Альбом').press('Alt+ArrowDown'))
  await expect.poll(titles).toEqual(['Плёнка', 'Альбом', 'Штатив'])

  await menu.click()
  await menuItem(page, 'Всё в архив').click()
  await expect(cards(list)).toHaveCount(0)
  await expect(cards(column(page, progress))).toHaveText(['Кадр'])
  await button(page, 'Вернуть').click()
  await expect.poll(titles).toEqual(['Плёнка', 'Альбом', 'Штатив'])
  await boardAction(page, 'Архив')
  await expect(page.getByTestId('board-archive')).toHaveText('Архив пуст')
})

test('Сворачивание остаётся на устройстве, карточка при отборе переносится на свёрнутую колонку', async ({ app, page, isMobile }) => {
  const name = 'Схемы'
  const { refs } = await seedEntries(page, app, boardEntries(name, [
    { op: 'create', parentId: '$ideas', title: 'Расчёт', addTags: ['Бумага'], ref: 'move' },
    { op: 'create', parentId: '$ideas', title: 'Материалы' },
    { op: 'create', parentId: '$progress', title: 'Поля' },
  ]))
  await openBoard(page, name)
  const first = column(page, ideas)
  const next = column(page, progress)
  await next.getByTestId('board-column-menu').click()
  await menuItem(page, 'Свернуть').click()
  const expand = next.getByTestId('board-expand-column')
  await expect(expand).toBeVisible()
  await page.reload()
  await expect(expand).toBeVisible()
  const other = await app.otherPage()
  await openApp(other, app)
  await openBoard(other, name)
  await expect(button(column(other, progress), 'Поля')).toBeVisible()
  const filter = button(page, 'Отбор карточек')
  await filter.click()
  await button(page.getByRole('group', { name: 'Отбор по тегам' }), 'Бумага').click()
  await expect(cards(first)).toHaveCount(1)
  const gesture = await cardGesture(page, isMobile)
  try {
    await gesture.start(button(first, 'Расчёт'))
    const strip = page.getByTestId('board-columns')
    if (isMobile) {
      const frame = await bounds(strip)
      const scrollFrom = await strip.evaluate(element => element.scrollLeft)
      await gesture.move({ x: frame.x + frame.width - 4, y: (await point(expand)).y })
      await expect.poll(() => strip.evaluate(element => element.scrollLeft), { intervals: [20] }).toBeGreaterThan(scrollFrom + 75)
      const target = await point(expand)
      await gesture.move({ x: Math.min(target.x, frame.x + frame.width - 55), y: target.y })
    }
    else await gesture.move(await point(expand))
    await saveMove(page, gesture.end)
  }
  finally { await gesture.dispose() }
  await expect.poll(async () => (await readEntry(page.request, app.origin, refs.move!)).entry.parentId).toBe(refs.progress)
  await expect(expand).toBeVisible()
  await filter.click()
  await expand.click()
  await expect(cards(next)).toHaveCount(2)
  await expect(cards(next).last()).toHaveAccessibleName('Расчёт')
  await expect(button(column(other, progress), 'Расчёт')).toBeVisible()
})
