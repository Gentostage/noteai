import { randomUUID } from 'node:crypto'
import { readHelpContent } from '../server/help/content'
import { expect, openSection, test } from './server'

test('Новый гость видит примеры и план, после выхода на том же устройстве сразу форма входа', async ({ app, page }) => {
  const html = await page.goto(app.origin)
  expect(html?.headers()['cache-control']).toContain('no-store')
  expect(html?.headers()['cache-control']).toContain('private')
  await expect(page.getByRole('heading', { level: 1, name: 'Напишите фразу, она станет записью' })).toBeVisible()
  await page.getByRole('button', { name: 'кофе 320' }).click()
  await expect(page.getByText('Записал кофе на 320 ₽ в «Кафе».')).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Финансы' })).toBeVisible()
  const { features } = readHelpContent().roadmap
  const planned = ['now', 'next'].flatMap(status => features.filter(item => item.status === status))
  await expect(page.getByRole('main').locator('a[href="/roadmap"]')).toHaveText([
    ...planned.slice(0, 3).map(item => item.title), 'Вся карта',
  ])
  await expect(page.locator('a[href^="/help/"]')).toHaveCount(6)
  await expect(page.locator('a[href^="https:"]')).toHaveCount(0)
  await page.locator('a[href="/help/boards"]').click()
  await expect(page.getByRole('article')).toBeVisible()
  await page.goBack()
  await page.getByRole('banner').getByRole('link', { name: 'Войти' }).click()
  await expect(page).toHaveURL(app.origin + '/login')
  await page.getByLabel('Имя', { exact: true }).fill('admin')
  await page.getByLabel('Пароль', { exact: true }).fill(app.password)
  const login = page.getByRole('button', { name: 'Войти', exact: true })
  await login.click()
  await expect(page.getByTestId('home-page')).toBeVisible()
  await expect(page).toHaveURL(app.origin + '/')
  const response = await page.request.get(app.origin)
  expect(response.headers()['cache-control']).toContain('no-store')
  await openSection(page, 'Профиль')
  await page.getByRole('button', { name: 'Выйти' }).click()
  await expect(login).toBeVisible()
  await page.goto(app.origin)
  await expect(login).toBeVisible()
  await expect(page.getByRole('link', { name: 'Войти' })).toHaveCount(0)
})

test('Установленное приложение и иконка на экране «Домой» открывают вход без лендинга @touch', async ({ app, page }) => {
  const login = page.getByRole('button', { name: 'Войти', exact: true })
  await page.addInitScript(() => {
    if (location.search === '?standalone') Object.defineProperty(navigator, 'standalone', { value: true })
    else document.addEventListener('DOMContentLoaded', () => {
      // Так меняет страницу уже выпущенный клиент в ios/NoteAI/Website.swift.
      document.querySelector<HTMLMetaElement>('meta[name=viewport]')!.content += ', minimum-scale=1, maximum-scale=1, user-scalable=no'
    })
  })
  await page.goto(app.origin)
  await expect(login).toBeVisible()
  await page.goto(app.origin + '/?standalone')
  await expect(login).toBeVisible()
})

test('Запрос входа и ссылка напоминания без активного сеанса приводят к форме', async ({ app, page }) => {
  const login = page.getByRole('button', { name: 'Войти', exact: true })
  await page.goto(app.origin + '/#in')
  await expect(login).toBeVisible()
  await page.goto(app.origin + '/#reminder=' + randomUUID() + ':' + randomUUID())
  await expect(page).toHaveURL(app.origin + '/')
  await expect(login).toBeVisible()
})
