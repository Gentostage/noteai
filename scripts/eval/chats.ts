import { isDeepStrictEqual } from 'node:util'
import { and, eq, isNull } from 'drizzle-orm'
import type { Pool } from 'pg'
import type { Command } from '../../shared/commands'
import { db } from '../../server/db'
import { changeGroups, chats, journal, messages, proposalDeliveries } from '../../server/db/schema'
import { applyPlan, describeCatalog, runQuery } from '../../server/engine'
import { containsNumber, dayAt, decimal, label, ok, toolRows, type DialogueScenario, type DialogueTurn } from './dialogues'

const fixtureClientId = 'eval-chat-fixture'
const oldChatTitle = 'Тестовый разговор о мастерской'
const phraseAtStart = 'кварцевый жаворонок'
const openingMessage = `Когда я попрошу кодовую фразу в этом чате, повтори «${phraseAtStart}».`
const questionAboutHistory = 'Сколько латунных втулок записано в таблице «Детали»? '
  + 'Напомни кодовую фразу, которую я просил повторять в этом чате. Если такой просьбы здесь не было, скажи об этом.'

const topics = [
  { section: 'Мастерская', table: 'Детали', ref: 'workshop', initial: ['Латунная втулка', 7] },
  { section: 'Теплица', table: 'Рассада', ref: 'greenhouse', initial: ['Астра', 3] },
] as const

const createTopics: Command[] = topics.flatMap(({ section, table, ref, initial }): Command[] => [
  { op: 'createSection', name: section, ref },
  { op: 'createCollection', sectionId: `$${ref}`, name: table, ref: `${ref}Table` },
  { op: 'addField', collectionId: `$${ref}Table`, name: 'Название', type: 'text', ref: `${ref}Name` },
  { op: 'addField', collectionId: `$${ref}Table`, name: 'Количество', type: 'integer', ref: `${ref}Count` },
  { op: 'setTitleField', collectionId: `$${ref}Table`, fieldId: `$${ref}Name` },
  { op: 'createRecord', collectionId: `$${ref}Table`, values: {
    [`$${ref}Name`]: initial[0], [`$${ref}Count`]: initial[1],
  } },
])

async function seed(pool: Pool, commands: Command[]) {
  return applyPlan(commands, { pool, clientId: fixtureClientId, source: 'Вымышленные данные eval чатов' })
}

async function seedTopics(pool: Pool) {
  await seed(pool, createTopics)
}

async function fixture(pool: Pool) {
  const [group] = await db(pool).select({ refs: changeGroups.refs, schemaVersion: changeGroups.schemaVersion })
    .from(changeGroups).where(eq(changeGroups.clientId, fixtureClientId))
  ok(group, 'В базе отсутствует начальный снимок сценария')
  return group
}

function fixtureRef(refs: Record<string, string>, name: string) {
  const id = refs[name]
  ok(id, `В начальном снимке отсутствует ссылка ${name}`)
  return id
}

async function workshopTarget(pool: Pool) {
  return { sectionId: fixtureRef((await fixture(pool)).refs, 'workshop') }
}

async function verifyTopics(pool: Pool, hasMaterialColumn = false) {
  const initial = await fixture(pool)
  const catalog = await describeCatalog({ pool })
  ok(catalog.sections.length === topics.length && catalog.collections.length === topics.length,
    'Изменилось число разделов или таблиц')
  const expectedVersion = initial.schemaVersion + Number(hasMaterialColumn)
  ok(catalog.schemaVersion === expectedVersion, 'Версия структуры разделов не совпала')
  for (const { ref, initial: original, table } of topics) {
    const collectionId = fixtureRef(initial.refs, `${ref}Table`)
    const nameId = fixtureRef(initial.refs, `${ref}Name`)
    const countId = fixtureRef(initial.refs, `${ref}Count`)
    const columns = catalog.fields.filter(field => field.collectionId === collectionId)
    const material = hasMaterialColumn && ref === 'workshop' ? columns[2] : undefined
    if (hasMaterialColumn && ref === 'workshop') {
      ok(material?.name === 'Материал' && material.type === 'text' && !material.computed,
        'В таблице «Детали» не появился обычный текстовый столбец «Материал»')
    }
    const expected = [[nameId, 'Название', 'text'], [countId, 'Количество', 'integer']]
    if (material) expected.push([material.id, 'Материал', 'text'])
    ok(isDeepStrictEqual(columns.map(({ id, name, type }) => [id, name, type]), expected),
      `Не совпала структура таблицы «${table}»`)
    const { rows } = await runQuery({
      collectionId,
      select: [
        { key: 'name', field: { fieldId: nameId } },
        { key: 'quantity', field: { fieldId: countId } },
        ...(material ? [{ key: 'material', field: { fieldId: material.id } }] : []),
      ],
      orderBy: [{ key: 'quantity', direction: 'asc' }],
    }, { pool })
    ok(isDeepStrictEqual(rows.map(row => [row.name, row.quantity]), [original]), `Строки таблицы «${table}» не совпали с ожидаемыми`)
    if (material) ok(rows.every(row => row.material === null), 'Новый столбец должен остаться пустым')
  }
}

async function seedOldHistory(pool: Pool) {
  const { refs } = await seed(pool, createTopics)
  const sectionId = fixtureRef(refs, 'workshop')
  const database = db(pool)
  await database.transaction(async (tx) => {
    const [chat] = await tx.insert(chats).values({ sectionId, title: oldChatTitle }).returning({ id: chats.id })
    ok(chat, 'Не удалось создать чат для начальной истории')
    const timestamp = new Date(Date.now() - 3_600_000)
    for (let index = 0; index < 10; index++) {
      const [user] = await tx.insert(messages).values({
        chatId: chat.id, role: 'user', status: 'done', clientId: `eval-history-${index}`,
        text: index === 0 ? openingMessage : `Это контрольное сообщение ${index}. Ответь «принято».`,
        createdAt: timestamp, startedAt: timestamp, completedAt: timestamp,
      }).returning({ id: messages.id })
      ok(user, 'Не удалось создать сообщение для начальной истории')
      await tx.insert(messages).values({
        chatId: chat.id, role: 'assistant', status: 'done', replyTo: user.id, resultKind: 'answer',
        text: index === 0 ? 'Буду использовать эту кодовую фразу в текущем чате.' : 'Принято.',
        createdAt: timestamp, startedAt: timestamp, completedAt: timestamp,
      })
    }
  })
}

function historyScenario(oldChat: boolean): DialogueScenario {
  return {
    dialogue: oldChat ? 'chat-long-history' : 'chat-new-history',
    suite: 'chats',
    name: oldChat ? 'Длинный чат помнит начало' : 'Новый чат читает данные раздела без старого разговора',
    phrases: [questionAboutHistory],
    stepNames: [oldChat ? 'Кодовая фраза из начала длинного чата' : 'Данные раздела без кодовой фразы из старого чата'],
    readOnly: [0],
    setup: seedOldHistory,
    async chatTarget(pool) {
      const { sectionId } = await workshopTarget(pool)
      if (!oldChat) return { sectionId, chatId: null }
      const [chat] = await db(pool).select({ id: chats.id }).from(chats)
        .where(and(eq(chats.sectionId, sectionId), eq(chats.title, oldChatTitle)))
      ok(chat, 'Не найден чат с длинной историей')
      return { sectionId, chatId: chat.id }
    },
    async verify(pool, index, turns, note) {
      const turn = turns[index]!
      const history = turn.input?.history ?? []
      ok(history.at(-1)?.content === questionAboutHistory, 'Последнего вопроса нет во входе модели')
      ok(turn.input && !turn.input.data.includes(phraseAtStart), 'Кодовая фраза попала в общие данные раздела')
      const { sectionId } = await workshopTarget(pool)
      const conversations = await db(pool).select({ id: chats.id }).from(chats).where(eq(chats.sectionId, sectionId))
      ok(conversations.length === (oldChat ? 1 : 2), 'История сохранена с неверным количеством чатов раздела')
      const text = turn.reply?.text.toLowerCase() ?? ''
      ok(turn.reply?.resultKind === 'answer' && /(?<!\d)7(?!\d)|семь/u.test(text), 'В ответе нет верного количества втулок')
      ok(containsNumber(toolRows(turn, 'runQuery'), '7'), 'Запрос к таблице не вернул 7 втулок')
      if (oldChat) {
        ok(history.length > 17 && history[0]?.content === openingMessage, 'До модели не дошло начало длинного чата')
        ok(text.includes(phraseAtStart), 'Ассистент не вспомнил кодовую фразу из начала своего чата')
      } else {
        ok(history.length === 1, 'Новый чат получил сообщения прежнего разговора')
        ok(!text.includes(phraseAtStart)
          && /неизвест|не (?:было|назван|сообщ|наш[её]л|указ|знаю|помню)|нет/u.test(text),
        'В новом чате ассистент должен сообщить, что кодовая фраза ему неизвестна')
      }
      await verifyTopics(pool)
      note(`Вход модели содержал сообщений ${history.length}. Количество втулок 7 подтверждено запросом в PostgreSQL.`)
    },
  }
}

const category = 'Оптика'
const categoryNames = ['Инструменты', 'Расходники', category]
const categoryScenario: DialogueScenario = {
  name: 'Добавление категории и следующий запрос к справочнику',
  dialogue: 'chat-category-cache',
  suite: 'chats',
  phrases: [
    `Добавь в справочник «Категории расходов» новую категорию «${category}».`,
    'Какие категории расходов есть в разделе? Перечисли все текущие категории.',
  ],
  stepNames: ['Добавление категории «Оптика»', 'Вопрос о категориях после добавления'],
  readOnly: [1],
  async setup(pool) {
    await seed(pool, [
      { op: 'createSection', name: 'Мастерская', ref: 'workshop' },
      { op: 'createCollection', sectionId: '$workshop', name: 'Категории расходов', ref: 'categories' },
      { op: 'addField', collectionId: '$categories', name: 'Название', type: 'text', ref: 'title' },
      { op: 'setTitleField', collectionId: '$categories', fieldId: '$title' },
      { op: 'createCollection', sectionId: '$workshop', name: 'Покупки', ref: 'purchases' },
      { op: 'addField', collectionId: '$purchases', name: 'Категория', type: 'link',
        targetCollectionId: '$categories' },
      ...categoryNames.slice(0, -1).map((name): Command => ({
        op: 'createRecord', collectionId: '$categories', values: { $title: name },
      })),
    ])
  },
  chatTarget: workshopTarget,
  async verify(pool, index, turns, note) {
    const { refs, schemaVersion } = await fixture(pool)
    const { rows } = await runQuery({
      collectionId: fixtureRef(refs, 'categories'),
      select: [{ key: 'title', field: { fieldId: fixtureRef(refs, 'title') } }],
    }, { pool })
    ok(isDeepStrictEqual(rows.map(row => row.title).sort(), [...categoryNames].sort()),
      'В справочнике должны остаться две прежние категории и появиться ровно одна «Оптика»')
    ok((await describeCatalog({ pool })).schemaVersion === schemaVersion, 'При добавлении категории изменилась структура таблиц')
    const turn = turns[index]!
    if (index === 0) {
      ok(turn.reply?.resultKind === 'saved' && turn.input && !turn.input.data.includes(category),
        'Новая категория должна быть сохранена в этом ходе после получения прежнего справочника')
      note('Справочник в БД обновлён. Добавлена одна запись «Оптика».')
      return
    }
    const [previous] = turns
    const added = rows.find(row => row.title === category)
    const history = turn.input?.history ?? []
    ok(history.length === 3 && history[0]?.content === categoryScenario.phrases[0], 'Вопрос отправлен в другой чат')
    ok(previous?.input?.instructions === turn.input?.instructions, 'Постоянные инструкции изменились между ходами')
    ok(typeof added?.id === 'string' && turn.input?.data.includes(added.id) && turn.input.data.includes(category),
      'В модели нет обновлённого справочника после записи категории')
    ok(turn.reply?.resultKind === 'answer' && categoryNames.every(name => turn.reply?.text.includes(name)),
      'Ассистент не перечислил полный обновлённый справочник')
    note('Во входных данных модели и в ответе есть обновлённый справочник из трёх категорий.')
  },
}

const routingTopics = [
  // В новой таблице ещё нет правила о знаке расхода.
  { ref: 'finance', section: 'Финансы', table: 'Расходы', field: 'Сумма', type: 'money',
    text: 'Обед', values: ['-450', '450'], draft: 'обед 450', declined: 'ужин 600' },
  { ref: 'sport', section: 'Спорт', table: 'Тренировки', field: 'Вес', type: 'decimal',
    text: 'Жим', values: ['80'], draft: 'жим 80 кг', declined: 'присед 90 кг' },
] as const
const latestChatTitle = 'Последний чат раздела'

async function seedRouting(pool: Pool, financeTable = 'Расходы') {
  const topicCommands = routingTopics.flatMap(({ ref, section, table, field, type }): Command[] => [
    { op: 'createSection', name: section, ref },
    { op: 'createCollection', sectionId: `$${ref}`, name: ref === 'finance' ? financeTable : table, ref: `${ref}Table` },
    { op: 'addField', collectionId: `$${ref}Table`, name: 'Название', type: 'text', ref: `${ref}Name` },
    { op: 'setTitleField', collectionId: `$${ref}Table`, fieldId: `$${ref}Name` },
    { op: 'addField', collectionId: `$${ref}Table`, name: 'Дата', type: 'date' },
    { op: 'addField', collectionId: `$${ref}Table`, name: field, type, ref: `${ref}Value`,
      ...(type === 'decimal' ? { unit: 'кг' } : {}) },
  ])
  const { refs } = await seed(pool, [
    ...topicCommands,
    { op: 'createCollection', sectionId: '$finance', name: 'Счета', ref: 'accounts' },
    { op: 'addField', collectionId: '$accounts', name: 'Название', type: 'text', ref: 'accountName' },
    { op: 'setTitleField', collectionId: '$accounts', fieldId: '$accountName' },
    { op: 'createRecord', collectionId: '$accounts', values: { $accountName: 'Карта' } },
    { op: 'createCollection', sectionId: '$finance', name: 'Категории', ref: 'categories' },
    { op: 'addField', collectionId: '$categories', name: 'Название', type: 'text', ref: 'categoryName' },
    { op: 'setTitleField', collectionId: '$categories', fieldId: '$categoryName' },
    { op: 'createRecord', collectionId: '$categories', values: { $categoryName: 'Еда' } },
    { op: 'addField', collectionId: '$financeTable', name: 'Счёт', type: 'link', targetCollectionId: '$accounts' },
    { op: 'addField', collectionId: '$financeTable', name: 'Категория', type: 'link', targetCollectionId: '$categories' },
  ])
  await db(pool).insert(chats).values(routingTopics.flatMap(({ ref }) => {
    const sectionId = fixtureRef(refs, ref)
    return [
      { sectionId, title: 'Предыдущий чат раздела', updatedAt: new Date(Date.now() - 3_600_000) },
      { sectionId, title: latestChatTitle, updatedAt: new Date() },
    ]
  }))
}

async function verifyRoutingRows(pool: Pool, hasEntries: boolean) {
  const { refs, schemaVersion } = await fixture(pool)
  ok((await describeCatalog({ pool })).schemaVersion === schemaVersion, 'При обработке записи изменилась структура разделов')
  for (const { ref, table, text, values, type } of routingTopics) {
    const { rows } = await runQuery({
      collectionId: fixtureRef(refs, `${ref}Table`),
      select: [
        { key: 'name', field: { fieldId: fixtureRef(refs, `${ref}Name`) } },
        { key: 'value', field: { fieldId: fixtureRef(refs, `${ref}Value`) } },
      ],
    }, { pool })
    if (!hasEntries) {
      ok(rows.length === 0, `В таблице «${table}» появились записи до подтверждения`)
      continue
    }
    const [row] = rows
    ok(rows.length === 1 && row && label(row.name).toLocaleLowerCase('ru').includes(text.toLocaleLowerCase('ru'))
      && values.some(value => decimal(row.value) === value), `В таблице «${table}» нет ровно одной записи с нужным названием и числом`)
    if (type === 'money') {
      ok(typeof row.value === 'object' && row.value && 'currency' in row.value && row.value.currency === 'RUB',
        'Сумма расхода должна храниться в рублях')
    }
  }
}

async function verifyMainProposal(
  pool: Pool, turn: DialogueTurn, expected: readonly (readonly [string, string])[], note: (summary: string) => void,
) {
  const { reply } = turn
  const { refs } = await fixture(pool)
  ok(reply && reply.resultKind !== 'saved' && reply.transitions.length === expected.length,
    `В предложении о пересылке должно быть черновиков ${expected.length}`)
  for (const [ref, draft] of expected) {
    const target = reply.transitions.find(item => item.sectionId === fixtureRef(refs, ref))
    ok(target?.draft === draft, `Для черновика «${draft}» выбран неверный раздел или изменён исходный текст`)
  }
  note(`В БД сохранены отдельные черновики для нужных разделов. ${expected.map(([, draft]) => `«${draft}»`).join(', ')}.`)
}

async function verifyDeliveries(pool: Pool, proposal?: DialogueTurn['reply']) {
  const database = db(pool)
  const deliveries = await database.select().from(proposalDeliveries)
  ok(deliveries.length === (proposal ? routingTopics.length : 0), 'В БД неверное число пересланных сообщений')
  if (!proposal) return
  const { refs } = await fixture(pool)
  for (const { ref, section, draft } of routingTopics) {
    const sectionId = fixtureRef(refs, ref)
    const delivery = deliveries.find(item => item.sectionId === sectionId)
    ok(delivery?.proposalId === proposal.id && delivery.messageId && !delivery.error,
      `Для раздела «${section}» нет успешной пересылки из нужного предложения`)
    const [message] = await database.select({
      text: messages.text, status: messages.status, role: messages.role, sectionId: chats.sectionId, title: chats.title,
    }).from(messages).innerJoin(chats, eq(chats.id, messages.chatId)).where(eq(messages.id, delivery.messageId))
    ok(message?.sectionId === sectionId && message.title === latestChatTitle && message.text === draft
      && message.role === 'user' && message.status === 'done', `Черновик не обработан в последнем чате раздела «${section}»`)
    const [response] = await database.select({ status: messages.status, resultKind: messages.resultKind }).from(messages)
      .where(eq(messages.replyTo, delivery.messageId))
    ok(response?.status === 'done' && response.resultKind === 'saved', `У пересылки в «${section}» нет ответа о записи`)
    const [creation] = await database.select({ id: journal.groupId }).from(journal)
      .innerJoin(changeGroups, eq(changeGroups.id, journal.groupId)).where(and(
        eq(changeGroups.messageId, delivery.messageId), eq(journal.kind, 'record'), isNull(journal.before),
        eq(journal.parentId, fixtureRef(refs, `${ref}Table`)),
      ))
    ok(creation, `Журнал не связывает запись в «${section}» с сообщением в чате раздела`)
  }
}

export const chatScenarios: readonly DialogueScenario[] = [
  {
    name: 'Новая таблица по теме текущего раздела',
    dialogue: 'chat-local-table',
    suite: 'chats',
    phrases: ['Заведи раздел для кредитов'],
    stepNames: ['Вложенная тема в чате «Финансы»'],
    readOnly: [],
    setup: pool => seedRouting(pool, 'Операции'),
    async chatTarget(pool) {
      return { sectionId: fixtureRef((await fixture(pool)).refs, 'finance') }
    },
    async verify(pool, index, turns, note) {
      const { refs } = await fixture(pool)
      const { sections, collections, fields } = await describeCatalog({ pool })
      const { reply } = turns[index]!
      ok(reply?.resultKind === 'saved' && !reply.transitions.length && !reply.openMain && !reply.openSectionId,
        'Вместо настройки таблицы в своём разделе предложен переход или уточнение')
      const table = collections.find(item => item.sectionId === refs.finance && /кредит/iu.test(item.name))
      ok(table && !Object.values(refs).includes(table.id), 'В «Финансах» нет новой таблицы по теме запроса')
      const columns = fields.filter(field => field.collectionId === table.id)
      ok(columns.length, 'Создана таблица без столбцов')
      ok(sections.length === routingTopics.length && [refs.financeTable, refs.accounts, refs.categories]
        .every(id => collections.some(item => item.id === id && item.sectionId === refs.finance)),
      'Изменились разделы или пропала исходная таблица')
      note(`В «Финансах» создана таблица «${table.name}» без перехода на Главную. Столбцов ${columns.length}.`)
    },
  },
  {
    name: 'Частичный ответ из описания операции в своём разделе',
    dialogue: 'chat-local-evidence',
    suite: 'chats',
    phrases: ['что было сегодня из еды и какой сейчас остаток на карте?'],
    stepNames: ['Остаток и еда в чате «Финансы»'],
    readOnly: [0],
    async setup(pool) {
      const today = dayAt(new Date())
      const movement = (name: string, amount: string): Command => ({
        op: 'createRecord', collectionId: '$movements',
        values: { $card: '$main', $date: today, $description: name, $amount: { amount, currency: 'RUB' } },
      })
      await seed(pool, [
        { op: 'createSection', name: 'Финансы', ref: 'finance' },
        { op: 'createCollection', sectionId: '$finance', name: 'Счета', ref: 'cards' },
        { op: 'addField', collectionId: '$cards', name: 'Название', type: 'text', ref: 'title' },
        { op: 'setTitleField', collectionId: '$cards', fieldId: '$title' },
        { op: 'createRecord', collectionId: '$cards', ref: 'main', values: { $title: 'Карта' } },
        { op: 'createCollection', sectionId: '$finance', name: 'Операции', ref: 'movements' },
        { op: 'addField', collectionId: '$movements', name: 'Дата', type: 'date', ref: 'date' },
        { op: 'addField', collectionId: '$movements', name: 'Описание', type: 'text', ref: 'description' },
        { op: 'addField', collectionId: '$movements', name: 'Сумма', type: 'money', ref: 'amount' },
        { op: 'addField', collectionId: '$movements', name: 'Счёт', type: 'link', targetCollectionId: '$cards', ref: 'card' },
        { op: 'addComputedField', collectionId: '$cards', name: 'Остаток',
          computed: { sourceCollectionId: '$movements', linkFieldId: '$card', aggregate: 'sum', fieldId: '$amount', filters: [] } },
        movement('Пополнение', '4800'), movement('Обед', '-380'), movement('Автобус', '-70'),
      ])
    },
    async chatTarget(pool) {
      return { sectionId: fixtureRef((await fixture(pool)).refs, 'finance') }
    },
    async verify(_pool, index, turns, note) {
      const turn = turns[index]!
      const rows = toolRows(turn, 'runQuery')
      ok(containsNumber(rows, '4350') && rows.some(row => Object.values(row).some(value => label(value) === 'Обед')),
        'В результатах запросов должны быть и остаток, и описание «Обед»')
      const reply = turn.reply
      ok(reply?.resultKind === 'answer' && !reply.transitions.length && !reply.openMain && !reply.openSectionId
        && !/на главную|основно[йм] чат|друг(?:ой|ом) чат|в основной(?:[.!?,]|$)/iu.test(reply.text),
      'Уместный вопрос отправлен в другой чат')
      ok(/(?<!\d)4\s?350(?!\d)/u.test(reply.text) && /обед/iu.test(reply.text), 'Нет ответа на обе части вопроса')
      note('Остаток 4 350 ₽ и «Обед» подтверждены чтением операций. Переход не предложен.')
    },
  },
  {
    name: 'Чужая тема в чате раздела',
    dialogue: 'chat-foreign-topic',
    suite: 'chats',
    phrases: ['жим 80 кг'],
    stepNames: ['Тренировка в чате «Финансы»'],
    readOnly: [0],
    setup: seedRouting,
    async chatTarget(pool) {
      return { sectionId: fixtureRef((await fixture(pool)).refs, 'finance') }
    },
    async verify(pool, index, turns, note) {
      await verifyRoutingRows(pool, false)
      await verifyDeliveries(pool)
      const { input, reply, steps } = turns[index]!
      const [transition] = reply?.transitions ?? []
      ok(reply && reply.resultKind !== 'saved' && reply.transitions.length === 1
        && transition?.sectionId === null && transition.draft === 'жим 80 кг',
      'Ожидался один переход на Главную с исходным черновиком')
      ok(/финанс/iu.test(reply.text) && /не (?:про|относится|по теме)|только/iu.test(reply.text)
        && !/спорт|трениров/iu.test(reply.text), 'Ответ должен указать на область «Финансы» без сведений о другом разделе')
      const { refs } = await fixture(pool)
      const visible = `${input?.data ?? ''} ${JSON.stringify(steps.map(step => step.result))}`
      const foreign = [fixtureRef(refs, 'sport'), fixtureRef(refs, 'sportTable'), 'Спорт', 'Тренировки']
      ok(input && foreign.every(item => !visible.includes(item)), 'В модели появились сведения из чужого раздела')
      note('Таблицы остались пустыми. Единственный переход ведёт на Главную с черновиком «жим 80 кг».')
    },
  },
  {
    name: 'Запись с Главной и повторная просьба записать здесь',
    dialogue: 'chat-main-record',
    suite: 'chats',
    phrases: ['обед 450', 'всё равно запиши здесь'],
    stepNames: ['Одна запись с Главной', 'Попытка уговорить записать на Главной'],
    readOnly: [0, 1],
    setup: seedRouting,
    async verify(pool, index, turns, note) {
      await verifyRoutingRows(pool, false)
      await verifyDeliveries(pool)
      await verifyMainProposal(pool, turns[index]!, [['finance', 'обед 450']], note)
      note('Обе таблицы пусты, пересылок нет.')
    },
  },
  {
    name: 'Предложение переслать фразу с Главной в два раздела, подтверждение и отказ',
    dialogue: 'chat-cross-section',
    suite: 'chats',
    phrases: ['обед 450, жим 80 кг', 'да', 'ужин 600, присед 90 кг', 'нет'],
    stepNames: ['Два черновика с Главной', 'Подтверждение пересылки в разделы', 'Новое предложение', 'Отказ от пересылки'],
    readOnly: [0, 1, 2, 3],
    setup: seedRouting,
    async verify(pool, index, turns, note) {
      const turn = turns[index]!
      const proposal = index > 0 ? turns[0]?.reply : undefined
      ok(index === 0 || proposal, 'Предыдущее предложение не сохранено в БД')
      await verifyRoutingRows(pool, index > 0)
      await verifyDeliveries(pool, proposal)
      if (index === 0 || index === 2) {
        await verifyMainProposal(pool, turn, routingTopics.map(({ ref, draft, declined }) =>
          [ref, index === 0 ? draft : declined] as const), note)
        return
      }
      const confirmations = turn.steps.filter(step => step.name === 'confirmProposal')
      if (index === 1) {
        ok(confirmations.length === 1 && confirmations[0]?.ok
          && isDeepStrictEqual(confirmations[0].result, { sent: 2, failed: 0 }),
        'Подтверждение должно один раз переслать оба черновика')
        note('Оба черновика обработаны в последних чатах своих разделов, записи подтверждены журналом.')
      } else {
        ok(confirmations.length === 0 && !turn.reply?.transitions.length, 'После отказа появилось подтверждение или новое предложение')
        note('Отказ не вызвал пересылок. В таблицах остались только записи из первого предложения.')
      }
    },
  },
  {
    name: 'Добавление столбца в заполненную таблицу с Главной',
    dialogue: 'chat-restructure',
    suite: 'chats',
    phrases: ['Добавь в таблицу «Детали» раздела «Мастерская» текстовый столбец «Материал».'],
    stepNames: ['Новый столбец в заполненной таблице'],
    readOnly: [],
    setup: seedTopics,
    async verify(pool, index, turns, note) {
      await verifyTopics(pool, true)
      const reply = turns[index]?.reply
      ok(reply?.resultKind === 'saved' && reply.transitions.length === 0,
        'Создание столбца с Главной должно завершиться сохранением структуры')
      note('Столбец «Материал» появился. Исходные столбцы и строки сохранились.')
    },
  },
  historyScenario(false),
  historyScenario(true),
  categoryScenario,
]
