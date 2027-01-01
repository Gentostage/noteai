import type { Page } from '@playwright/test'
import { expect, login, test } from './server'

async function fits(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true)
}

test('Гость открывает архитектуру, выбирает слой и проходит три примера с клавиатуры', async ({ app, page, isMobile }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.goto(app.origin)
  const header = page.getByRole('banner')
  const menu = header.getByRole('button', { name: 'Меню', exact: true })
  const link = header.getByRole('link', { name: 'Архитектура', exact: true })
  if (isMobile) {
    await expect(link).toBeHidden()
    await menu.press('Enter')
    await expect(link).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(link).toBeHidden()
    await menu.click()
  }
  await link.click()
  await expect(page).toHaveURL(app.origin + '/architecture')
  await expect(page.getByRole('heading', { name: 'Архитектура NoteAI', level: 1 })).toBeVisible()
  await expect(header.getByRole('link', { name: 'Войти' })).toHaveAttribute('href', '/login')
  await page.getByRole('button', { name: /server\/assistant/ }).press('Enter')
  await expect(page.getByRole('heading', { name: 'Ход чата' })).toBeVisible()
  await expect(page.getByText('turn-context.ts', { exact: true })).toBeVisible()
  await fits(page)

  for (const [label, count, result] of [
    [/^Запись/, 6, 'data_changed'],
    [/^Чтение/, 6, '3640'],
    [/^Отказ/, 4, 'SCOPE_VIOLATION'],
  ] as const) {
    const example = page.getByRole('button', { name: label })
    await example.press('Enter')
    await expect(example).toHaveAttribute('aria-pressed', 'true')
    const next = page.getByRole('button', { name: 'Дальше', exact: true })
    await next.focus()
    for (let step = 1; step <= count; step++) {
      await expect(page.getByText(step + ' из ' + count, { exact: true })).toBeVisible()
      await fits(page)
      if (step < count) await page.keyboard.press('Enter')
    }
    await expect(page.locator('pre:visible').filter({ hasText: result })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Сначала' })).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(page.getByText('1 из ' + count, { exact: true })).toBeVisible()
  }

  await login(page.request, app)
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Архитектура NoteAI', level: 1 })).toBeVisible()
  await header.getByRole('link', { name: 'NoteAI', exact: true }).click()
  await expect(page.getByTestId('home-page')).toBeVisible()
})

test.describe('Архитектура без JavaScript', () => {
  test.use({ javaScriptEnabled: false })

  test('Схема, начало примера и описание механизмов доступны по прямой ссылке', async ({ app, page }) => {
    const response = await page.goto(app.origin + '/architecture/')
    expect(response?.status()).toBe(200)
    expect(response?.headers()['content-security-policy']).toContain("script-src 'self';")
    await expect(page.getByText('server/engine', { exact: true }).first()).toBeVisible()
    await expect(page.getByText(/^POST \/api\/messages/).first()).toBeVisible()
    for (const name of ['Как хранятся таблицы', 'Гарантии и чем они обеспечены', 'Изоляция аккаунтов', 'Размер инструкций']) {
      await expect(page.getByRole('heading', { name })).toBeVisible()
    }
    await fits(page)
  })
})
