import { expect, openChat, openSection, test } from './server'

test.use({ localAccess: true })

test('на своём компьютере открывает рабочее пространство и поток без входа', async ({ app, page }) => {
  await page.goto(app.origin)
  await expect(page.getByTestId('home-page')).toBeVisible()
  await openChat(page)
  await expect(page.getByTestId('connection-status')).toHaveText('На связи')
  await expect(page.getByRole('textbox', { name: 'Сообщение', exact: true })).toBeEditable()
  expect((await page.context().cookies()).find(cookie => cookie.name === 'noteai_session')).toBeUndefined()
  await openSection(page, 'Профиль')
  const account = page.getByRole('region', { name: 'Аккаунт' })
  await expect(account.getByRole('button', { name: 'Пользователи' })).toBeVisible()
  await expect(account.getByRole('button', { name: 'Выйти' })).toHaveCount(0)
})
