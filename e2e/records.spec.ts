import { randomUUID } from 'node:crypto'
import { acceptancePhrases } from '../scripts/scenarios'
import { db } from '../server/db'
import { chats, messages } from '../server/db/schema'
import { applyPlan, runQuery, saveChart } from '../server/engine'
import { expect, test } from './server'
import { openWidgetMenu } from './ui-assertions'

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
    { op: 'addField', collectionId: '$books', name: 'Автор', type: 'text', ref: 'author' },
    { op: 'addField', collectionId: '$books', name: 'Жанр', type: 'text', ref: 'genre' },
    { op: 'addField', collectionId: '$books', name: 'Издательство', type: 'text', ref: 'publisher' },
    { op: 'addField', collectionId: '$books', name: 'Примечание', type: 'text', ref: 'note' },
    ...Array.from({ length: 31 }, (_, i) => ({
      op: 'createRecord', collectionId: '$books', values: {
        $title: 'Книга ' + (31 - i),
        $pages: 31 - i,
        ...(i === 30 ? { $author: 'И. Бунин', $genre: 'Проза', $publisher: 'Речь', $note: 'Первое издание' } : {}),
      },
    })),
  ], context())
  const collectionId = refs.books!
  const sectionId = refs.s!
  await saveChart({
    sectionId, title: 'Прочитано', type: 'number',
    query: { collectionId, aggregates: [{ key: 'total', op: 'count' }] },
  }, context())
  for (const type of ['bar', 'table']) {
    await saveChart({
      sectionId, title: type === 'bar' ? 'Объём книг' : 'Первые книги', type,
      query: {
        collectionId, limit: 3,
        select: [{ key: 'name', field: { fieldId: refs.title } }, { key: 'volume', field: { fieldId: refs.pages } }],
        orderBy: [{ key: 'volume', direction: 'asc' }],
      },
    }, context())
  }
  const failedClient = randomUUID()
  const firstTurn = randomUUID()
  const chatId = randomUUID()
  await db(pool).insert(chats).values({ id: chatId, title: 'Вопросы о книгах' })
  await db(pool).insert(messages).values(Array.from({ length: 21 }, (_, i) => {
    const id = i === 0 ? firstTurn : randomUUID()
    if (i === 20) return [
      { id, chatId, role: 'user' as const, text: acceptancePhrases[0], status: 'error' as const, clientId: failedClient },
      { chatId, role: 'assistant' as const, text: 'Не удалось получить ответ от модели. Изменений нет.', status: 'error' as const, replyTo: id },
    ]
    return [
      { id, chatId, role: 'user' as const, text: 'Вопрос ' + i, status: 'done' as const, clientId: randomUUID() },
      { chatId, role: 'assistant' as const, text: 'Ответ ' + i, status: 'done' as const, replyTo: id },
    ]
  }).flat())
  await applyPlan([
    { op: 'createRecord', collectionId: refs.shelves!, values: { [refs.place!]: 'Мастерская' } },
  ], { ...context(), messageId: firstTurn })

  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(app.origin)
  const password = page.getByLabel('Пароль', { exact: true })
  await password.fill(app.password)
  await page.getByRole('button', { name: 'Войти', exact: true }).click()
  await page.getByRole('textbox', { name: 'Сообщение', exact: true }).click()
  const questions = page.getByTestId('user-message')
  await expect(questions).toHaveCount(20)
  await page.getByRole('button', { name: 'Показать предыдущие' }).click()
  await expect(questions).toHaveCount(21)
  await expect(questions.first()).toContainText('Вопрос 0')
  const replies = page.getByTestId('assistant-message')
  await expect(replies.last()).toContainText('Не удалось получить ответ от модели')
  await replies.last().getByRole('button', { name: 'Повторить' }).click()
  await expect(questions).toHaveCount(22)
  await expect(replies.last()).toContainText('Создал раздел «Спорт»')
  const attempts = (await db(pool).select().from(messages)).filter(item => item.text === acceptancePhrases[0])
  expect(attempts.map(item => item.status).sort()).toEqual(['done', 'error'])
  expect(attempts.find(item => item.status === 'done')?.clientId).not.toBe(failedClient)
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
  if (isMobile) await page.getByRole('button', { name: 'Закрыть', exact: true }).click()
  await page.getByRole('button', { name: 'Чтение', exact: true }).click()
  const total = page.getByTestId('chart').filter({ hasText: 'Прочитано' })
  await expect(total.getByText('31', { exact: true })).toBeVisible()
  await openWidgetMenu(page, total, isMobile)
  await page.getByRole('menuitem', { name: 'Показать таблицу', exact: true }).click()
  await expect(total.getByTestId('chart-table')).toContainText('31')
  await openWidgetMenu(page, total, isMobile)
  await page.getByRole('menuitem', { name: 'Показать график', exact: true }).click()
  await expect(total.getByText('31', { exact: true })).toBeVisible()
  await expect(page.getByTestId('chart').filter({ hasText: 'Объём книг' }).locator('canvas')).toBeVisible()
  await expect(page.getByTestId('chart').filter({ hasText: 'Первые книги' }).getByTestId('chart-table')).toContainText('Книга 1')
  const overview = page.getByRole('tab', { name: 'Обзор', exact: true })
  const booksTab = page.getByRole('tab', { name: 'Книги', exact: true })
  await booksTab.click()
  const section = page.getByTestId('section-data')
  const records = section.getByTestId('records')
  const rows = isMobile
    ? records.getByTestId('record')
    : records.getByRole('row').filter({ has: page.getByTestId('record-actions') })
  await expect(rows).toHaveCount(30)
  await records.getByRole('button', { name: 'Загрузить ещё' }).click()
  await expect(rows).toHaveCount(31)
  await expect(records.getByText(/^(?:Записей|Показано):\s*\d/)).toHaveCount(0)
  const sample = rows.filter({ has: page.getByText('Книга 1', { exact: true }) })
  await expect(sample).toBeVisible()
  if (isMobile) {
    const displayed = await Promise.all(['Книга 1', '1', 'И. Бунин', 'Проза', 'Речь', 'Первое издание']
      .map(value => sample.getByText(value, { exact: true }).isVisible()))
    expect(displayed.filter(Boolean).length).toBeLessThanOrEqual(3)
  }
  else {
    await expect(records.getByRole('columnheader')).toHaveCount(5)
    await expect(records.getByRole('columnheader', { name: 'Полка', exact: true })).toHaveCount(0)
    await expect(records.getByRole('columnheader', { name: 'Цена', exact: true })).toHaveCount(0)
  }
  await expect(records.getByLabel('Сортировка', { exact: true })).toHaveCount(0)
  async function sortPages(arrow: '↑' | '↓') {
    if (isMobile) {
      await page.getByRole('button', { name: 'Настройки', exact: true }).tap()
      await page.getByRole('menuitem', { name: 'Сортировка', exact: true }).tap()
      await page.getByRole('menuitem', { name: 'Страниц ' + arrow, exact: true }).tap()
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
  const query = {
    collectionId,
    select: [{ key: 'price', field: { fieldId: refs.price } }, { key: 'shelf', field: { fieldId: refs.shelfLink } }],
    filters: [{ field: { fieldId: refs.title }, op: 'eq', value: 'Сборник рассказов' }],
  }
  expect((await runQuery(query, { pool })).rows).toMatchObject([{
    price: { amount: '9007199254740993.19', currency: 'RUB' }, shelf: { id: refs.shelf, label: 'Кабинет' },
  }])
  await booksTab.click()
  await created.click()
  await expect(form.getByLabel('Название', { exact: true })).toHaveValue('Сборник рассказов')
  await expect(form.getByLabel('Страниц', { exact: true })).toHaveValue('120')
  await expect(form.getByLabel('Цена', { exact: true })).toHaveValue('9007199254740993.19')
  await expect(form.getByText('Кабинет', { exact: true })).toBeVisible()
  await form.getByRole('button', { name: 'Удалить запись', exact: true }).click()
  await form.getByRole('button', { name: 'Удалить', exact: true }).click()
  await expect(form).toBeHidden()
  await expect(created).toHaveCount(0)
  await overview.click()
  await expect(total.getByText('31', { exact: true })).toBeVisible()
  expect((await runQuery(query, { pool })).rows).toHaveLength(0)
  await page.getByRole('button', { name: 'Настройки', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Выйти', exact: true }).click()
  await expect(password).toBeVisible()
  expect((await page.request.get(app.origin + '/api/messages', { params: { chatId } })).status()).toBe(401)
  expect(errors).toEqual([])
})
