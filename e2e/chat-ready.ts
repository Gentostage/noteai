import type { Page } from '@playwright/test'
import { type App, expect, openApp, openChat } from './server'

export async function openConnectedChat(page: Page, app: App) {
  // Первое чтение идёт при открытии области, второе при ready. Ответы могут прийти в любом порядке.
  let reads = 0
  const reread = page.waitForEvent('requestfinished', request =>
    request.method() === 'GET' && new URL(request.url()).pathname === '/api/chats' && ++reads === 2)
  await openApp(page, app)
  await reread
  await openChat(page)
  await expect(page.getByTestId('connection-status')).toHaveText('На связи')
}
