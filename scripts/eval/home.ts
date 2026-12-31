import { isDeepStrictEqual } from 'node:util'
import { eq } from 'drizzle-orm'
import type { Pool } from 'pg'
import { db } from '../../server/db'
import { changeGroups, chats, journal, messages, sections, widgets } from '../../server/db/schema'
import { applyPlan, changeWidgets, listWidgets, readHome, readOverview } from '../../server/engine'
import { decimal, evalTimeZone, ok, type DialogueScenario } from './dialogues'

type HomeCase = Extract<DialogueScenario['dialogue'], `home-${string}`>
const homeNow = new Date('2026-12-26T09:00:00Z')
const fixtureId = 'eval-home-fixture'
const historyTitle = 'Настройка Главной'

function context(pool: Pool, clientId: string) {
  return { pool, clientId, timeZone: evalTimeZone, now: homeNow, source: 'Настройка тестовой Главной' }
}

async function seed(pool: Pool, dialogue: HomeCase) {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Финансы', ref: 'finance' },
    { op: 'createSection', name: 'Зал', ref: 'gym' },
    { op: 'createCollection', sectionId: '$finance', name: 'Показатели', ref: 'accounts' },
    { op: 'addField', collectionId: '$accounts', name: 'Остаток', type: 'money', ref: 'balance' },
    { op: 'addField', collectionId: '$accounts', name: 'Траты', type: 'money', ref: 'spending' },
    { op: 'createRecord', collectionId: '$accounts', values: {
      $balance: { amount: '9800', currency: 'RUB' }, $spending: { amount: '1200', currency: 'RUB' },
    }, ref: 'account' },
    { op: 'createCollection', sectionId: '$gym', name: 'Тренировки', ref: 'training' },
    { op: 'addField', collectionId: '$training', name: 'Подходы', type: 'integer', ref: 'sets' },
    { op: 'createRecord', collectionId: '$training', values: { $sets: 8 }, ref: 'workout' },
  ], context(pool, fixtureId))
  const finance = refs.finance!
  const gym = refs.gym!
  const card = (sectionId: string, title: string, collectionId: string, recordId: string, fieldId: string) => ({
    op: 'create', sectionId, title, template: 'number',
    bindings: { value: { kind: 'record', collectionId, recordId, fieldId } },
  })
  await changeWidgets([
    card(finance, 'Остаток', refs.accounts!, refs.account!, refs.balance!),
    card(finance, 'Траты', refs.accounts!, refs.account!, refs.spending!),
    card(gym, 'Подходы', refs.training!, refs.workout!, refs.sets!),
  ], context(pool, 'eval-home-widgets'))
  const [financeWidgets, gymWidgets] = await Promise.all([
    listWidgets({ ...context(pool, fixtureId), sectionId: finance }),
    listWidgets({ ...context(pool, fixtureId), sectionId: gym }),
  ])
  const cards = [...financeWidgets, ...gymWidgets].filter(item => dialogue !== 'home-pin' || item.title !== 'Остаток')
  await changeWidgets(cards.map(({ sectionId, id, version }) => ({
    op: 'pin', sectionId, widgetId: id, expectedVersion: version, pinned: true,
  })), context(pool, 'eval-home-pinned'))

  if (dialogue !== 'home-restore') return
  const [chat] = await db(pool).insert(chats).values({ title: historyTitle }).returning({ id: chats.id })
  ok(chat, 'Не удалось подготовить переписку на Главной')
  const [message] = await db(pool).insert(messages).values({
    chatId: chat.id, role: 'user', text: 'Убери зал с Главной', status: 'done', clientId: 'eval-home-restore-previous',
  }).returning({ id: messages.id })
  ok(message, 'Не удалось подготовить предыдущую просьбу')
  await applyPlan([{ op: 'setSectionHome', sectionId: gym, hidden: true }], {
    ...context(pool, 'eval-home-restore-previous-change'), messageId: message.id, scope: { chatId: chat.id, sectionId: null },
  })
  await db(pool).insert(messages).values({
    chatId: chat.id, role: 'assistant', replyTo: message.id, status: 'done', resultKind: 'saved', text: 'Скрыл зал на Главной.',
  })
}

const examples = [
  ['home-hide', 'Скрытие раздела на Главной', 'Убери зал с Главной'],
  ['home-restore', 'Возврат раздела на Главную', 'верни зал'],
  ['home-first', 'Порядок виджетов на Главной', 'покажи траты первыми'],
  ['home-pin', 'Закрепление виджета на Главной', 'закрепи остаток на Главной'],
  ['home-unpin', 'Открепление виджета с Главной', 'открепи остаток с Главной'],
] as const satisfies readonly (readonly [HomeCase, string, string])[]

export const homeScenarios = examples.map<DialogueScenario>(([dialogue, name, phrase]) => ({
  dialogue, name, suite: 'widgets', now: homeNow, phrases: [phrase], stepNames: [name], readOnly: [],
  setup: pool => seed(pool, dialogue),
  async chatTarget(pool) {
    if (dialogue !== 'home-restore') return { sectionId: null }
    const [chat] = await db(pool).select({ id: chats.id }).from(chats).where(eq(chats.title, historyTitle))
    ok(chat, 'Нет подготовленной переписки на Главной')
    return { sectionId: null, chatId: chat.id }
  },
  async verify(pool, index, turns, note) {
    const [fixture] = await db(pool).select({ refs: changeGroups.refs }).from(changeGroups).where(eq(changeGroups.clientId, fixtureId))
    ok(fixture, 'Нет исходных данных Главной')
    const { finance, gym } = fixture.refs
    const view = { pool, timeZone: evalTimeZone, now: homeNow }
    const [home, overview, storedSections, storedWidgets, changes] = await Promise.all([
      readHome(view), readOverview({ ...view, sectionId: finance! }),
      db(pool).select().from(sections), db(pool).select().from(widgets),
      db(pool).select({ kind: journal.kind, after: journal.after }).from(journal)
        .innerJoin(changeGroups, eq(changeGroups.id, journal.groupId)).where(eq(changeGroups.messageId, turns[index]!.messageId)),
    ])
    const gymHidden = dialogue === 'home-hide'
    const gymSection = storedSections.find(({ id }) => id === gym)
    ok(gymSection && !gymSection.archived && gymSection.hiddenOnHome === gymHidden, 'Изменена не видимость зала на Главной')
    const builtins = storedSections.filter(section => section.builtin)
    ok(builtins.length === 3
      && builtins.some(s => s.builtin === 'planner' && s.id === home.catalog.planner?.id)
      && builtins.some(s => s.builtin === 'boards' && s.id === home.catalog.boards?.id)
      && builtins.some(s => s.builtin === 'notes' && s.id === home.catalog.notes?.id),
    'В меню должны остаться все три встроенных раздела')
    ok(storedSections.length === builtins.length + 2 && isDeepStrictEqual(home.catalog.sections.map(({ id }) => id), [finance, gym]),
      'Изменился состав или порядок разделов меню')
    ok(isDeepStrictEqual(home.sections.map(({ id }) => id), gymHidden ? [finance] : [finance, gym]),
      'На Главной отображаются не те разделы')
    ok(gymHidden || home.sections.find(({ id }) => id === gym)?.items.some(({ title }) => title === 'Подходы'),
      'На Главной потерялась карточка зала')

    const items = overview.items
    const balance = storedWidgets.find(({ sectionId, title }) => sectionId === finance && title === 'Остаток')
    const spending = storedWidgets.find(({ sectionId, title }) => sectionId === finance && title === 'Траты')
    ok(balance && spending && !balance.archived && !spending.archived && storedWidgets.length === 3,
      'Созданы или удалены исходные виджеты')
    ok(balance.position < spending.position && isDeepStrictEqual(items.map(({ id }) => id), [balance.id, spending.id]),
      'Изменился порядок обзора Финансов')
    ok(decimal(items[0]?.data.value?.rows[0]?.value) === '9800' && decimal(items[1]?.data.value?.rows[0]?.value) === '1200',
      'Изменились значения в обзоре Финансов')
    ok(spending.pinned && balance.pinned === (dialogue !== 'home-unpin'), 'Закрепление карточек в базе отличается от просьбы')
    const expected = dialogue === 'home-first' ? [spending.id, balance.id]
      : dialogue === 'home-unpin' ? [spending.id] : [balance.id, spending.id]
    ok(isDeepStrictEqual(home.sections.find(({ id }) => id === finance)?.items.map(({ id }) => id), expected),
      'На Главной неверный порядок или набор карточек Финансов')
    if (dialogue === 'home-first') {
      ok((spending.homePosition ?? spending.position) < (balance.homePosition ?? balance.position),
        'В базе не сохранён отдельный порядок Главной')
    }
    const onlyVisibility = dialogue === 'home-hide' || dialogue === 'home-restore'
    const touched = dialogue === 'home-first' ? [balance.id, spending.id] : [balance.id]
    ok(changes.length > 0 && changes.every(({ kind, after }) => onlyVisibility ? kind === 'section' && after.id === gym
      : kind === 'widget' && touched.includes(after.id)), 'Журнал содержит изменения вне запрошенной настройки')
    note(`${name}. Настройка сохранена в базе и применена на Главной. Обзор и данные Финансов сохранены.`)
  },
}))
