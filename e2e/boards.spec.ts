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

test('Перенос из второго окна сохраняет несохранённое описание карточки', async ({ app, page }) => {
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
    await expect(description(page)).toHaveText(draft)
    expect((await current()).entry).toMatchObject({ parentId: refs.progress, body: saved })
  }
  finally { release.resolve(undefined) }
  expect(await staleResponse).toBe(409)
  await expect(description(other)).toHaveText(draft)
  await expect(cardColumn(other)).toHaveValue(refs.progress!)
  expect((await current()).entry).toMatchObject({ parentId: refs.progress, body: draft })
})
