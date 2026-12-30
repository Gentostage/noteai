import { randomUUID } from 'node:crypto'
import type { APIRequestContext, Locator, Page } from '@playwright/test'
import type { EntryCommand, EntryDetail, EntryResult } from '../shared/planner'
import { expect, login, openPanel, openSection } from './server'

type Workspace = { origin: string, password: string }

export const entriesPath = '/api/planner/entries'
export const headers = { 'X-NoteAI': '1' }
export const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })
export const editor = (page: Page) => page.getByTestId('planner-editor')
export const title = (page: Page) => editor(page).getByRole('textbox', { name: 'Заголовок', exact: true })
export const noteText = (page: Page) => editor(page).getByRole('textbox', { name: 'Текст заметки', exact: true })
export const taskText = (page: Page) => editor(page).getByRole('textbox', { name: 'Текст записи', exact: true })
export const status = (page: Page) => page.getByTestId('entry-save-status')
export const entry = (root: Locator, id: string) => root.locator(`[data-open-entry="${id}"]`)
export const folder = (root: Locator, id: string) => root.locator(`[data-folder-entry="${id}"]`)

export async function writeEntries(request: APIRequestContext, origin: string, commands: EntryCommand[]) {
  const response = await request.post(origin + entriesPath, {
    headers, data: { clientId: randomUUID(), commands },
  })
  await expect(response).toBeOK()
  return await response.json() as EntryResult
}

export async function readEntry(request: APIRequestContext, origin: string, id: string) {
  const response = await request.get(origin + entriesPath, { headers, params: { id } })
  await expect(response).toBeOK()
  return await response.json() as EntryDetail
}

export async function seedEntries(page: Page, app: Workspace, commands: EntryCommand[]) {
  await login(page.request, app)
  const result = await writeEntries(page.request, app.origin, commands)
  await page.goto(app.origin)
  await expect(page.getByTestId('home-page')).toBeVisible()
  return result
}

export async function openNotebook(page: Page) {
  const panel = await openPanel(page)
  const group = button(panel, 'Дерево заметок')
  await expect(group).toBeVisible()
  if (await group.getAttribute('aria-expanded') === 'false') await group.click()
  const tree = panel.getByRole('tree', { name: 'Заметки', exact: true })
  await expect(tree).toBeVisible()
  return tree
}

export async function openNote(page: Page, id: string, name?: string) {
  const tree = await openNotebook(page)
  const row = entry(tree, id)
  await expect(row).toBeVisible()
  await row.click()
  await expect(page.getByRole('dialog', { name: 'Разделы', exact: true })).toBeHidden()
  if (name !== undefined) await expect(title(page)).toHaveValue(name)
  await expect(noteText(page)).toBeVisible()
}

export async function editNote(page: Page) {
  await button(editor(page), 'Редактировать').click()
  await expect(noteText(page)).toBeEditable()
}

export async function openTasks(page: Page) {
  await openSection(page, 'Ежедневник')
  const planner = page.getByTestId('planner')
  await planner.getByRole('tab', { name: 'Дела', exact: true }).click()
  return planner
}

export async function entryAction(page: Page, name: string) {
  await button(editor(page), 'Действия с записью').click()
  await page.getByRole('menuitem', { name, exact: true }).click()
}
