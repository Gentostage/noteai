import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import type { MessageItem, TurnOutcome } from '../shared/chat'
import { formatCell } from '../shared/format'
import { createChat } from '../server/assistant/chat'
import { messagePage } from '../server/assistant/feed'
import { db } from '../server/db'
import { messages, type ChatStep } from '../server/db/schema'
import { applyPlan, changeRule, removeChart, saveChart, undoMessage } from '../server/engine'
import { useTestChat, useTestDatabase } from './database'

const pool = useTestDatabase()
const chatId = useTestChat(pool)
const timeZone = 'Europe/Moscow'
const context = (messageId?: string) => ({ pool, clientId: randomUUID(), source: 'Тест истории', messageId, timeZone })

async function addTurn(userText: string, reply = 'Готово', steps: ChatStep[] = []) {
  return db(pool).transaction(async (tx) => {
    const [user] = await tx.insert(messages).values({
      chatId,
      role: 'user', text: userText, clientId: randomUUID(), status: 'done',
    }).returning({ id: messages.id })
    const messageId = user!.id
    await tx.insert(messages).values({ chatId, role: 'assistant', replyTo: messageId, text: reply, status: 'done', steps })
    return messageId
  })
}

async function replyFor(messageId: string, threadId: string = chatId): Promise<MessageItem> {
  const { items } = await messagePage(pool, { chatId: threadId, limit: 50 }, timeZone)
  const reply = items.find(item => item.replyTo === messageId)
  expect(reply).toBeDefined()
  return reply!
}

async function outcomeFor(messageId: string, threadId?: string): Promise<TurnOutcome> {
  const { outcome } = await replyFor(messageId, threadId)
  expect(outcome).toBeDefined()
  expect(JSON.stringify(outcome)).not.toMatch(/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|schemaVersion|expectedVersion|\bversion\b|\bapplyPlan\b|\bcreateRecord\b|\bupdateRecord\b/i)
  return outcome!
}

const detailText = ({ details }: TurnOutcome) => details.map(({ label, value }) => `${label} ${value ?? ''}`).join('\n')
const formatMoney = (amount: string) => formatCell({ amount, currency: 'RUB' }, { type: 'money', unit: null }, timeZone)

async function orders(name: string) {
  const { refs } = await applyPlan([
    { op: 'createSection', name, ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Заказы', ref: 'orders' },
    { op: 'addField', collectionId: '$orders', name: 'Изделие', type: 'text', ref: 'title' },
    { op: 'setTitleField', collectionId: '$orders', fieldId: '$title' },
    { op: 'addField', collectionId: '$orders', name: 'Стоимость', type: 'money', ref: 'cost' },
  ], context())
  return refs
}

it('показывает в списке три добавленных записи с названиями и суммами', async () => {
  const refs = await orders('Партия посуды')
  const entries = [['Чайник', '1250.50'], ['Тарелка', '800'], ['Пиала', '399.90']] as const
  const messageId = await addTurn('Добавь три заказа')
  await applyPlan(entries.map(([name, amount]) => ({
    op: 'createRecord', collectionId: refs.orders,
    values: { [refs.title!]: name, [refs.cost!]: { amount, currency: 'RUB' } },
  })), context(messageId))

  const outcome = await outcomeFor(messageId)
  expect(outcome.label).toBe('Добавлено 3 записи')
  for (const [name, amount] of entries) {
    expect(outcome.details).toContainEqual({ label: expect.stringContaining(name), value: expect.stringContaining(formatMoney(amount)) })
  }
})

it('показывает значения до и после правки и сохраняет названия на момент изменения', async () => {
  const base = await orders('Обжиг')
  const { refs } = await applyPlan([
    { op: 'createCollection', sectionId: base.section, name: 'Мастерские', ref: 'studios' },
    { op: 'addField', collectionId: '$studios', name: 'Название', type: 'text', ref: 'studioName' },
    { op: 'setTitleField', collectionId: '$studios', fieldId: '$studioName' },
    { op: 'createRecord', collectionId: '$studios', values: { $studioName: 'Круг' }, ref: 'wheel' },
    { op: 'createRecord', collectionId: '$studios', values: { $studioName: 'Глазурь' }, ref: 'glaze' },
    { op: 'addField', collectionId: base.orders, name: 'Мастерская', type: 'link', targetCollectionId: '$studios', ref: 'studio' },
    { op: 'addField', collectionId: base.orders, name: 'Статус', type: 'choice', ref: 'status' },
    { op: 'addOption', fieldId: '$status', name: 'Принят', ref: 'accepted' },
    { op: 'addOption', fieldId: '$status', name: 'Готов', ref: 'ready' },
    { op: 'addField', collectionId: base.orders, name: 'Вес', type: 'decimal', unit: 'кг', ref: 'weight' },
    { op: 'addField', collectionId: base.orders, name: 'Дата выдачи', type: 'date', ref: 'day' },
    { op: 'addField', collectionId: base.orders, name: 'Начало обжига', type: 'datetime', ref: 'start' },
    { op: 'createRecord', collectionId: base.orders, ref: 'record', values: {
      [base.title!]: 'Кувшин', [base.cost!]: { amount: '1200', currency: 'RUB' },
      $studio: '$wheel', $status: '$accepted', $weight: '0', $day: '2024-06-07', $start: '2024-06-07T18:20:00Z',
    } },
  ], context())
  const messageId = await addTurn('Исправь заказ кувшина')
  await applyPlan([{
    op: 'updateRecord', collectionId: base.orders, recordId: refs.record, values: {
      [base.cost!]: { amount: '1390.50', currency: 'RUB' }, [refs.studio!]: refs.glaze, [refs.status!]: refs.ready,
      [refs.weight!]: '1.25', [refs.day!]: '2024-06-09', [refs.start!]: '2024-06-08T22:15:00Z',
    },
  }], context(messageId))

  const first = await outcomeFor(messageId)
  expect(first.label).toBe('Изменена 1 запись')
  expect(detailText(first)).toContain('Кувшин')
  const weight = (value: string) => formatCell(value, { type: 'decimal', unit: 'кг' }, timeZone)
  const date = (value: string) => formatCell(value, { type: 'date', unit: null }, timeZone)
  const instant = (value: string) => formatCell(value, { type: 'datetime', unit: null }, timeZone)
  for (const [column, before, after] of [
    ['Стоимость', formatMoney('1200'), formatMoney('1390.50')],
    ['Мастерская', 'Круг', 'Глазурь'],
    ['Статус', 'Принят', 'Готов'],
    ['Вес', weight('0'), weight('1.25')],
    ['Дата выдачи', date('2024-06-07'), date('2024-06-09')],
    ['Начало обжига', instant('2024-06-07T18:20:00Z'), instant('2024-06-08T22:15:00Z')],
  ] as const) {
    expect(first.details).toContainEqual({
      label: expect.stringContaining(column), value: expect.stringContaining(`${before} → ${after}`),
    })
  }

  await applyPlan([
    { op: 'renameCollection', collectionId: base.orders, name: 'Поставки' },
    { op: 'renameField', fieldId: refs.weight, name: 'Масса' },
    { op: 'renameOption', optionId: refs.ready, name: 'Завершён' },
    { op: 'updateRecord', collectionId: base.orders, recordId: refs.record, values: { [base.title!]: 'Графин', [refs.studio!]: null } },
    { op: 'updateRecord', collectionId: refs.studios, recordId: refs.glaze, values: { [refs.studioName!]: 'Эмаль' } },
    { op: 'deleteRecord', collectionId: refs.studios, recordId: refs.glaze },
  ], context())

  expect(await outcomeFor(messageId)).toEqual(first)
})

it('считает удаление записи отдельно и оставляет её название в деталях', async () => {
  const refs = await orders('Списание')
  const { refs: created } = await applyPlan([{
    op: 'createRecord', collectionId: refs.orders, ref: 'vase', values: { [refs.title!]: 'Треснувшая ваза' },
  }], context())
  const messageId = await addTurn('Удали заказ вазы')
  await applyPlan([{ op: 'deleteRecord', collectionId: refs.orders, recordId: created.vase }], context(messageId))

  const outcome = await outcomeFor(messageId)
  expect(outcome.label).toMatch(/удален[ао]? 1 запись|удалён[ао]? 1 запись/i)
  expect(detailText(outcome)).toContain('Треснувшая ваза')
})

it('в смешанном ходе считает каждую категорию с подходящим склонением', async () => {
  const messageId = await addTurn('Создай раздел и таблицу, занеси два изделия')
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Керамика', ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Изделия', ref: 'pieces' },
    { op: 'addField', collectionId: '$pieces', name: 'Название', type: 'text', ref: 'name' },
    { op: 'createRecord', collectionId: '$pieces', values: { $name: 'Блюдо' } },
    { op: 'createRecord', collectionId: '$pieces', values: { $name: 'Кружка' } },
  ], context(messageId))

  const outcome = await outcomeFor(messageId)
  expect(outcome.label).toBe('Добавлены 1 раздел, 1 таблица, 1 столбец, 2 записи')
  for (const name of ['Керамика', 'Изделия', 'Название']) expect(detailText(outcome)).toContain(name)

  const edit = await addTurn('Переименуй раздел и таблицу, добавь столбец')
  await applyPlan([
    { op: 'renameSection', sectionId: refs.section, name: 'Гончарное дело' },
    { op: 'renameCollection', collectionId: refs.pieces, name: 'Посуда' },
    { op: 'addField', collectionId: refs.pieces, name: 'Цвет', type: 'text' },
  ], context(edit))
  expect((await outcomeFor(edit)).label).toBe('Изменены 1 раздел, 1 таблица · Добавлен 1 столбец')
})

it('показывает в журнале включение и снятие обязательности по названию столбца', async () => {
  const refs = await orders('Подписи')
  for (const required of [true, false]) {
    const message = await addTurn('Измени требования к заполнению')
    await applyPlan([{ op: 'setFieldRequired', fieldId: refs.title, required }], context(message))
    const outcome = await outcomeFor(message)
    expect(outcome.label).toBe('Изменён 1 столбец')
    expect(detailText(outcome)).toContain(required ? '«Изделие» обязательным' : '«Изделие» необязательным')
  }
})

it('различает добавление, переименование и перенос столбца в архив', async () => {
  const refs = await orders('Упаковка')
  const add = await addTurn('Добавь столбец для этикеток')
  const { refs: added } = await applyPlan([{
    op: 'addField', collectionId: refs.orders, type: 'text', name: 'Этикетка', ref: 'tag',
  }], context(add))
  const rename = await addTurn('Назови столбец Маркировка')
  await applyPlan([{ op: 'renameField', fieldId: added.tag, name: 'Маркировка' }], context(rename))
  const archive = await addTurn('Перенеси маркировку в архив')
  await applyPlan([{ op: 'archiveField', fieldId: added.tag }], context(archive))

  const created = await outcomeFor(add)
  expect(created.label).toBe('Добавлен 1 столбец')
  expect(detailText(created)).toContain('Этикетка')
  const renamed = await outcomeFor(rename)
  expect(renamed.label).toMatch(/(?:измен[её]н|переименован) 1 столбец/i)
  expect(detailText(renamed)).toContain('Этикетка')
  expect(detailText(renamed)).toContain('Маркировка')
  const archived = await outcomeFor(archive)
  expect(archived.label).toMatch(/архив/i)
  expect(detailText(archived)).toContain('Маркировка')
})

it('показывает, какие записи связаны и между какими записями убрана связь', async () => {
  const refs = await orders('Выставка')
  const { refs: exhibit } = await applyPlan([
    { op: 'createCollection', sectionId: refs.section, name: 'Стенды', ref: 'stands' },
    { op: 'addField', collectionId: '$stands', name: 'Название', type: 'text', ref: 'standName' },
    { op: 'setTitleField', collectionId: '$stands', fieldId: '$standName' },
    { op: 'createRecord', collectionId: '$stands', values: { $standName: 'Северный стенд' }, ref: 'stand' },
    { op: 'createRecord', collectionId: refs.orders, values: { [refs.title!]: 'Синий сервиз' }, ref: 'set' },
    { op: 'createRelation', sourceCollectionId: refs.orders, targetCollectionId: '$stands', name: 'Размещение', ref: 'display' },
  ], context())
  const pair = { relationId: exhibit.display, sourceId: exhibit.set, targetId: exhibit.stand }
  const link = await addTurn('Отнеси синий сервиз к северному стенду')
  await applyPlan([{ op: 'linkRecords', ...pair }], context(link))
  const unlink = await addTurn('Убери связь с северным стендом')
  await applyPlan([{ op: 'unlinkRecords', ...pair }], context(unlink))

  const linked = await outcomeFor(link)
  expect(linked.label).toMatch(/(?:добавлена|создана) 1 связь/i)
  const unlinked = await outcomeFor(unlink)
  expect(unlinked.label).toMatch(/(?:удалена|убрана) 1 связь/i)
  for (const outcome of [linked, unlinked]) {
    for (const name of ['Синий сервиз', 'Северный стенд', 'Размещение']) expect(detailText(outcome)).toContain(name)
  }
})

it('считает сохранение и удаление графика и показывает его заголовок', async () => {
  const refs = await orders('Отчётность')
  const chartTitle = 'Число заказов на обжиг'
  const save = await addTurn('Сохрани график заказов')
  const { refs: chart } = await saveChart({
    sectionId: refs.section, type: 'number', title: chartTitle,
    query: { collectionId: refs.orders, aggregates: [{ key: 'total', op: 'count' }] },
  }, context(save))
  const remove = await addTurn('Удали график заказов')
  await removeChart({ chartId: chart.chart }, context(remove))

  const saved = await outcomeFor(save)
  expect(saved.label).toMatch(/(?:добавлен|сохран[её]н|создан) 1 график/i)
  expect(detailText(saved)).toContain(chartTitle)
  const removed = await outcomeFor(remove)
  expect(removed.label).toMatch(/(?:удал[её]н|убран) 1 график/i)
  expect(detailText(removed)).toContain(chartTitle)
})

it('отличает запоминание правила от правки данных и показывает текст правила', async () => {
  const text = 'Заказ без указанной мастерской оставляй без мастерской'
  const remember = await addTurn('Запомни правило о мастерской')
  const { refs } = await changeRule({ text }, context(remember))
  const forget = await addTurn('Забудь правило о мастерской')
  await changeRule({ ruleId: refs.rule }, context(forget))

  const remembered = await outcomeFor(remember)
  expect(remembered.label).toBe('Добавлена 1 запись в памяти')
  expect(detailText(remembered)).toContain(text)
  const forgotten = await outcomeFor(forget)
  expect(forgotten.label).toBe('Удалена 1 запись в памяти')
  expect(forgotten.label).toMatch(/забыл|удал|архив/i)
  expect(detailText(forgotten)).toContain(text)
})

it.each([
  [1, '1 запись в памяти'],
  [2, '2 записи в памяти'],
  [5, '5 записей в памяти'],
] as const)('отдельно считает строку таблицы и записи в памяти (%s)', async (count, label) => {
  const sectionName = `Смешанный итог ${count}`
  const refs = await orders(sectionName)
  const messageId = await addTurn('Добавь запись в таблицу и сохрани правила в памяти')
  await applyPlan([
    { op: 'createRecord', collectionId: refs.orders, values: { [refs.title!]: 'Строка таблицы' } },
    ...Array.from({ length: count }, (_, i) => ({
      op: 'rememberRule', sectionId: refs.section, title: `Правило ${i + 1}`, text: `Текст ${i + 1}`,
    })),
  ], context(messageId))

  const outcome = await outcomeFor(messageId)
  expect(outcome.label).toBe(`Добавлены 1 запись, ${label}`)
  expect(outcome.details).toHaveLength(count + 1)
  expect(outcome.details).toContainEqual({ label: 'Строка таблицы' })
  for (let i = 1; i <= count; i++) {
    expect(outcome.details).toContainEqual({ label: `Добавил запись в памяти «Правило ${i}» · ${sectionName}`, value: `Текст ${i}` })
  }
})

it('показывает новые подписи старых шагов и сохраняет тексты и названия из истории', async () => {
  const phrase = 'Запиши заметку'
  const replyText = 'Сохранил заметку.'
  const title = 'Заметка'
  const text = 'Текст заметки'
  const steps = [
    { name: 'searchNotes', ok: true, label: 'Проверил заметки', result: {} },
    { name: 'readNote', ok: true, label: 'Прочитал заметку', result: {} },
    { name: 'saveNote', ok: true, label: 'Сохранил заметку', result: {} },
    { name: 'applyPlan', ok: true, label: `Добавил заметку «${title}» · Профиль ${text}`, result: {} },
  ]
  const messageId = await addTurn(phrase, replyText, steps)
  await changeRule({ title, text }, context(messageId))

  const { items } = await messagePage(pool, { chatId, limit: 1 }, timeZone)
  expect(items).toMatchObject([{
    id: messageId, role: 'user', text: phrase,
  }, {
    role: 'assistant', text: replyText,
    steps: [
      { ok: true, label: 'Проверил память' },
      { ok: true, label: 'Прочитал запись в памяти' },
      { ok: true, label: 'Сохранил запись в памяти' },
      { ok: true, label: `Добавил запись в памяти «${title}» · Профиль ${text}` },
    ],
    outcome: { details: [{ label: `Добавил запись в памяти «${title}» · Профиль`, value: text }] },
  }])
})

it('отображает отсутствие изменений при незаписанном плане несмотря на текст ответа и шаг', async () => {
  const messageId = await addTurn('Какие мастерские открыты?', 'Добавил 3 записи', [{
    name: 'applyPlan', ok: true, label: 'Добавил 3 записи', result: { groupId: randomUUID() },
  }])
  await expect(applyPlan([
    { op: 'createSection', name: 'Раздел из незаписанного плана' },
    { op: 'createCollection', sectionId: '$missing', name: 'Таблица из незаписанного плана' },
  ], context(messageId))).rejects.toMatchObject({ code: 'NOT_FOUND' })

  const { items } = await messagePage(pool, { limit: 1 }, timeZone)
  const question = items.find(item => item.id === messageId)
  expect(question).toMatchObject({ role: 'user', text: 'Какие мастерские открыты?' })
  expect(question?.outcome).toBeUndefined()
  expect(await outcomeFor(messageId)).toMatchObject({ label: 'Ничего не изменено', details: [] })
})

it('показывает применённую запись в итоге хода с последующей ошибкой модели', async () => {
  const refs = await orders('Повторный обжиг')
  const chat = createChat({
    pool, timeZone,
    provider: {
      start: () => ({
        async step({ results }) {
          if (results.length) throw new Error('Внутренняя ошибка после выполнения команды')
          return { calls: [{ id: 'apply', name: 'applyPlan', arguments: JSON.stringify({ commands: [{
            op: 'createRecord', collectionId: refs.orders, values: { [refs.title!]: 'Подсвечник' },
          }] }) }] }
        },
      }),
    },
  })
  try {
    const { id, chatId } = await chat.send({ clientId: randomUUID(), text: 'Запиши заказ подсвечника', sectionId: refs.section })
    await chat.idle()
    expect(await replyFor(id, chatId)).toMatchObject({ status: 'error', undo: 'available' })
    const outcome = await outcomeFor(id, chatId)
    expect(outcome.label).toBe('Добавлена 1 запись')
    expect(detailText(outcome)).toContain('Подсвечник')
  }
  finally {
    await chat.close()
  }
})

it('сообщает об отмене на исходном ходе', async () => {
  const refs = await orders('Пробная партия')
  const messageId = await addTurn('Запиши пробный заказ')
  await applyPlan([{
    op: 'createRecord', collectionId: refs.orders, values: { [refs.title!]: 'Пробная чашка' },
  }], context(messageId))
  expect((await outcomeFor(messageId)).label).toBe('Добавлена 1 запись')

  await undoMessage(messageId, context())

  expect((await outcomeFor(messageId)).label).toBe('Отменено')
  expect((await replyFor(messageId)).undo).toBe('undone')
})
