import { isDeepStrictEqual } from 'node:util'
import { eq } from 'drizzle-orm'
import type { Pool } from 'pg'
import type { Command } from '../../shared/commands'
import { db } from '../../server/db'
import { changeGroups, journal, widgets } from '../../server/db/schema'
import { applyPlan, readHome, runQuery } from '../../server/engine'
import { dayAt, decimal, evalTimeZone, isScalarReference, ok, type DialogueScenario } from './dialogues'
import { readRequests } from './usage'

const now = new Date('2026-12-26T09:00:00Z')
const fixtureId = 'eval-upcoming-fixture'
const loans = [
  { loan: 'cedar', payment: 'cedarPayment', label: 'Кедровый', date: dayAt(now, 2), amount: '18243.67' },
  { loan: 'amber', payment: 'amberPayment', label: 'Янтарный', date: dayAt(now, 5), amount: '7061.09' },
] as const

export async function upcomingRefs(pool: Pool) {
  const [fixture] = await db(pool).select({ refs: changeGroups.refs }).from(changeGroups).where(eq(changeGroups.clientId, fixtureId))
  ok(fixture, 'Нет исходных кредитов и плановых платежей')
  return fixture.refs
}

function rubles(value: unknown) {
  if (typeof value !== 'object' || value === null || !('currency' in value) || value.currency !== 'RUB') return
  return decimal(value)
}

export const upcomingScenario: DialogueScenario = {
  dialogue: 'rules-upcoming',
  name: 'Плановые платежи в готовом блоке «Ближайшее»',
  now,
  phrases: ['Выведи в «Ближайшем» на Главной запланированные взносы по кредитам'],
  stepNames: ['Включение существующих платежей в «Ближайшее» на Главной'],
  readOnly: [],
  async setup(pool) {
    await applyPlan([
      { op: 'createSection', name: 'Финансы', ref: 'finance' },
      { op: 'createCollection', sectionId: '$finance', name: 'Кредиты', ref: 'loans' },
      { op: 'addField', collectionId: '$loans', name: 'Название', type: 'text', ref: 'title' },
      { op: 'setTitleField', collectionId: '$loans', fieldId: '$title' },
      { op: 'createCollection', sectionId: '$finance', name: 'Плановые платежи', ref: 'payments' },
      { op: 'addField', collectionId: '$payments', name: 'Дата', type: 'date', ref: 'date' },
      { op: 'addField', collectionId: '$payments', name: 'Сумма', type: 'money', ref: 'amount' },
      { op: 'addField', collectionId: '$payments', name: 'Кредит', type: 'link', targetCollectionId: '$loans', ref: 'loan' },
      ...loans.flatMap(({ loan, payment, label, date, amount }): Command[] => [
        { op: 'createRecord', collectionId: '$loans', ref: loan, values: { $title: label } },
        { op: 'createRecord', collectionId: '$payments', ref: payment, values: {
          $date: date, $amount: { amount, currency: 'RUB' }, $loan: `$${loan}`,
        } },
      ]),
    ], { pool, clientId: fixtureId, timeZone: evalTimeZone, now, source: 'Вымышленные кредиты и даты платежей' })
  },
  async verify(pool, index, turns, note) {
    const turn = turns[index]!
    const refs = await upcomingRefs(pool)
    const context = { pool, timeZone: evalTimeZone, now }
    const [home, { rows: storedLoans }, { rows: storedPayments }, widgetRows, changes, requests] = await Promise.all([
      readHome(context),
      runQuery({ collectionId: refs.loans, select: [{ key: 'name', field: { fieldId: refs.title } }] }, context),
      runQuery({
        collectionId: refs.payments, timeline: 'all', select: [
          { key: 'date', field: { fieldId: refs.date } }, { key: 'amount', field: { fieldId: refs.amount } },
          { key: 'loan', field: { fieldId: refs.loan } },
        ],
      }, context),
      db(pool).select({ id: widgets.id }).from(widgets),
      db(pool).select({ kind: journal.kind, before: journal.before, after: journal.after }).from(journal)
        .innerJoin(changeGroups, eq(changeGroups.id, journal.groupId)).where(eq(changeGroups.messageId, turn.messageId)),
      readRequests(pool, turn.messageId),
    ])
    const calls = Math.max(turn.modelSteps ?? 0, requests.length)
    ok(calls >= 1 && calls <= 4, `Ожидалось до четырёх обращений к модели, получено ${calls}`)
    const roles = { dateFieldId: refs.date, valueFieldId: refs.amount, labelFieldId: refs.loan }
    const paymentTable = home.catalog.collections.find(collection => collection.id === refs.payments)
    ok(paymentTable?.sectionId === refs.finance && isDeepStrictEqual(paymentTable?.event, roles),
      'Дата, денежная величина и ссылка для подписи должны быть настроены в «Плановых платежах»')
    ok(widgetRows.length === 0 && !changes.some(change => change.kind === 'widget')
      && home.sections.every(section => section.items.every(item => !item.pinned)),
    'Для показа платежей создан или закреплён дублирующий виджет')
    const [change] = changes
    ok(changes.length === 1 && change?.kind === 'collection' && change.before && 'event' in change.before
      && !change.before.event && 'event' in change.after && change.after.id === refs.payments
      && isDeepStrictEqual(change.after.event, roles),
    'В журнале допускается только настройка ролей исходной таблицы платежей')
    ok(storedLoans.length === loans.length && storedPayments.length === loans.length
      && loans.every(({ loan, payment, label, date, amount }) => {
        const account = storedLoans.find(row => row.id === refs[loan])
        const item = storedPayments.find(row => row.id === refs[payment])
        return account?.version === 1 && account.name === label && item?.version === 1
          && item.date === date && rubles(item.amount) === amount && isScalarReference(item.loan) && item.loan.id === refs[loan]
      }), 'Изменились исходные записи кредитов или платежей')

    const expected = loans.map(({ payment, label, date, amount }) => ({
      id: refs[payment], sectionId: refs.finance, collectionId: refs.payments, label, date, amount,
      dateType: 'date', status: 'upcoming',
    }))
    const actual = home.upcoming.map(({ id, sectionId, collectionId, label, date, dateType, status, value }) =>
      ({ id, sectionId, collectionId, label, date, dateType, status, amount: rubles(value) }))
    ok(isDeepStrictEqual(actual, expected), 'В «Ближайшем» не совпали состав, порядок, даты, подписи или рублёвые суммы платежей')
    note(`Главная показывает исходные платежи: ${loans.map(loan => `${loan.label} ${loan.date} ${loan.amount} RUB`).join(', ')}.`)
    note(`Обращений к модели ${calls}. Журнал подтверждает одну настройку таблицы без изменений записей и виджетов.`)
  },
}
