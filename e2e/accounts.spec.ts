import { randomBytes } from 'node:crypto'
import type { Page } from '@playwright/test'
import { expect, openApp, openChat, openSection, test } from './server'

const guest = 'Лазурь'
const account = (page: Page) => page.getByRole('region', { name: 'Аккаунт' })
const signIn = (page: Page) => page.getByRole('button', { name: 'Войти', exact: true })
const field = (page: Page, name: string) => page.getByLabel(name, { exact: true })

async function enter(page: Page, name: string, password: string) {
  await field(page, 'Имя').fill(name)
  await field(page, 'Пароль').fill(password)
  await signIn(page).click()
  await expect(page.getByTestId('home-page')).toBeVisible()
}

async function openUsers(page: Page) {
  await openSection(page, 'Профиль')
  await account(page).getByRole('button', { name: 'Пользователи' }).click()
  await expect(page.getByRole('heading', { name: 'Пользователи' })).toBeVisible()
}

async function invite(page: Page) {
  await openUsers(page)
  await page.getByRole('button', { name: 'Добавить', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Имя для входа').fill(guest)
  await dialog.getByLabel('Предел в месяц').fill('3,5')
  await dialog.getByLabel('Место, МБ').fill('128')
  await dialog.getByRole('button', { name: 'Создать' }).click()
  const input = dialog.getByLabel('Ссылка для входа')
  await expect(input).toHaveValue(/#invite=[\w-]+$/)
  const link = await input.inputValue()
  await dialog.getByRole('button', { name: 'Готово' }).click()
  await expect(page.getByRole('button', { name: /Лазурь.*Ждёт входа/ })).toBeVisible()
  return link
}

async function accept(page: Page, invitation: string) {
  const password = randomBytes(18).toString('base64url')
  await page.goto(invitation)
  await expect(page.getByText('Лазурь, придумайте пароль для входа.')).toBeVisible()
  await field(page, 'Пароль').fill(password)
  await field(page, 'Пароль ещё раз').fill(password)
  await signIn(page).click()
  await expect(page.getByTestId('home-page')).toBeVisible()
  expect(new URL(page.url()).hash).toBe('')
  return password
}

test('Вход по приглашению в другой вкладке заменяет аккаунт, выход закрывает обе вкладки', async ({ app, page }) => {
  await page.goto(app.origin + '/login')
  await enter(page, 'admin', app.password)
  await openChat(page)
  const input = page.getByRole('textbox', { name: 'Сообщение', exact: true })
  await input.fill('Неотправленная фраза администратора')
  const link = await invite(page)
  const second = await page.context().newPage()
  const password = await accept(second, link)
  await expect(page.getByTestId('home-page')).toBeVisible()
  await openChat(page)
  await expect(input).toHaveValue('')
  await openSection(page, 'Профиль')
  await expect(account(page)).toContainText(guest)
  await expect(account(page).getByRole('button', { name: 'Пользователи' })).toHaveCount(0)
  await account(page).getByRole('button', { name: 'Выйти' }).click()
  await expect(signIn(page)).toBeVisible()
  await expect(signIn(second)).toBeVisible()
  await enter(second, guest, password)
  await openSection(second, 'Профиль')
  await expect(account(second)).toContainText(guest)
})

test('После сброса пароля ссылка открывает выбор пароля поверх знакомой формы входа', async ({ app, page }) => {
  await openApp(page, app)
  const other = await app.otherPage()
  await accept(other, await invite(page))
  // Список пользователей загружается при открытии. Приглашение принято в другом аккаунте.
  await openUsers(page)
  const user = page.getByRole('button', { name: /^Лазурь / })
  await expect(user).not.toContainText('Ждёт входа')
  await user.click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: 'Сбросить пароль' }).click()
  await expect(dialog).toContainText('Новая ссылка позволит задать пароль.')
  await dialog.getByRole('button', { name: 'Сбросить пароль' }).click()
  const link = await dialog.getByLabel('Ссылка для входа').inputValue()
  await expect(signIn(other)).toBeVisible()
  await accept(other, link)
})

test('Администратор меняет предел и выключает активного пользователя', async ({ app, page }) => {
  await openApp(page, app)
  const link = await invite(page)
  const other = await app.otherPage()
  await accept(other, link)
  await openSection(other, 'Профиль')
  await expect(account(other)).toContainText(/из 3,5\s*\$/)
  await expect(account(other)).toContainText('из 128 МБ')
  const user = page.getByRole('button', { name: /^Лазурь / })
  await user.click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Предел в месяц').fill('7')
  await dialog.getByLabel('Место, МБ').fill('240')
  await dialog.getByRole('button', { name: 'Сохранить' }).click()
  await expect(user).toContainText(/из 7\s*\$/)
  await expect(account(other)).toContainText(/из 7\s*\$/)
  await expect(account(other)).toContainText('из 240 МБ')
  await user.click()
  await dialog.getByRole('button', { name: 'Выключить доступ' }).click()
  await dialog.getByRole('button', { name: 'Выключить', exact: true }).click()
  await expect(user).toContainText('Выключен')
  await expect(signIn(other)).toBeVisible()
  await expect(account(other)).toHaveCount(0)
  await expect(other.getByText('Сеанс завершён. Войдите по имени и паролю.')).toBeVisible()
})

test('Свой ключ скрыт и доступен после смены пароля и повторного входа', async ({ app, page }) => {
  await openApp(page, app)
  await openSection(page, 'Профиль')
  const key = account(page).getByRole('button', { name: /^Ключ модели/ })
  await key.click()
  const dialog = page.getByRole('dialog')
  const secret = 'fake-test-' + randomBytes(24).toString('hex')
  const suffix = '••••' + secret.slice(-4)
  await dialog.getByLabel('Свой ключ OpenAI').fill(secret)
  await dialog.getByRole('button', { name: 'Сохранить' }).click()
  await expect(key).toContainText(suffix)
  await expect(account(page)).not.toContainText(secret)
  await account(page).getByRole('button', { name: 'Сменить пароль' }).click()
  const next = randomBytes(24).toString('base64url')
  await dialog.getByLabel('Нынешний пароль').fill(app.password)
  await dialog.getByLabel('Новый пароль').fill(next)
  await dialog.getByRole('button', { name: 'Сменить', exact: true }).click()
  await expect(page.getByText('Пароль изменён', { exact: true })).toBeVisible()
  await account(page).getByRole('button', { name: 'Выйти' }).click()
  await enter(page, 'admin', next)
  await openSection(page, 'Профиль')
  await expect(key).toContainText(suffix)
  await key.click()
  await expect(dialog.getByLabel('Свой ключ OpenAI')).toHaveValue('')
  await dialog.getByRole('button', { name: 'Удалить свой ключ' }).click()
  await expect(key).toContainText('Общий')
})
