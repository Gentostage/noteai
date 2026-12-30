import type { Locator } from '@playwright/test'
import { editNote, entriesPath, noteText as text, openNote, readEntry as read, seedEntries, status, title as heading, writeEntries as write } from './entries'
import { expect, test } from './server'

async function selection(line: Locator) {
  return line.evaluate((el) => {
    const selection = document.getSelection()!
    return {
      anchor: el.contains(selection.anchorNode) ? selection.anchorOffset : -1,
      head: el.contains(selection.focusNode) ? selection.focusOffset : -1,
      text: selection.toString(),
    }
  })
}

test('Выделение в заголовке сохраняется при удалённой правке', async ({ app, page }) => {
  const title = 'Каталог выставки'
  const { entries } = await seedEntries(page, app, [{ op: 'create', area: 'notes', title, body: 'Пробный набор' }])
  const { id, version } = entries[0]!
  await openNote(page, id)
  const titleField = heading(page)
  await titleField.focus()
  await titleField.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(8, 16, 'backward'))
  const prefix = 'Новый '
  await write(page.request, app.origin, [{ op: 'update', id, expectedVersion: version, title: prefix + title + ' готов' }])
  await expect(titleField).toHaveValue(prefix + title + ' готов')
  await expect(titleField).toBeFocused()
  await expect.poll(() => titleField.evaluate((el: HTMLTextAreaElement) => ({
    text: el.value.slice(el.selectionStart, el.selectionEnd), direction: el.selectionDirection,
  }))).toEqual({ text: 'выставки', direction: 'backward' })
})

test('Чужие правки сохраняют каретку, выделение, прокрутку и локальную отмену', async ({ app, page }) => {
  const title = 'Раскладка образцов'
  const label = 'Подпись к оттиску'
  const local = ' добавлена'
  const fillerLines = 22
  const rows = 'Маркировка сверена.\n'.repeat(fillerLines)
  const tail = '\n' + rows
  const initial = rows + label + tail
  const { entries } = await seedEntries(page, app, [{ op: 'create', area: 'notes', title, body: initial }])
  const { id, version } = entries[0]!
  const writes: string[] = []
  page.on('request', (request) => {
    if (request.url() === app.origin + entriesPath && request.method() === 'POST') writes.push(request.url())
  })
  const saved = () => read(page.request, app.origin, id)
  const update = (expectedVersion: number, body: string, title: string) =>
    write(page.request, app.origin, [{ op: 'update', id, expectedVersion, body, title }])
  const expected = async (version: number, body: string) => {
    await expect.poll(async () => (await saved()).entry).toMatchObject({ version, body })
    await expect(status(page)).toHaveText('Сохранено')
  }
  await openNote(page, id)
  await editNote(page)
  const body = text(page)
  const line = body.getByText(label, { exact: false })
  await body.press('ControlOrMeta+End')
  for (let i = 0; i <= fillerLines; i++) await page.keyboard.press('ArrowUp')
  await expect(line).toBeInViewport()
  await page.keyboard.press('End')
  await page.keyboard.insertText(local)
  await expected(version + 1, rows + label + local + tail)
  const lineText = label + local
  const screenPosition = () => line.evaluate(element => element.getBoundingClientRect().top)
  const positionBefore = await screenPosition()
  const expectPosition = () => expect.poll(async () => Math.abs(await screenPosition() - positionBefore)).toBeLessThan(3)
  await expect.poll(() => selection(line)).toEqual({ anchor: lineText.length, head: lineText.length, text: '' })
  const titleField = heading(page)
  const prefix = 'Вступление\nПроверка\n'
  const suffix = 'Итог записи.\n'
  const annotation = 'Эскиз: '
  const annotated = annotation + lineText
  await update(version + 1, prefix + rows + annotated + tail + suffix, 'Раскладка образцов уточнена')
  await expect(titleField).toHaveValue('Раскладка образцов уточнена')
  await expect(line).toHaveText(annotated)
  await expectPosition()
  await expect(body).toBeFocused()
  await expect.poll(() => selection(line)).toEqual({ anchor: annotated.length, head: annotated.length, text: '' })

  await page.keyboard.press('Shift+Home')
  await expect.poll(() => selection(line)).toEqual({ anchor: annotated.length, head: 0, text: annotated })
  const secondPrefix = 'Черновой план со списком исправлений. '.repeat(5) + '\n' + prefix
  const secondTail = tail + suffix + 'Проверено.\n'
  const comment = 'Цвет. '
  await update(version + 2, secondPrefix + rows + comment + annotated + secondTail, 'Раскладка образцов проверена')
  await expect(titleField).toHaveValue('Раскладка образцов проверена')
  await expect(line).toHaveText(comment + annotated)
  await expectPosition()
  await expect(body).toBeFocused()
  await expect.poll(() => selection(line)).toEqual({ anchor: comment.length + annotated.length, head: comment.length, text: annotated })
  expect(writes).toHaveLength(1)

  await page.keyboard.press('ControlOrMeta+z')
  const withoutLocal = secondPrefix + rows + comment + annotation + label
  await expected(version + 4, withoutLocal + secondTail)
  const thirdTail = secondTail + 'В архив.\n'
  await update(version + 4, withoutLocal + thirdTail, 'Раскладка образцов в архиве')
  await expect(titleField).toHaveValue('Раскладка образцов в архиве')
  await page.keyboard.press('ControlOrMeta+Shift+KeyZ')
  await expected(version + 6, withoutLocal + local + thirdTail)
  expect(writes).toHaveLength(3)
})

test('Локальные отмена и повтор учитывают сдвиг ссылок после чужой правки', async ({ app, page }) => {
  const name = 'Образец переплёта'
  const previous = `См. [[${name}|местную ссылку]].`
  const tail = '\nЛист для пояснений.'
  const { refs } = await seedEntries(page, app, [
    { op: 'create', area: 'notes', ref: 'a', title: name },
    { op: 'create', area: 'planner', ref: 'b', title: name },
    { op: 'create', area: 'notes', ref: 'note', title: 'Памятка переплётчика',
      body: previous + tail, links: [{ at: previous.indexOf('[['), targetId: '$a' }] },
  ])
  const id = refs.note!
  const saved = () => read(page.request, app.origin, id)
  const { entry: { version } } = await saved()
  await openNote(page, id)
  await editNote(page)
  const body = text(page)
  await body.focus()
  await page.keyboard.press('ControlOrMeta+Home')
  await page.keyboard.press('Shift+End')
  const local = 'Местная пометка.'
  await page.keyboard.insertText(local)
  await expect.poll(saved).toMatchObject({ entry: { body: local + tail, version: version + 1 }, links: [] })
  await expect(status(page)).toHaveText('Сохранено')

  const remote = `Добавлена [[${name}|общая ссылка]].\n`
  const remoteLink = { at: remote.indexOf('[['), targetId: refs.b! }
  await write(page.request, app.origin, [{
    op: 'update', id, expectedVersion: version + 1, body: remote + local + tail, links: [remoteLink],
  }])
  await expect(body.getByRole('link', { name: 'общая ссылка', exact: true })).toBeVisible()
  await page.keyboard.press('ControlOrMeta+z')
  await expect.poll(saved).toMatchObject({
    entry: { body: remote + previous + tail, version: version + 3 },
    links: [remoteLink, { at: remote.length + previous.indexOf('[['), targetId: refs.a }],
  })
  await expect(status(page)).toHaveText('Сохранено')
  await page.keyboard.press('ControlOrMeta+Shift+KeyZ')
  await expect.poll(saved).toMatchObject({
    entry: { body: remote + local + tail, version: version + 4 },
    links: [remoteLink],
  })
})
