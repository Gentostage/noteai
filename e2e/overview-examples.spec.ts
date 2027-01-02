import { randomUUID } from 'node:crypto'
import { db } from '../server/db'
import { chats } from '../server/db/schema'
import { applyPlan } from '../server/engine'
import { closeChat, expect, openApp, openChat, openSection, test } from './server'

for (const home of [true, false]) {
  const name = home ? 'Главная' : 'Мастерская'
  const text = home ? 'Создай раздел „Проекты“' : 'Создай таблицу записей'

  test(`${name} сохраняет пример и ввод до загрузки списка чатов только в своей области`, async ({ app, page }) => {
    const sectionId = home ? null : (await applyPlan([
      { op: 'createSection', name, ref: 's' },
    ], { pool: app.pool, clientId: randomUUID(), source: 'Тест примера' })).refs.s!
    await db(app.pool).insert(chats).values({ sectionId, title: 'Прежняя беседа' })
    const started = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const list = (url: URL) => url.pathname === '/api/chats' && url.searchParams.get('sectionId') === sectionId
    await page.route(list, async (route) => {
      started.resolve(undefined)
      await release.promise
      await route.continue()
    })

    const example = page.getByRole('button', { name: home ? text : `${text} в «${name}»`, exact: true })
    const input = page.getByRole('textbox', { name: 'Сообщение', exact: true })
    const own = 'Мой черновик до ответа'
    try {
      await openApp(page, app)
      if (!home) await openSection(page, name)
      await started.promise
      await example.click()
      await expect(input).toHaveValue(text)
      await expect(input).toBeFocused()
      await closeChat(page)
      await example.click()
      await expect(input).toHaveValue(text)
      await input.fill(own)
      await closeChat(page)
      await example.click()
      await expect(input).toHaveValue(own)
      await expect(page.getByRole('button', { name: 'Отправить', exact: true })).toBeDisabled()
      await openSection(page, 'Заметки')
      await openChat(page)
      await expect(input).toHaveValue('')
      const response = page.waitForResponse(r => list(new URL(r.url())))
      release.resolve(undefined)
      await (await response).finished()
      await expect(input).toHaveValue('')
    }
    finally { release.resolve(undefined) }

    await openSection(page, name)
    await openChat(page)
    await expect(page.getByTestId('chat-title')).toHaveText('Прежняя беседа')
    await expect(input).toHaveValue(own)
    await expect(page.getByRole('button', { name: 'Отправить', exact: true })).toBeEnabled()
    await expect(page.getByTestId('user-message')).toHaveCount(0)
  })
}
