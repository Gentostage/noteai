import type { Page } from '@playwright/test'
import type { NotebookCommand } from '../shared/planner'
import { button, editNote, entriesPath, entryAction, headers, openNote, readEntry, seedEntries, title, writeEntries } from './entries'
import { expect, test } from './server'

const dialog = (page: Page) => page.getByRole('dialog', { name: 'Добавить текст в заметку', exact: true })

async function findTarget(page: Page, query: string, name: string) {
  await entryAction(page, 'Объединить с другой')
  const search = dialog(page).getByRole('searchbox', { name: 'Найти заметку' })
  await expect(search).toBeFocused()
  await search.fill(query)
  const choice = dialog(page).getByRole('button', { name: new RegExp(name) })
  await expect(choice).toBeVisible()
  return choice
}

test('Объединение сохраняет открытую правку и отменяется одной командой', async ({ app, page }) => {
  const oldName = 'Пробы лакировки'
  const sourceName = 'Новые пробы лакировки'
  const targetName = 'Каталог выставки'
  const sourceBody = 'Выбрали матовый лак.'
  const targetBody = 'Сравнить оттенки после лакировки.'
  const { refs } = await seedEntries(page, app, [
    { op: 'create', area: 'notes', ref: 'source', title: oldName, body: sourceBody, addTags: ['Образцы'] },
    { op: 'create', area: 'notes', ref: 'folder', title: 'Мастерская', folder: true },
    { op: 'create', parentId: '$folder', ref: 'target', title: targetName, body: targetBody, addTags: ['Выставка'] },
    { op: 'create', title: 'Заказать материалы для лакировки' },
  ])
  const sourceId = refs.source!
  const targetId = refs.target!
  await openNote(page, sourceId)
  await editNote(page)
  await title(page).fill(sourceName)
  const choice = await findTarget(page, 'лакировки', targetName)
  await expect(button(dialog(page), sourceName)).toHaveCount(0)
  await expect(button(dialog(page), 'Заказать материалы для лакировки')).toHaveCount(0)
  await expect(choice).toContainText(targetBody)
  await choice.click()
  await expect(dialog(page)).toContainText('Мастерская')
  await button(dialog(page), 'Объединить').click()

  await expect(dialog(page)).toBeHidden()
  await expect(title(page)).toHaveValue(targetName)
  expect((await readEntry(page.request, app.origin, targetId)).entry).toMatchObject({
    body: `${targetBody}\n\n## ${sourceName}\n\n${sourceBody}`, tags: ['Выставка', 'Образцы'],
  })
  const removed = await page.request.get(app.origin + entriesPath, { headers, params: { id: sourceId } })
  expect(removed.status()).toBe(404)

  await button(page, 'Отменить').click()
  await expect(title(page)).toHaveValue(sourceName)
  expect((await readEntry(page.request, app.origin, sourceId)).entry).toMatchObject({
    title: sourceName, body: sourceBody, tags: ['Образцы'],
  })
  expect((await readEntry(page.request, app.origin, targetId)).entry).toMatchObject({
    title: targetName, body: targetBody, tags: ['Выставка'],
  })
})

test('Объединение использует показанную версию цели и сохраняет исходную заметку при конфликте', async ({ app, page }) => {
  const sourceName = 'Набросок рамки'
  const targetName = 'План витрины'
  const sourceBody = 'Подпись у верхней кромки.'
  const { refs } = await seedEntries(page, app, [
    { op: 'create', area: 'notes', ref: 'source', title: sourceName, body: sourceBody },
    { op: 'create', area: 'notes', ref: 'target', title: targetName, body: 'Добавить деревянную полку.' },
  ])
  const sourceId = refs.source!
  const targetId = refs.target!
  const { entry: snapshot } = await readEntry(page.request, app.origin, targetId)
  await openNote(page, sourceId)
  await (await findTarget(page, targetName, targetName)).click()
  const submit = button(dialog(page), 'Объединить')
  await expect(submit).toBeEnabled()
  const latestBody = 'Полку уже привезли.'
  await writeEntries(page.request, app.origin, [{ op: 'update', id: targetId, expectedVersion: snapshot.version, body: latestBody }])
  app.allowApiFailure(entriesPath, 409)
  const [response] = await Promise.all([
    page.waitForResponse((response) => {
      const request = response.request()
      return request.method() === 'POST' && new URL(request.url()).pathname === entriesPath
        && (request.postDataJSON() as { commands: NotebookCommand[] }).commands.some(command => command.op === 'mergeNotes')
    }),
    submit.click(),
  ])
  expect(response.status()).toBe(409)
  expect(response.request().postDataJSON().commands).toMatchObject([{ op: 'mergeNotes', id: sourceId, targetId, targetVersion: snapshot.version }])
  await expect(dialog(page).getByRole('alert')).toContainText('Не удалось объединить заметки.')
  expect((await readEntry(page.request, app.origin, sourceId)).entry).toMatchObject({ title: sourceName, body: sourceBody })
  expect((await readEntry(page.request, app.origin, targetId)).entry).toMatchObject({ title: targetName, body: latestBody })
  await page.keyboard.press('Escape')
  await expect(dialog(page)).toBeHidden()
  await expect(title(page)).toHaveValue(sourceName)
  await expect(page.getByRole('button', { name: 'Действия с записью', exact: true })).toBeFocused()
})
