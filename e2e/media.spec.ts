import { png } from '../tests/image-fixtures'
import { parallelPhrase, parallelReply } from './chat-scenario'
import { seedExpenses } from './expenses'
import { photoPhrase } from './model-config'
import { closeChat, expect, openApp, openChat, openSection, test } from './server'

test('Снимок в чате добавляет строку в таблицу только после согласия', async ({ app, page }) => {
  await seedExpenses(app.pool)
  await openApp(page, app)
  await openSection(page, 'Бюджет')
  await page.getByRole('tab', { name: 'Расходы', exact: true }).click()
  const records = page.getByTestId('records')
  await expect(records).toContainText('Добавь запись')
  await openChat(page)
  const chat = page.getByTestId('chat-pane')
  const picker = page.waitForEvent('filechooser')
  await chat.getByRole('button', { name: 'Добавить фото' }).click()
  await (await picker).setFiles({ name: 'Снимок.png', mimeType: 'image/png', buffer: png() })
  const photo = chat.getByRole('button', { name: 'Открыть фото «Снимок.png»' })
  await expect(photo).toBeVisible()
  await chat.getByRole('textbox', { name: 'Сообщение' }).fill(photoPhrase)
  await chat.getByRole('button', { name: 'Отправить', exact: true }).click()

  const card = chat.getByTestId('assistant-message')
  await expect(card).toContainText('Записать так?')
  await expect(card).toContainText('Обед')
  await expect(card).toContainText('450 ₽')
  await expect(chat.getByTestId('user-message').getByRole('img', { name: 'Снимок.png' })).toBeVisible()
  await closeChat(page)
  await expect(records).toContainText('Добавь запись')
  await expect(records.getByText('Обед', { exact: true })).toHaveCount(0)

  await openChat(page)
  await card.getByRole('button', { name: 'Записать', exact: true }).click()
  await expect(card.getByTestId('turn-outcome')).toContainText('Добавлена 1 запись')
  await closeChat(page)
  await expect(records.getByText('Обед', { exact: true })).toBeVisible()
  await expect(records).toContainText('450 ₽')
})

test('Диктовка возвращает редактируемый черновик, отправка только по кнопке', async ({ app, page }) => {
  await openApp(page, app)
  await openChat(page)
  const chat = page.getByTestId('chat-pane')
  await chat.getByRole('button', { name: 'Продиктовать' }).click()
  await expect(chat.getByText('Идёт запись', { exact: true })).toBeAttached()
  await expect(chat.getByLabel('Время записи')).not.toHaveText('0:00')
  await chat.getByRole('button', { name: 'Завершить запись' }).click()
  const draft = chat.getByRole('textbox', { name: 'Сообщение' })
  await expect(draft).toHaveValue(parallelPhrase)
  await expect(draft).toBeEditable()
  await expect(chat.getByTestId('user-message')).toHaveCount(0)
  await chat.getByRole('button', { name: 'Отправить', exact: true }).click()
  await expect(chat.getByTestId('user-message')).toContainText(parallelPhrase)
  await expect(chat.getByTestId('assistant-message')).toContainText(parallelReply)
})
