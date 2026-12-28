import { heldPhrase, heldReply, parallelPhrase, parallelReply } from './chat-scenario'
import { expect, openApp, openChat, test } from './server'

test('После остановки с открытым чатом ответ не теряется, новый вопрос проходит', async ({ app, page }) => {
  await openApp(page, app)
  await openChat(page)
  const status = page.getByTestId('connection-status')
  await expect(status).toHaveText('На связи')
  const chat = page.getByTestId('chat-pane')
  const input = chat.getByRole('textbox', { name: 'Сообщение', exact: true })
  const send = chat.getByRole('button', { name: 'Отправить', exact: true })
  const replies = chat.getByTestId('assistant-message')

  await input.fill(heldPhrase)
  await send.click()
  await app.draft
  await expect(chat.getByTestId('user-message')).toContainText(heldPhrase)
  // Пока сервер запускается, он честно отвечает 503, а страница повторяет подключение.
  for (const path of ['/api/events', '/api/account', '/api/messages']) app.allowApiFailure(path, 503)
  const exit = app.stop()
  await app.completeResponse()
  expect(await exit).toMatchObject({ code: 0, signal: null })
  await app.restart()
  await expect(status).toHaveText('На связи')
  await expect(replies).toHaveCount(1)
  await expect(replies).toContainText(heldReply)

  await input.fill(parallelPhrase)
  await send.click()
  await expect(replies.last()).toContainText(parallelReply)
  await expect(replies).toHaveCount(2)
  await expect(replies.first()).toContainText(heldReply)
})
