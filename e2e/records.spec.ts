import { randomUUID } from 'node:crypto'
import { acceptancePhrases } from '../scripts/eval/phrases'
import { db } from '../server/db'
import { chats, messages } from '../server/db/schema'
import { applyPlan, saveChart } from '../server/engine'
import { closeChat, expect, openApp, openChat, openPanel, openSection, test } from './server'

test('страницы чата и таблицы, ручное добавление со связью, удаление и выход', async ({ app, page, isMobile }) => {
  const { pool } = app
  const context = () => ({ pool, source: 'Тест библиотеки', clientId: randomUUID() })
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Чтение', ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Книги', ref: 'books' },
    { op: 'createCollection', sectionId: '$s', name: 'Полки', ref: 'shelves' },
    { op: 'addField', collectionId: '$shelves', name: 'Место', type: 'text', ref: 'place' },
    { op: 'setTitleField', collectionId: '$shelves', fieldId: '$place' },
    { op: 'createRecord', collectionId: '$shelves', ref: 'shelf', values: { $place: 'Кабинет' } },
    { op: 'addField', collectionId: '$books', name: 'Название', type: 'text', ref: 'title' },
    { op: 'setTitleField', collectionId: '$books', fieldId: '$title' },
    { op: 'addField', collectionId: '$books', name: 'Страниц', type: 'integer', ref: 'pages' },
    { op: 'addField', collectionId: '$books', name: 'Полка', type: 'link', targetCollectionId: '$shelves', ref: 'shelfLink' },
    { op: 'addField', collectionId: '$books', name: 'Цена', type: 'money', ref: 'price' },
    ...Array.from({ length: 31 }, (_, i) => ({
      op: 'createRecord', collectionId: '$books', values: {
        $title: 'Книга ' + (31 - i),
        $pages: 31 - i,
      },
    })),
  ], context())
  const collectionId = refs.books!
  const sectionId = refs.s!
  await saveChart({
    sectionId, title: 'Прочитано', type: 'number',
    query: { collectionId, aggregates: [{ key: 'total', op: 'count' }] },
  }, context())
  const firstTurn = randomUUID()
  const chatId = randomUUID()
  await db(pool).insert(chats).values({ id: chatId, title: 'Вопросы о книгах' })
  await db(pool).insert(messages).values(Array.from({ length: 21 }, (_, i) => {
    const id = i === 0 ? firstTurn : randomUUID()
    if (i === 20) return [
      { id, chatId, role: 'user' as const, text: acceptancePhrases[0], status: 'error' as const, clientId: randomUUID() },
      { chatId, role: 'assistant' as const, text: 'Не удалось получить ответ от модели.\nИзменений нет.', status: 'error' as const, replyTo: id },
    ]
    return [
      { id, chatId, role: 'user' as const, text: 'Вопрос ' + i, status: 'done' as const, clientId: randomUUID() },
      { chatId, role: 'assistant' as const, text: 'Ответ ' + i, status: 'done' as const, replyTo: id },
    ]
  }).flat())
  await applyPlan([
    { op: 'createRecord', collectionId: refs.shelves!, values: { [refs.place!]: 'Мастерская' } },
  ], { ...context(), messageId: firstTurn })

  const password = page.getByLabel('Пароль', { exact: true })
  await openApp(page, app)
  await openChat(page)
  const questions = page.getByTestId('user-message')
  await expect(questions).toHaveCount(20)
  await page.getByRole('button', { name: 'Показать предыдущие' }).click()
  await expect(questions).toHaveCount(21)
  await expect(questions.first()).toContainText('Вопрос 0')
  const replies = page.getByTestId('assistant-message')
  await expect(replies.last()).toContainText('Не удалось получить ответ от модели')
  await expect(replies.last()).not.toContainText('Изменений нет.')
  await expect(replies.last().getByTestId('turn-outcome')).toHaveText('Ничего не изменено')
  await replies.last().getByRole('button', { name: 'Повторить' }).click()
  await expect(questions).toHaveCount(22)
  await expect(replies.last()).toContainText('Создал раздел «Спорт»')
  await expect(replies.nth(20)).toContainText('Не удалось получить ответ от модели')
  // Отмена ответа с предыдущей страницы должна обновлять сам итог даже вне последних 20 ходов.
  const firstReply = replies.first()
  const undoFirst = firstReply.getByRole('button', { name: 'Отменить', exact: true })
  await expect(undoFirst).toHaveCount(0)
  await firstReply.getByRole('button', { name: 'Добавлена 1 запись', exact: true }).click()
  await undoFirst.click()
  await expect(firstReply.getByRole('button', { name: 'Отменено', exact: true })).toBeVisible()
  await expect(undoFirst).toHaveCount(0)
  const feed = page.getByTestId('chat-messages')
  await feed.evaluate((list) => { list.scrollTop = Math.floor(list.scrollHeight / 3) })
  await expect(page.getByRole('button', { name: 'К последнему сообщению' })).toBeVisible()
  const position = await feed.evaluate(list => list.scrollTop)
  expect(position).toBeGreaterThan(0)
  await page.getByRole('button', { name: 'Новый чат', exact: true }).click()
  await expect(questions).toHaveCount(0)
  await page.getByRole('button', { name: 'Прошлые чаты', exact: true }).click()
  await page.getByRole('button', { name: 'Вопросы о книгах', exact: true }).click()
  await expect(questions).toHaveCount(22)
  await expect.poll(() => feed.evaluate(list => list.scrollTop)).toBe(position)
  if (isMobile) await closeChat(page)
  await openSection(page, 'Чтение')
  const total = page.getByTestId('chart').filter({ hasText: 'Прочитано' })
  await expect(total.getByText('31', { exact: true })).toBeVisible()
  const overview = page.getByRole('tab', { name: 'Обзор', exact: true })
  const booksTab = page.getByRole('tab', { name: 'Книги', exact: true })
  await page.getByRole('tab', { name: 'Полки', exact: true }).click()
  await expect(page.getByTestId('records').getByText('Кабинет', { exact: true })).toBeVisible()
  await expect(page.getByTestId('records').getByText('Мастерская', { exact: true })).toHaveCount(0)
  await booksTab.click()
  const section = page.getByTestId('section-data')
  const records = section.getByTestId('records')
  const rows = isMobile
    ? records.getByTestId('record')
    : records.getByRole('row').filter({ has: page.getByTestId('record-actions') })
  await expect(rows).toHaveCount(30)
  await records.getByRole('button', { name: 'Загрузить ещё' }).click()
  await expect(rows).toHaveCount(31)
  const sample = rows.filter({ has: page.getByText('Книга 1', { exact: true }) })
  await expect(sample).toBeVisible()
  async function sortPages(arrow: '↑' | '↓') {
    if (isMobile) {
      await page.getByRole('button', { name: 'Действия с таблицей', exact: true }).tap()
      await page.getByRole('menuitem', { name: 'Порядок', exact: true }).tap()
      await page.getByRole('menuitemcheckbox', { name: 'Страниц ' + arrow, exact: true }).tap()
      return
    }
    await records.getByRole('button', { name: 'Страниц', exact: true }).click()
  }
  await sortPages('↑')
  await expect(rows.first().getByText('Книга 1', { exact: true })).toBeVisible()
  await sortPages('↓')
  await expect(rows.first().getByText('Книга 31', { exact: true })).toBeVisible()
  await section.getByRole('button', { name: 'Добавить запись', exact: true }).click()
  const form = page.getByRole('dialog')
  await form.getByLabel('Название', { exact: true }).fill('Сборник рассказов')
  await form.getByLabel('Страниц', { exact: true }).fill('120')
  await form.getByText('Выберите запись', { exact: true }).click()
  await page.getByPlaceholder('Найти запись…').fill('бинет')
  await page.getByRole('option').filter({ hasText: 'Кабинет' }).click()
  await form.getByLabel('Цена', { exact: true }).fill('9007199254740993,19')
  await form.getByRole('button', { name: 'Сохранить' }).click()
  await expect(form).toBeHidden()
  const created = rows.filter({ hasText: 'Сборник рассказов' })
  if (!isMobile) {
    await expect(created).toContainText('Кабинет')
    await expect(created).toContainText('9 007 199 254 740 993,19 ₽')
  }
  await overview.click()
  await expect(total.getByText('32', { exact: true })).toBeVisible()
  await booksTab.click()
  await (isMobile ? created : created.getByTestId('record-actions')).click()
  await expect(form.getByLabel('Название', { exact: true })).toHaveValue('Сборник рассказов')
  await expect(form.getByLabel('Страниц', { exact: true })).toHaveValue('120')
  await expect(form.getByLabel('Цена', { exact: true })).toHaveValue('9007199254740993.19')
  await expect(form.getByText('Кабинет', { exact: true })).toBeVisible()
  await form.getByRole('button', { name: 'Действия с записью', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Удалить запись', exact: true }).click()
  await form.getByRole('button', { name: 'Удалить', exact: true }).click()
  await expect(form).toBeHidden()
  await expect(created).toHaveCount(0)
  await overview.click()
  await expect(total.getByText('31', { exact: true })).toBeVisible()
  const panel = await openPanel(page)
  await panel.getByRole('button', { name: 'Профиль', exact: true }).click()
  await page.getByRole('button', { name: 'Выйти', exact: true }).click()
  await expect(password).toBeVisible()
})
