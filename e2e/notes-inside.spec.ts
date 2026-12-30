import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import { changeEntries, describeCatalog } from '../server/engine'
import { db } from '../server/db'
import { chats, messages } from '../server/db/schema'
import { button, editNote, editor, entriesPath, entryAction, noteText, openNote, readEntry, seedEntries, status, title, writeEntries } from './entries'
import { expect, openApp, test } from './server'

async function screens(page: Page, name: string) {
  await page.evaluate(() => document.fonts.ready)
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme })
    await expect.poll(() => page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(colorScheme === 'dark')
    await page.screenshot({ path: test.info().outputPath(name + '-' + colorScheme + '.png'), animations: 'disabled' })
  }
}

const script = 'const labels = ["север", "восток"]\nfor (const label of labels) {\n  console.log(label)\n}'
const start = [
  '# Сборка **атласа**',
  'Отмечаем на карте, где сделаны снимки. У каждого листа есть номер и короткая подпись.',
  '## [Условные знаки](https://example.invalid)',
  'Для первого выпуска достаточно двух направлений.',
  '~~~js\n' + script + '\n~~~',
  '### Карта [[Лист|неба]]',
].join('\n\n')
const tail = '\n\n### Отбор изображений\n\nПроверить поля у края.\n\n## Последний лист\n\nПодписи готовы.'
const longText = 'Лист хранится в папке с подготовленными рисунками.\n'.repeat(1750)

test('Оглавление ведёт к дальнему заголовку без клавиатуры и обновляется вместе с заметкой', async ({ app, page }) => {
  const body = start + '\n\n~~~text\n# Только пример\n~~~\n\n' + longText + tail
  const { entries } = await seedEntries(page, app, [{ op: 'create', area: 'notes', title: 'Полевой атлас', body }])
  const { id, version } = entries[0]!
  await openNote(page, id)
  const outline = button(page, 'Оглавление')
  const list = page.getByRole('navigation', { name: 'Заголовки заметки' })
  await outline.click()
  await expect(list.getByRole('button')).toHaveText([
    'Сборка атласа', 'Условные знаки', 'Карта неба', 'Отбор изображений', 'Последний лист',
  ])
  await expect(button(list, 'Сборка атласа')).toHaveAttribute('aria-current', 'location')
  await screens(page, 'outline')
  await button(list, 'Сборка атласа').press('End')
  await expect(button(list, 'Последний лист')).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(list).toBeHidden()
  const last = noteText(page).getByText('Последний лист', { exact: true })
  await expect(last).toBeInViewport()
  await expect.poll(() => last.evaluate(node =>
    Math.abs(node.getBoundingClientRect().top - node.closest('[data-entry-scroll]')!.getBoundingClientRect().top - 12),
  )).toBeLessThan(12)
  await expect(noteText(page)).not.toBeFocused()
  await outline.click()
  await expect(button(list, 'Последний лист')).toHaveAttribute('aria-current', 'location')
  await button(list, 'Карта неба').click()
  await expect(noteText(page).getByText('неба', { exact: true })).toBeInViewport()
  await writeEntries(page.request, app.origin, [{ op: 'update', id, expectedVersion: version, body: '# Первая часть\n\n## Вторая часть' }])
  await expect(outline).toHaveCount(0)
  await editNote(page)
  await noteText(page).press('ControlOrMeta+End')
  await page.keyboard.press('Enter')
  await page.keyboard.insertText('## Третья часть')
  await outline.click()
  await expect(button(list, 'Третья часть')).toBeVisible()
})

test('Поиск охватывает название, скрытую разметку и конец заметки, не меняя текст', async ({ page, app }) => {
  const body = [
    'Полёт', '| Этап |\n| --- |\n| ПОЛЕТ |', '[[Полёт|Лист]]', '![[Полет.pdf]]',
    '[Маршрут](полет)', '**Пример**', longText, 'Дальний полёт',
  ].join('\n\n')
  const { entries } = await seedEntries(page, app, [{ op: 'create', area: 'notes', title: 'Полет птиц', body }])
  const { id, version } = entries[0]!
  const commandF = () => page.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', {
    code: 'KeyF', key: 'а', metaKey: true, cancelable: true, bubbles: true,
  })))
  expect(await commandF()).toBe(true)
  await openNote(page, id)
  const writes: string[] = []
  page.on('request', request => {
    if (request.url() === app.origin + entriesPath && request.method() === 'POST') writes.push(request.url())
  })
  const field = page.getByRole('textbox', { name: 'Найти в заметке' })
  const count = page.getByRole('search').getByRole('status')
  const current = page.locator('mark.note-match-current')
  await expect(noteText(page)).not.toBeEditable()
  await title(page).focus()
  await title(page).evaluate((node: HTMLTextAreaElement) => node.setSelectionRange(6, 10))
  expect(await commandF()).toBe(false)
  await expect(field).toHaveValue('птиц')
  await expect(current).toHaveText('птиц')
  await field.press('Escape')
  await expect(title(page)).toBeFocused()
  await noteText(page).press('ControlOrMeta+Home')
  await page.keyboard.press('Shift+End')
  await page.keyboard.press('ControlOrMeta+f')
  await expect(field).toBeFocused()
  await expect(field).toHaveValue('Полёт')
  await expect(count).toHaveText('2 из 7')
  await field.press('Shift+Enter')
  await expect(count).toHaveText('1 из 7')
  await expect(current).toHaveText('Полет')
  await field.press('Shift+Enter')
  await expect(count).toHaveText('7 из 7')
  await expect(current).toBeInViewport()
  await expect(current.locator('..')).toContainText('Дальний')
  await editNote(page)
  await expect(count).toHaveText('7 из 7')
  await expect(current).toBeInViewport()
  await button(editor(page), 'Просмотр').click()
  await expect(field).toHaveValue('Полёт')
  await expect(current).toBeInViewport()
  await field.press('Escape')
  await expect(noteText(page)).toBeFocused()
  await expect(field).toBeHidden()
  await entryAction(page, 'Найти в заметке')
  await expect(field).toBeFocused()
  await field.fill('ПОЛЕТ')
  for (const text of ['Полёт', 'ПОЛЕТ', 'Полёт', 'Полет', 'полет']) {
    await button(page, 'Следующее совпадение').click()
    await expect(current).toHaveText(text)
    await expect(current).toBeInViewport()
  }
  await button(page, 'Предыдущее совпадение').click()
  await expect(count).toHaveText('5 из 7')
  await field.fill('**')
  await expect(count).toHaveText('1 из 2')
  await field.press('Enter')
  await expect(count).toHaveText('2 из 2')
  await expect(current).toHaveText('**')
  await field.fill('Нет такого фрагмента')
  await expect(count).toHaveText('0 из 0')
  await expect(button(page, 'Следующее совпадение')).toBeDisabled()
  await field.press('Escape')
  await expect(button(editor(page), 'Действия с записью')).toBeFocused()
  expect((await readEntry(page.request, app.origin, id)).entry).toMatchObject({ version, body })
  expect(writes).toEqual([])
})

test('Код копируется без ограды и кнопки, отказ буфера виден, подсветка не мешает поиску', async ({ page, app, isMobile }) => {
  const body = start + '\n\n~~~unknown\n# Строка как есть\n~~~' + tail
  const { entries } = await seedEntries(page, app, [{ op: 'create', area: 'notes', title: 'Полевой атлас', body }])
  await openNote(page, entries[0]!.id)
  const text = noteText(page)
  await expect(text.locator('.md-code-keyword').first()).toHaveText('const')
  await expect(text.locator('.md-code-string').first()).toHaveText('"север"')
  await entryAction(page, 'Найти в заметке')
  const find = page.getByRole('textbox', { name: 'Найти в заметке' })
  await find.fill('label')
  await expect(page.getByRole('search').getByRole('status')).toHaveText('1 из 4')
  await expect(text.locator('mark.note-match-current')).toBeInViewport()
  await screens(page, 'search-code')
  await button(page, 'Закрыть поиск').click()
  await page.context().grantPermissions(['clipboard-write', 'clipboard-read'], { origin: app.origin })
  const copies = button(page, 'Скопировать')
  await expect(copies).toHaveCount(2)
  if (isMobile) await copies.first().tap()
  else await copies.first().press('Enter')
  await expect(button(page, 'Скопировано')).toBeVisible()
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(script)
  await page.evaluate(() => {
    navigator.clipboard.writeText = () => Promise.reject(new DOMException('Запрещено', 'NotAllowedError'))
  })
  await copies.last().click()
  await expect(button(page, 'Не удалось скопировать')).toBeVisible()
  await text.press('ControlOrMeta+a')
  expect(await page.evaluate(() => window.getSelection()!.toString())).not.toMatch(/копир/i)
  await page.keyboard.press('ControlOrMeta+f')
  await expect(find).toHaveValue(body)
  await expect(page.getByRole('search').getByRole('status')).toHaveText('1 из 1')
  await find.press('Escape')
  await page.keyboard.press('ArrowLeft')
  expect((await readEntry(page.request, app.origin, entries[0]!.id)).entry.body).toBe(body)
})

test('Кнопка копирования не раздвигает строки и не перекрывает длинный код', async ({ page, app }) => {
  const firstLine = 'print("' + 'abcdefghij'.repeat(12) + '")'
  const body = [
    '  ~~~\n  start()\n  draw()\n  stop()\n  ~~~',
    '    once()',
    '~~~\n' + firstLine + '\n~~~',
  ].join('\n\n')
  const { entries } = await seedEntries(page, app, [{ op: 'create', area: 'notes', title: 'Порядок вызовов', body }])
  await openNote(page, entries[0]!.id)
  const text = noteText(page)
  const copies = button(page, 'Скопировать')
  await expect(copies).toHaveCount(3)
  await page.evaluate(() => document.fonts.ready)

  // Сравниваем шаг между строками, не фиксируя размер шрифта и высоту в пикселях.
  const lines = text.getByText(/^\s*(start|draw|stop)\(\)$/)
  await expect(lines).toHaveCount(3)
  async function checkSpacing() {
    const [a, b, c] = await lines.evaluateAll(rows => rows.map(row => row.getBoundingClientRect().top))
    expect(b! - a!).toBeCloseTo(c! - b!, 1)
  }
  await checkSpacing()
  await lines.first().click()
  await expect(text).toBeFocused()
  await checkSpacing()
  await screens(page, 'code-lines')

  const copy = (await copies.last().boundingBox())!
  const right = await text.getByText(firstLine, { exact: true }).evaluate((row, bottom) => {
    const range = document.createRange()
    range.selectNodeContents(row)
    return [...range.getClientRects()].filter(rect => rect.top < bottom).map(rect => rect.right)
  }, copy.y + copy.height)
  expect(right.length).toBeGreaterThan(0)
  expect(Math.max(...right)).toBeLessThanOrEqual(copy.x)
  await page.context().grantPermissions(['clipboard-write', 'clipboard-read'], { origin: app.origin })
  await copies.nth(1).click()
  await expect(button(page, 'Скопировано')).toBeVisible()
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('once()')
})

test('История показывает отличия, возврат создаёт новый шаг и сохраняет внешнюю правку', async ({ app, page, isMobile }) => {
  const context = (minutes: number) => ({
    pool: app.pool, source: 'Тест истории', clientId: randomUUID(), now: new Date(Date.now() - minutes * 60_000),
  })
  const original = '## Материалы\n\nПечатаем пробный лист на тонкой бумаге.\n\n## Сборка\n\nСверить контур и поля.'
  const replace = { from: 'тонкой', to: 'плотной' }
  const append = '\n\nКаждый лист подписать карандашом.'
  const body = original.replace(replace.from, replace.to) + append
  const { entries } = await changeEntries([{ op: 'create', area: 'notes', title: 'Пробный альбом', body: original }], context(2000))
  const id = entries[0]!.id
  const sectionId = (await describeCatalog({ pool: app.pool })).notes!.id
  const [chat] = await db(app.pool).insert(chats).values({ sectionId, title: 'Альбом' }).returning()
  const scope = { chatId: chat!.id, sectionId }
  const [message] = await db(app.pool).insert(messages).values({
    chatId: scope.chatId, role: 'user', text: 'Уточни материал', status: 'done', clientId: randomUUID(),
  }).returning()
  await changeEntries([{ op: 'update', id, replace }, { op: 'update', id, append }], { ...context(50), scope, messageId: message!.id })
  await changeEntries([{ op: 'update', id, title: 'Чистовой альбом', body: 'Листы готовы.' }], context(15))
  await openApp(page, app)
  await openNote(page, id, 'Чистовой альбом')
  await editNote(page)
  await title(page).fill('Альбом оттисков')
  await entryAction(page, 'Прошлые версии')
  const list = page.getByRole('region', { name: 'Список версий' })
  const detail = page.getByRole('region', { name: 'Текст версии' })
  const restore = button(page, 'Вернуть эту версию')
  const chatVersion = list.getByRole('button', { name: /чат/ })
  await expect(list.getByRole('button')).toHaveCount(4)
  if (isMobile) {
    await screens(page, 'versions-list')
    await list.getByRole('button', { name: /сейчас/ }).click()
  }
  await expect(detail).toContainText('Альбом оттисков')
  await expect(restore).toHaveCount(0)
  if (isMobile) await button(page, 'Назад к версиям').click()
  await chatVersion.click()
  await expect(detail.locator('del')).toContainText('тонкой')
  await expect(detail.locator('ins')).toContainText(['плотной', 'Каждый лист'])
  await expect(restore).toBeEnabled()
  await screens(page, 'versions')
  if (isMobile) {
    await page.goBack()
    await expect(chatVersion).toBeFocused()
    await page.goBack()
    await expect(title(page)).toHaveValue('Альбом оттисков')
    await entryAction(page, 'Прошлые версии')
    await chatVersion.click()
    await expect(restore).toBeEnabled()
  }
  await writeEntries(page.request, app.origin, [{ op: 'update', id, expectedVersion: 5, body: 'Ещё один лист.' }])
  await expect(restore).toBeDisabled()
  await expect(page.getByRole('alert')).toContainText('Заметку изменили')
  await button(page, 'Продолжить').click()
  await restore.click()
  await expect(title(page)).toHaveValue('Пробный альбом')
  await expect(noteText(page)).toContainText('подписать карандашом')
  expect((await readEntry(page.request, app.origin, id)).entry).toMatchObject({ version: 7, title: 'Пробный альбом', body })
  await entryAction(page, 'Прошлые версии')
  await expect(list.getByRole('button')).toHaveCount(6)
  await list.getByRole('button').nth(1).click()
  await expect(detail.locator('ins').first()).toContainText('Ещё')
  const selected = await detail.locator('article').evaluate(element => {
    const copy = element.cloneNode(true) as HTMLElement
    copy.querySelectorAll('del, .sr-only').forEach(item => item.remove())
    return copy.textContent
  })
  expect(selected).toContain('Ещё один лист.')
})

test('История ждёт сохранения черновика и повторяет возврат при потере ответа @desktop', async ({ app, page }) => {
  const { entries } = await seedEntries(page, app, [{ op: 'create', area: 'notes', title: 'Раскладка', body: 'Три листа' }])
  const id = entries[0]!.id
  await openNote(page, id)
  await editNote(page)
  const endpoint = app.origin + entriesPath
  await page.route(endpoint, route => route.abort('internetdisconnected'))
  await title(page).fill('Новая раскладка')
  await entryAction(page, 'Прошлые версии')
  await expect(page.getByText('Сначала сохраните правку заметки или разрешите конфликт.', { exact: true })).toBeVisible()
  await expect(status(page)).toContainText('Черновик остался')
  await expect(title(page)).toHaveValue('Новая раскладка')
  await page.unroute(endpoint)
  await button(editor(page), 'Повторить').click()
  await expect(status(page)).toHaveText('Сохранено')
  await entryAction(page, 'Прошлые версии')
  const rows = page.getByRole('region', { name: 'Список версий' }).getByRole('button')
  await expect(rows).toHaveCount(2)
  await rows.last().click()
  const attempts: string[] = []
  await page.route(endpoint, async (route) => {
    attempts.push(route.request().postDataJSON().clientId)
    if (attempts.length > 1) return route.continue()
    const saved = await route.fetch()
    await expect(saved).toBeOK()
    await route.abort('internetdisconnected')
  })
  await button(page, 'Вернуть эту версию').click()
  await expect(page.getByRole('alert')).toContainText('Не удалось получить подтверждение возврата')
  await button(page.getByRole('alert'), 'Повторить').click()
  await expect(title(page)).toHaveValue('Раскладка')
  expect(attempts).toEqual([expect.any(String), attempts[0]])
  expect((await readEntry(page.request, app.origin, id)).entry).toMatchObject({ title: 'Раскладка', version: 3 })
})
