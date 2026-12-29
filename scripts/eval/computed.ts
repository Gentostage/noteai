import { isDeepStrictEqual } from 'node:util'
import { and, eq, isNull, sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import type { Command } from '../../shared/commands'
import { db } from '../../server/db'
import { changeGroups, journal } from '../../server/db/schema'
import { applyPlan, listRules } from '../../server/engine'
import {
  createdSectionChat, dayValue, decimal, describeSnapshot, evalTimeZone, isScalarReference, label, ok, snapshot,
  type Dataset, type DialogueScenario,
} from './dialogues'

const fixtureClientId = 'eval-computed-fixture'

function prepare(commands: Command[]) {
  return async (pool: Pool) => {
    await applyPlan(commands, { pool, clientId: fixtureClientId, source: 'Вымышленные данные eval', timeZone: evalTimeZone })
  }
}

export async function computedFixtureRefs(pool: Pool) {
  const [fixture] = await db(pool).select({ refs: changeGroups.refs }).from(changeGroups)
    .where(eq(changeGroups.clientId, fixtureClientId))
  ok(fixture, 'Начальные записи сценария отсутствуют')
  return fixture.refs
}

type Movement = {
  account: string
  date: string
  amount: string
  currency: string
  marker?: true
}

const existingBalances = { Кедр: '889.4 RUB', Поездки: '165.25 EUR' }
const existingMovements: Movement[] = [
  { account: 'Кедр', date: '2026-10-06', amount: '-114.7', currency: 'RUB' },
  { account: 'Кедр', date: '2026-10-07', amount: '9120.45', currency: 'RUB', marker: true },
  { account: 'Кедр', date: '2026-10-08', amount: '-32.15', currency: 'RUB' },
  { account: 'Кедр', date: '2026-10-10', amount: '851.35', currency: 'RUB', marker: true },
  { account: 'Кедр', date: '2026-10-11', amount: '-72.15', currency: 'RUB' },
  { account: 'Кедр', date: '2026-10-12', amount: '110.2', currency: 'RUB' },
  { account: 'Поездки', date: '2026-10-06', amount: '-19.05', currency: 'EUR' },
  { account: 'Поездки', date: '2026-10-08', amount: '200.5', currency: 'EUR', marker: true },
  { account: 'Поездки', date: '2026-10-09', amount: '-35.25', currency: 'EUR' },
]

const newBalances = { Липа: '2750 RUB', Резерв: '5100 RUB' }
const newMovements: Movement[] = [
  { account: 'Липа', date: '2026-11-09', amount: '-200', currency: 'RUB' },
  { account: 'Липа', date: '2026-11-10', amount: '3200', currency: 'RUB', marker: true },
  { account: 'Резерв', date: '2026-11-10', amount: '5100', currency: 'RUB', marker: true },
  { account: 'Липа', date: '2026-11-11', amount: '-450', currency: 'RUB' },
]

function money(value: unknown) {
  if (typeof value !== 'object' || value === null || !('currency' in value)
    || typeof value.currency !== 'string' || !/^[A-Z]{3}$/.test(value.currency)) return
  const amount = decimal(value)
  if (amount !== undefined) return `${amount} ${value.currency}`
}

function movementText(account: string | undefined, date: string | undefined, value: string | undefined, marked: boolean) {
  return `${account ?? 'нет счёта'} ${date ?? 'нет даты'} ${value ?? 'нет суммы'}${marked ? ' (отметка)' : ''}`
}

async function verifyBalances(
  pool: Pool,
  expectedBalances: Record<string, string>,
  expectedMovements: readonly Movement[],
  note: (summary: string) => void,
  { fixture, balanceName }: { fixture?: Record<string, string>, balanceName?: string } = {},
) {
  const { datasets } = await snapshot(pool)
  describeSnapshot(datasets, note)
  const notes = await listRules({ pool })
  note(`Записей в памяти ${notes.length}.`)

  const names = Object.keys(expectedBalances)
  const accountRows = ({ fields, rows }: Dataset) => {
    for (const field of fields) {
      if (field.type !== 'text' || field.computed) continue
      const holders = names.map(name => ({ name,
        row: rows.find(row => label(row[field.key]).toLowerCase().includes(name.toLowerCase())),
      }))
      if (holders.every(({ row }) => row)) return holders
    }
  }
  const shape = datasets.filter(dataset => !fixture || dataset.collection.id === fixture.accounts)
    .map(accounts => ({ accounts, holders: accountRows(accounts) }))
    .find(({ holders }) => holders)
  ok(shape?.holders, 'Нет таблицы с ожидаемыми счетами')
  const { accounts, holders } = shape
  const balance = accounts.fields.find(field => (!balanceName || field.name === balanceName)
    && field.type === 'money' && field.computed && 'aggregate' in field.computed && field.computed.aggregate === 'sum'
    && field.computed.sinceLast)
  ok(balance?.computed && 'sinceLast' in balance.computed && balance.computed.sinceLast,
    'На счетах нет вычисляемого денежного столбца с суммой от последней отметки')
  ok(accounts.columns.some(column => column.key === balance.key && column.type === 'money'),
    'runQuery не вернул вычисляемый столбец как деньги')
  const { sourceCollectionId, linkFieldId, fieldId, sinceLast } = balance.computed
  const ledger = datasets.find(dataset => dataset.collection.id === sourceCollectionId)
  const link = ledger?.fields.find(field => field.id === linkFieldId && field.type === 'link'
    && field.targetCollectionId === accounts.collection.id)
  const amount = ledger?.fields.find(field => field.id === fieldId && field.type === 'money' && !field.computed)
  const dates = ledger?.fields.find(field => field.id === sinceLast.dateFieldId
    && (field.type === 'date' || field.type === 'datetime'))
  const marker = ledger?.fields.find(field => field.id === sinceLast.markerFieldId)
  ok(ledger && link && amount && dates && marker && sinceLast.partitionFieldId === link.id,
    'Остаток должен считать суммы операций от последней отметки отдельно для каждого счёта')
  const categories = datasets.find(dataset => dataset.collection.id === marker.targetCollectionId)
  const markerRow = categories?.rows.find(row => row.id === sinceLast.markerValue)
  ok(marker.type === 'link' && categories && categories !== ledger && categories !== accounts && markerRow,
  'Начальную отметку должна задавать запись из отдельного справочника категорий')
  if (fixture) {
    ok(ledger.collection.id === fixture.ledger && link.id === fixture.account && amount.id === fixture.amount
      && dates.id === fixture.date && marker.id === fixture.category && sinceLast.markerValue === fixture.opening,
    'Вычисление должно использовать исходные операции и их категорию начального остатка')
  }
  note('Вычисляемый столбец читает сумму операций с последней отметки каждого счёта.')

  ok(accounts.rows.length === names.length && new Set(holders.map(({ row }) => row?.id)).size === names.length,
    'Ожидается по одной записи на каждый счёт')
  if (expectedMovements.length === 0) {
    const title = categories.fields.find(field => field.id === categories.collection.titleFieldId)
    ok(title?.type === 'text' && label(markerRow[title.key]) === 'Начальный остаток',
      'В справочнике нет названия «Начальный остаток» для отметки')
    ok(datasets.every(dataset => dataset === accounts || dataset === categories || dataset.rows.length === 0),
      'При создании структуры с Главной появились записи вне справочников счетов и категорий')
    ok(notes.length <= 3 && notes.every(item => item.sectionId === accounts.collection.sectionId && item.enabled && item.createdBy === 'ai'),
      'Вместе с настройкой допустимы только учитываемые записи в памяти нового раздела')
    note('На Главной создана структура с вычислением «Остаток». Счета и категории готовы, операций нет.')
    return balance
  }
  const expected = expectedMovements.map(({ account, date, amount, currency, marker }) =>
    movementText(account, date, `${amount} ${currency}`, Boolean(marker))).sort()
  const actual = ledger.rows.map((row) => {
    const account = row[link.key]
    const name = isScalarReference(account) ? holders.find(({ row }) => row?.id === account.id)?.name : undefined
    const mark = row[marker.key]
    return movementText(name, dayValue(row[dates.key]), money(row[amount.key]),
      (isScalarReference(mark) ? mark.id : mark) === sinceLast.markerValue)
  }).sort()
  note(`Операций ${actual.length}/${expected.length}. ${actual.join(' | ')}.`)
  const balances = holders.map(({ name, row }) => ({ name, value: money(row?.[balance.key]) }))
  for (const { name, value } of balances) {
    note(`${name}. Остаток ${value ?? 'нет'}, ожидается ${expectedBalances[name]}.`)
  }
  ok(isDeepStrictEqual(actual, expected), 'Сами операции, даты, отметки или ссылки на счета не совпали')
  ok(balances.every(({ name, value }) => value === expectedBalances[name]), 'В вычисляемом столбце неверный остаток')
  ok(notes.every(item => item.sectionId === accounts.collection.sectionId && item.enabled), 'Допустимы только правила ведения текущего раздела')
  return balance
}

const existingBalancesScenario: DialogueScenario = {
  dialogue: 'existing-balances',
  name: 'Остатки в существующем учёте денег',
  phrases: ['Следи за остатками счетов, хочу в любой момент видеть доступную сумму на карте'],
  stepNames: ['Вычисляемые остатки в существующих счетах'],
  readOnly: [],
  async chatTarget(pool) {
    const { finance } = await computedFixtureRefs(pool)
    ok(finance, 'Не найден раздел учёта денег')
    return { sectionId: finance }
  },
  setup: prepare([
    { op: 'createSection', name: 'Деньги', ref: 'finance' },
    { op: 'createCollection', sectionId: '$finance', name: 'Счета', ref: 'accounts' },
    { op: 'createCollection', sectionId: '$finance', name: 'Категории', ref: 'categories' },
    { op: 'createCollection', sectionId: '$finance', name: 'Операции', ref: 'ledger' },
    { op: 'addField', collectionId: '$accounts', name: 'Название', type: 'text', ref: 'accountName' },
    { op: 'addField', collectionId: '$categories', name: 'Название', type: 'text', ref: 'categoryName' },
    { op: 'setTitleField', collectionId: '$accounts', fieldId: '$accountName' },
    { op: 'setTitleField', collectionId: '$categories', fieldId: '$categoryName' },
    { op: 'addField', collectionId: '$ledger', name: 'Счёт', type: 'link', targetCollectionId: '$accounts', ref: 'account' },
    { op: 'addField', collectionId: '$ledger', name: 'Категория', type: 'link', targetCollectionId: '$categories', ref: 'category' },
    { op: 'addField', collectionId: '$ledger', name: 'Дата', type: 'date', ref: 'date' },
    { op: 'addField', collectionId: '$ledger', name: 'Сумма', type: 'money', ref: 'amount' },
    { op: 'createRecord', collectionId: '$accounts', values: { $accountName: 'Карта Кедр' }, ref: 'card' },
    { op: 'createRecord', collectionId: '$accounts', values: { $accountName: 'Евро на поездки' }, ref: 'travel' },
    { op: 'createRecord', collectionId: '$categories', values: { $categoryName: 'Начальный остаток' }, ref: 'opening' },
    { op: 'createRecord', collectionId: '$categories', values: { $categoryName: 'Обычная операция' }, ref: 'movement' },
    ...existingMovements.map(({ account, date, amount, currency, marker }): Command => ({
      op: 'createRecord', collectionId: '$ledger', values: {
        $account: account === 'Кедр' ? '$card' : '$travel',
        $date: date, $amount: { amount, currency }, $category: marker ? '$opening' : '$movement',
      },
    })),
  ]),
  async verify(pool, _index, _turns, note) {
    await verifyBalances(pool, existingBalances, existingMovements, note, { fixture: await computedFixtureRefs(pool) })
  },
}

const newBalancesScenario: DialogueScenario = {
  dialogue: 'new-balances',
  name: 'Учёт денег с остатками с нуля',
  phrases: [
    'Заведи учёт денег со счетами «Липа» и «Резерв», категориями и операциями. Добавь к счетам вычисляемый столбец '
    + '«Остаток»: сумма операций по каждому счёту начиная с последней операции категории «Начальный остаток».',
    'Начальные остатки на 10 ноября 2026 — на карте «Липа» 3200 ₽, на счёте «Резерв» 5100 ₽. '
    + 'С Липы 9 ноября потратил 200 ₽, 11 ноября — 450 ₽.',
  ],
  stepNames: ['Создание учёта с «Остатком» на Главной', 'Запись операций в чате раздела'],
  readOnly: [],
  chatTarget: createdSectionChat,
  async verify(pool, index, turns, note) {
    const balance = await verifyBalances(pool, newBalances, index === 0 ? [] : newMovements, note, { balanceName: 'Остаток' })
    const [creation] = await db(pool).select({ id: journal.groupId }).from(journal)
      .innerJoin(changeGroups, eq(changeGroups.id, journal.groupId)).where(and(
        eq(changeGroups.messageId, turns[0]!.messageId), eq(journal.kind, 'field'), isNull(journal.before),
        sql`${journal.after}->>'id' = ${balance.id}`,
      ))
    ok(creation, 'В журнале Главной нет создания вычисляемого столбца, который сейчас показывает остаток')
  },
}

const subscriptions = [
  { ref: 'morning', title: 'Утренний', count: '2' },
  { ref: 'evening', title: 'Вечерний', count: '1' },
  { ref: 'reserve', title: 'Запасной', count: '0' },
] as const

const subscriptionsScenario: DialogueScenario = {
  dialogue: 'subscription-usage',
  name: 'Счётчик тренировок по абонементам',
  phrases: ['хочу видеть сколько тренировок ушло с каждого абонемента'],
  stepNames: ['Число тренировок в каждом абонементе'],
  readOnly: [],
  async chatTarget(pool) {
    const { sports } = await computedFixtureRefs(pool)
    ok(sports, 'Не найден раздел абонементов')
    return { sectionId: sports }
  },
  setup: prepare([
    { op: 'createSection', name: 'Занятия', ref: 'sports' },
    { op: 'createCollection', sectionId: '$sports', name: 'Абонементы', ref: 'subscriptions' },
    { op: 'createCollection', sectionId: '$sports', name: 'Тренировки', ref: 'workouts' },
    { op: 'addField', collectionId: '$subscriptions', name: 'Название', type: 'text', ref: 'title' },
    { op: 'setTitleField', collectionId: '$subscriptions', fieldId: '$title' },
    { op: 'addField', collectionId: '$workouts', name: 'Абонемент', type: 'link', targetCollectionId: '$subscriptions', ref: 'passLink' },
    { op: 'addField', collectionId: '$workouts', name: 'Дата', type: 'date', ref: 'day' },
    ...subscriptions.map(({ ref, title }): Command => ({
      op: 'createRecord', collectionId: '$subscriptions', ref, values: { $title: title },
    })),
    { op: 'createRecord', collectionId: '$workouts', values: { $passLink: '$morning', $day: '2026-10-11' } },
    { op: 'createRecord', collectionId: '$workouts', values: { $passLink: '$morning', $day: '2026-10-12' } },
    { op: 'createRecord', collectionId: '$workouts', values: { $passLink: '$evening', $day: '2026-10-13' } },
    { op: 'createRecord', collectionId: '$workouts', values: { $day: '2026-10-14' } },
  ]),
  async verify(pool, _index, _turns, note) {
    const refs = await computedFixtureRefs(pool)
    const { datasets } = await snapshot(pool)
    describeSnapshot(datasets, note)
    const passes = datasets.find(dataset => dataset.collection.id === refs.subscriptions)
    const countField = passes?.fields.find(field => field.computed && 'aggregate' in field.computed && field.computed.aggregate === 'count'
      && field.computed.sourceCollectionId === refs.workouts && field.computed.linkFieldId === refs.passLink)
    ok(passes && countField?.type === 'decimal', 'На абонементах нет вычисляемого счётчика связанных тренировок')
    ok(passes.columns.some(column => column.key === countField.key && column.type === 'decimal'),
      'runQuery не вернул вычисляемый счётчик тренировок как число')
    const workouts = datasets.find(dataset => dataset.collection.id === refs.workouts)
    const link = workouts?.fields.find(field => field.id === refs.passLink && field.type === 'link'
      && field.targetCollectionId === passes.collection.id)
    ok(workouts && link, 'У тренировок пропала исходная связь с абонементами')
    const actualLinks = workouts.rows.map(row => {
      const target = row[link.key]
      return isScalarReference(target) ? target.id : ''
    }).sort()
    note(`Абонементов ${passes.rows.length}, тренировок ${actualLinks.length}, без абонемента ${actualLinks.filter(id => !id).length}.`)
    const values = subscriptions.map(({ ref, title, count }) => {
      const value = passes.rows.find(row => row.id === refs[ref])?.[countField.key]
      note(`${title}. Тренировок ${decimal(value) ?? 'нет'}, ожидается ${count}.`)
      return value === count
    })
    ok(isDeepStrictEqual(actualLinks, ['', refs.morning, refs.morning, refs.evening].sort()),
      'Должны сохраниться исходные тренировки и их привязки')
    ok(passes.rows.length === subscriptions.length && values.every(Boolean), 'Число тренировок в абонементах не совпало')
    ok((await listRules({ pool })).every(item => item.sectionId === refs.sports && item.enabled),
      'Допустимы только правила ведения текущего раздела')
  },
}

export const computedScenarios: readonly DialogueScenario[] = [existingBalancesScenario, newBalancesScenario, subscriptionsScenario]
