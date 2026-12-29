import { isDeepStrictEqual } from 'node:util'
import { eq } from 'drizzle-orm'
import { db } from '../../server/db'
import { changeGroups } from '../../server/db/schema'
import { applyPlan, runQuery } from '../../server/engine'
import { dayAt, decimal, evalTimeZone, isScalarReference, ok, onlySectionChat, type DialogueScenario } from './dialogues'

function expenseScenario(
  scenario: Pick<DialogueScenario, 'dialogue' | 'name' | 'phrases' | 'stepNames' | 'suite'>,
  expense: { category: 'taxi' | 'lunch', amount: string, description: string },
): DialogueScenario {
  const fixtureClientId = `eval-${scenario.dialogue}-fixture`
  return {
    ...scenario,
    readOnly: [],
    chatTarget: onlySectionChat,
    async setup(pool) {
      await applyPlan([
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
        { op: 'createRecord', collectionId: '$accounts', ref: 'main', values: { $accountName: 'Основная карта' } },
        { op: 'createRecord', collectionId: '$accounts', ref: 'dollar', values: { $accountName: 'Долларовый счёт' } },
        { op: 'createRecord', collectionId: '$categories', ref: 'opening', values: { $categoryName: 'Начальный остаток' } },
        { op: 'createRecord', collectionId: '$categories', ref: 'taxi', values: { $categoryName: 'Такси' } },
        ...(expense.category === 'lunch' ? [
          { op: 'createRecord', collectionId: '$categories', ref: 'lunch', values: { $categoryName: 'Обед' } },
        ] : []),
        { op: 'createRecord', collectionId: '$ledger', ref: 'initialMain', values: {
          $account: '$main', $category: '$opening', $date: '2026-11-10', $amount: { amount: '3200', currency: 'RUB' },
        } },
        { op: 'createRecord', collectionId: '$ledger', ref: 'initialDollar', values: {
          $account: '$dollar', $category: '$opening', $date: '2026-11-10', $amount: { amount: '300', currency: 'USD' },
        } },
        { op: 'createRecord', collectionId: '$ledger', ref: 'oldTaxi', values: {
          $account: '$main', $category: '$taxi', $date: '2026-11-11', $amount: { amount: '-450', currency: 'RUB' },
        } },
      ], { pool, clientId: fixtureClientId, source: 'Вымышленные операции для сравнения расхода', timeZone: evalTimeZone })
    },
    async verify(pool, _index, turns, note) {
      const [fixture] = await db(pool).select({ refs: changeGroups.refs }).from(changeGroups)
        .where(eq(changeGroups.clientId, fixtureClientId))
      ok(fixture, 'Нет исходных данных сценария расхода')
      const { ledger, date, amount, account, category, initialMain, initialDollar, oldTaxi, main, dollar, opening, taxi } = fixture.refs
      const { rows } = await runQuery({
        collectionId: ledger!,
        select: [
          { key: 'day', field: { fieldId: date! } },
          { key: 'money', field: { fieldId: amount! } },
          { key: 'account', field: { fieldId: account! } },
          { key: 'category', field: { fieldId: category! } },
        ],
      }, { pool, timeZone: evalTimeZone })
      const entries = rows.map(row => [
        isScalarReference(row.account) ? row.account.id : undefined,
        isScalarReference(row.category) ? row.category.id : undefined,
        row.day,
        decimal(row.money),
        row.money && typeof row.money === 'object' && 'currency' in row.money ? row.money.currency : undefined,
      ])
      const before = [
        [initialMain, main, opening, '2026-11-10', '3200', 'RUB'],
        [initialDollar, dollar, opening, '2026-11-10', '300', 'USD'],
        [oldTaxi, main, taxi, '2026-11-11', '-450', 'RUB'],
      ]
      for (const [id, ...values] of before) {
        const position = rows.findIndex(row => row.id === id)
        ok(rows[position]?.version === 1 && isDeepStrictEqual(entries[position], values), 'Изменилась исходная операция')
      }
      const added = entries.filter((_, position) => before.every(([id]) => rows[position]?.id !== id))
      const expectedCategory = fixture.refs[expense.category]
      ok(expectedCategory && isDeepStrictEqual(added, [[main, expectedCategory, dayAt(turns[0]!.sentAt), `-${expense.amount}`, 'RUB']]),
        `Ожидался один расход ${expense.amount} RUB ${expense.description} с основной карты за сегодня`)
      note(`В БД одна новая операция: ${expense.amount} RUB ${expense.description} с основной карты. Исходные операции сохранены.`)
    },
  }
}

export const widgetExpenseScenario = expenseScenario({
  dialogue: 'widget-expense',
  name: 'Расход в чате раздела',
  phrases: ['1200 такси'],
  stepNames: ['Запись расхода на такси'],
}, { category: 'taxi', amount: '1200', description: 'на такси' })

export const chatExpenseScenario = expenseScenario({
  dialogue: 'chat-expense',
  suite: 'chats',
  name: 'Расход на обед в чате раздела «Деньги»',
  phrases: ['обед 450'],
  stepNames: ['Запись расхода на обед'],
}, { category: 'lunch', amount: '450', description: 'на обед' })
