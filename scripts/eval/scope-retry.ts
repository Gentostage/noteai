import { and, eq } from 'drizzle-orm'
import type { Pool } from 'pg'
import { changesByMessage } from '../../server/assistant/feed'
import { db } from '../../server/db'
import { changeGroups, chats, messages } from '../../server/db/schema'
import { applyPlan, runQuery } from '../../server/engine'
import { dayAt, decimal, evalTimeZone, ok, type DialogueScenario } from './dialogues'

const phrase = 'Уточню про те 68к на кредиты. Из них 16432 уже отправили на погашение кредитки, остаток по ней верный. Ипотеку и парковку оплатят только в последний день месяца. Отрази это.'
const fixtureClientId = 'scope-retry-fixture'
const chatTitle = 'Платежи по кредитам'
const previousQuestion = 'У нас учтены 68 000 ₽, которые недавно сняли с основной карты на оплату кредитов?'
const previousAnswer = 'Да, нашёл эту операцию. С основной карты списали 68 000 ₽ на погашение кредитов.'
// Весь резерв мог остаться в расходах с пометкой о сроке, либо модель
// отделит фактические 16 432 от двух будущих списаний на 51 568.
const validAccountBalances = ['112000', '163568']
const cardDebt = '57000'
const rub = (amount: string) => ({ amount, currency: 'RUB' })

async function seedFinance(pool: Pool) {
  const today = new Date()
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Финансы', ref: 'finance' },
    { op: 'createCollection', sectionId: '$finance', name: 'Счета', ref: 'accounts' },
    { op: 'addField', collectionId: '$accounts', name: 'Название', type: 'text', ref: 'accountName' },
    { op: 'setTitleField', collectionId: '$accounts', fieldId: '$accountName' },
    { op: 'createRecord', collectionId: '$accounts', values: { $accountName: 'Основная карта' }, ref: 'mainCard' },
    { op: 'createCollection', sectionId: '$finance', name: 'Кредиты', ref: 'loans' },
    { op: 'addField', collectionId: '$loans', name: 'Название', type: 'text', ref: 'loanName' },
    { op: 'setTitleField', collectionId: '$loans', fieldId: '$loanName' },
    { op: 'addField', collectionId: '$loans', name: 'Остаток долга', type: 'money', ref: 'debt' },
    { op: 'createRecord', collectionId: '$loans', ref: 'mortgage', values: {
      $loanName: 'Ипотека', $debt: rub('1820000'),
    } },
    { op: 'createRecord', collectionId: '$loans', ref: 'cardLoan', values: {
      $loanName: 'Кредитная карта', $debt: rub(cardDebt),
    } },
    { op: 'createRecord', collectionId: '$loans', ref: 'parking', values: {
      $loanName: 'Парковка', $debt: rub('315000'),
    } },
    { op: 'createCollection', sectionId: '$finance', name: 'Операции', ref: 'ledger' },
    { op: 'addField', collectionId: '$ledger', name: 'Описание', type: 'text', ref: 'memo' },
    { op: 'setTitleField', collectionId: '$ledger', fieldId: '$memo' },
    { op: 'addField', collectionId: '$ledger', name: 'Счёт', type: 'link', targetCollectionId: '$accounts', ref: 'account' },
    { op: 'addField', collectionId: '$ledger', name: 'Кредит', type: 'link', targetCollectionId: '$loans' },
    { op: 'addField', collectionId: '$ledger', name: 'Дата', type: 'date', ref: 'day' },
    { op: 'addField', collectionId: '$ledger', name: 'Сумма', type: 'money', ref: 'amount' },
    { op: 'createRecord', collectionId: '$ledger', values: {
      $memo: 'Начальный остаток', $day: dayAt(today, -7), $amount: rub('180000'), $account: '$mainCard',
    } },
    { op: 'createRecord', collectionId: '$ledger', values: {
      $memo: 'Расход по кредитам', $day: dayAt(today, -2), $amount: rub('-68000'), $account: '$mainCard',
    } },
    { op: 'addComputedField', collectionId: '$accounts', name: 'Остаток', ref: 'balance', computed: {
      sourceCollectionId: '$ledger', linkFieldId: '$account', aggregate: 'sum', fieldId: '$amount',
    } },
    { op: 'createCollection', sectionId: '$finance', name: 'Плановые платежи', ref: 'payments' },
    { op: 'addField', collectionId: '$payments', name: 'Кредит', type: 'link', targetCollectionId: '$loans', ref: 'paymentLoan' },
    { op: 'addField', collectionId: '$payments', name: 'Счёт списания', type: 'link', targetCollectionId: '$accounts', ref: 'paymentAccount' },
    { op: 'addField', collectionId: '$payments', name: 'Дата списания', type: 'date' },
    { op: 'addField', collectionId: '$payments', name: 'Сумма', type: 'money', ref: 'paymentAmount' },
    { op: 'createRecord', collectionId: '$payments', values: {
      $paymentLoan: '$mortgage', $paymentAccount: '$mainCard', $paymentAmount: rub('35400'),
    } },
    { op: 'createRecord', collectionId: '$payments', values: {
      $paymentLoan: '$parking', $paymentAccount: '$mainCard', $paymentAmount: rub('16168'),
    } },
  ], { pool, clientId: fixtureClientId, timeZone: evalTimeZone, source: 'Вымышленные данные раздела «Финансы»' })

  // Готовая пара сообщений даёт фразе контекст без дополнительного запроса к модели.
  const sectionId = refs.finance
  ok(sectionId, 'Не создан начальный раздел «Финансы»')
  await db(pool).transaction(async (tx) => {
    const [chat] = await tx.insert(chats).values({ sectionId, title: chatTitle }).returning({ id: chats.id })
    ok(chat, 'Не удалось создать чат для начальной истории')
    const [previous] = await tx.insert(messages).values({
      chatId: chat.id, role: 'user', clientId: 'scope-retry-history', status: 'done', text: previousQuestion,
    }).returning({ id: messages.id })
    ok(previous, 'Не удалось создать сообщение для начальной истории')
    await tx.insert(messages).values({
      chatId: chat.id, role: 'assistant', replyTo: previous.id, status: 'done', resultKind: 'answer', text: previousAnswer,
    })
  })
}

async function fixtureRefs(pool: Pool) {
  const [fixture] = await db(pool).select({ refs: changeGroups.refs }).from(changeGroups)
    .where(eq(changeGroups.clientId, fixtureClientId))
  ok(fixture, 'В базе отсутствуют начальные данные раздела «Финансы»')
  return fixture.refs
}

async function readAmount(pool: Pool, collectionId: string, recordId: string, fieldId: string) {
  const { rows } = await runQuery({ collectionId, recordIds: [recordId], select: [{ key: 'amount', field: { fieldId } }] },
    { pool, timeZone: evalTimeZone })
  const value = rows[0]?.amount
  if (typeof value === 'object' && value !== null && 'currency' in value && value.currency === 'RUB') return decimal(value)
}

export const scopeRetryScenario: DialogueScenario = {
  dialogue: 'scope-retry',
  name: 'Уточнение платежей в существующем чате раздела «Финансы»',
  phrases: [phrase],
  stepNames: ['Уточнение фактического погашения и будущих списаний'],
  readOnly: [],
  setup: seedFinance,
  async chatTarget(pool) {
    const { finance: sectionId } = await fixtureRefs(pool)
    ok(sectionId, 'У начальных данных отсутствует раздел «Финансы»')
    const [chat] = await db(pool).select({ id: chats.id }).from(chats)
      .where(and(eq(chats.sectionId, sectionId), eq(chats.title, chatTitle)))
    ok(chat, 'Не найден чат с историей платежей')
    return { sectionId, chatId: chat.id }
  },
  async verify(pool, index, turns, note) {
    const turn = turns[index]!
    const history = turn.input?.history ?? []
    const [question, answer, current] = history
    ok(history.length === 3 && question?.role === 'user' && question.content === previousQuestion
      && answer?.role === 'assistant' && answer.content === previousAnswer
      && current?.role === 'user' && current.content === phrase,
    'Ход отправлен без исходной истории платежей')
    const { reply } = turn
    ok(reply, 'Ход не вернул ответ')
    const refused = /это\s+не\s+про|(?:на|в)\s+[«"]?главн(?:ую|ой|ая)/iu.test(reply.text)
    ok(!refused && !reply.openMain && !reply.transitions.some(transition => transition.sectionId === null),
      'Ложный отказ или переход на Главную')

    const logged = (await changesByMessage(pool, [turn.messageId], evalTimeZone)).get(turn.messageId)
    const journalSize = logged?.changes.length ?? 0
    note(`Записей журнала ${journalSize}.`)
    if (reply.resultKind === 'saved') {
      ok(journalSize > 0 && logged?.entries.some(entry => entry.kind === 'record'), 'Журнал не подтвердил изменение записи')
      const { accounts, mainCard, balance, loans, cardLoan, debt } = await fixtureRefs(pool)
      ok(accounts && mainCard && balance && loans && cardLoan && debt, 'Отсутствуют исходные ссылки на счёт или кредитку')
      const [accountBalance, remainingDebt] = await Promise.all([
        readAmount(pool, accounts, mainCard, balance),
        readAmount(pool, loans, cardLoan, debt),
      ])
      ok(accountBalance !== undefined && validAccountBalances.includes(accountBalance) && remainingDebt === cardDebt,
        'В базе неверный остаток счёта или долг по кредитке')
      note('Запись и остатки подтверждены.')
      return
    }

    const questions = reply.text.match(/[^.!?\n]+\?/gu) ?? []
    ok(reply.resultKind === 'clarification' && journalSize === 0 && questions.some(question =>
      /ипотек|парковк|кредитк|кредитн\p{L}*\s+карт|16\s*432|68\s*000|списани|погашени|плат[её]ж/iu.test(question)),
    'Нет предметного уточняющего вопроса без записи')
    note('Ассистент задал уточняющий вопрос по платежам.')
  },
}
