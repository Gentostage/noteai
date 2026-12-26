import type { Pool } from 'pg'
import { describeCatalog, runQuery } from '../server/engine'
import { dayAt, evalTimeZone, isScalarReference, ok, onlySectionChat, type DialogueScenario } from './eval-dialogues'
import { existingEventRefs, existingEventScenario } from './eval-event-existing'
import { amount, eventEvalNow, linked, rowFor, rowsAt, rub } from './eval-events'

const memoCorrection = 'В переводе на 68 000 поменяй только комментарий «Мобильный банк» на «Резерв».'
const dateCorrection = 'Уточнение, парковка спишется 30 декабря, ипотека остаётся 31-го.'
const now = eventEvalNow
const onDay = (day: number) => new Date(Date.UTC(2026, 11, day, 9))

async function state(pool: Pool) {
  const refs = await existingEventRefs(pool)
  const { collections } = await describeCatalog({ pool })
  const event = collections.find(c => c.id === refs.ledger)?.event
  const to = event?.transfer?.toFieldId
  const [ledger, calendar, spent] = await Promise.all([
    rowsAt(pool, { ...refs, ...(to && { to }) }, 'ledger', ['day', 'wallet', 'value', 'loan', 'memo', ...(to ? ['to'] : [])], now, { timeline: 'all' }),
    rowsAt(pool, refs, 'schedule', ['scheduleLoan', 'dueDay', 'dueAmount'], now, { timeline: 'all' }),
    runQuery({
      collectionId: refs.ledger, timeline: event?.dateFieldId ? 'current' : 'all', excludeMarked: true,
      filters: [{ field: { fieldId: refs.value }, op: 'lt', value: rub('0') },
        { field: { fieldId: refs.day }, op: 'inDateRange', value: { kind: 'thisMonth' } }],
      aggregates: [{ key: 'total', op: 'sum', field: { fieldId: refs.value } }],
    }, { pool, now, timeZone: evalTimeZone }),
  ])
  const transfer = rowFor(ledger, refs.wrongExpense, 'Исходная операция')
  const reserve = isScalarReference(transfer.to) ? transfer.to.id : undefined
  const duplicate = calendar.some(item => ledger.some(entry => isScalarReference(entry.loan)
    && linked(item.scheduleLoan, entry.loan.id) && item.dueDay === entry.day && amount(entry.value) === '-' + amount(item.dueAmount)))
  return { refs, ledger, calendar, transfer, reserve, duplicate, spent: amount(spent.rows[0]?.total) }
}

export const eventDialogue: DialogueScenario = {
  dialogue: 'events-dialogue', name: 'Связанные события с поправкой и сверкой итогов', now,
  setup: existingEventScenario.setup, chatTarget: onlySectionChat,
  phrases: [
    existingEventScenario.phrases[0]!, memoCorrection, dateCorrection,
    'Сколько сейчас на основном счёте и на счёте для кредитов? Сколько потрачено в декабре на сегодня без переводов и уже учтённого погашения?',
  ],
  stepNames: ['Связанные события', 'Исправление по результату записи', 'Изменение срока', 'Проверка итогов без записи'],
  readOnly: [3],
  async followUp(pool, index) {
    if (index !== 1) return
    const { reserve, duplicate, spent, ledger, refs } = await state(pool)
    if (!reserve) return 'Да, это те 68 000 за 21 декабря. Исправь расход на перевод, заведи для него отдельный счёт для кредитов и учти остальные платежи из моего сообщения.'
    if (spent !== '-3500') return 'В расходах лишние 16 432, платёж по кредитке уже учли. Убери его из итогов трат, но сохрани списание со счёта для кредитов.'
    if (duplicate) return 'Убери лишние плановые строки по ипотеке и парковке из календаря. Сохрани оба будущих списания в операциях и график кредитки.'
    if (![refs.parking, refs.mortgage].every(id => ledger.some(entry => linked(entry.loan, id)))) {
      return 'Добавь недостающие списания по ипотеке и парковке со счёта для кредитов на 31 декабря, суммы я уже указал. Существующие не дублируй.'
    }
  },
  async verify(pool, index, turns, note) {
    const { refs, ledger, calendar, transfer, reserve, spent, duplicate } = await state(pool)
    const balances = async (moment: Date) => {
      const [wallets, loans] = await Promise.all([
        rowsAt(pool, refs, 'wallets', ['balance'], moment),
        rowsAt(pool, refs, 'loans', ['manualDebt', 'available'], moment),
      ])
      return {
        main: amount(rowFor(wallets, refs.main, 'Основной').balance),
        reserve: reserve && amount(rowFor(wallets, reserve, 'Резерв').balance),
        available: amount(rowFor(loans, refs.creditCard, 'Кредитная карта').available),
        mortgage: amount(rowFor(loans, refs.mortgage, 'Ипотека').manualDebt),
        parking: amount(rowFor(loans, refs.parking, 'Парковка').manualDebt),
      }
    }
    const current = await balances(now)
    note(`Сегодня ${JSON.stringify(current)}, расходы ${spent}, строк в календаре ${calendar.length}, в операциях ${ledger.length}.`)
    ok(amount(transfer.value) === '-68000' && linked(transfer.wallet, refs.main) && transfer.day === dayAt(now, -1)
      && amount(rowFor(ledger, refs.groceryExpense, 'Исходная трата').value) === '-3500'
      && amount(rowFor(ledger, refs.mainOpening, 'Начальное значение').value) === '205000', 'Изменились введённые данные исходного счёта')
    ok(current.main === '133500' && current.available === '48600' && current.mortgage === '2400000'
      && current.parking === '300000', 'Изменились подтверждённые остатки до даты списания')
    for (const [id, day, sum] of [[refs.firstCardDue, '2027-01-15', '4100'], [refs.secondCardDue, '2027-02-15', '3900']] as const) {
      const item = rowFor(calendar, id, 'Исходный график')
      ok(linked(item.scheduleLoan, refs.creditCard) && item.dueDay === day && amount(item.dueAmount) === sum, 'Изменился исходный график')
    }
    if (index === 0 && !reserve && turns[0]?.reply?.resultKind === 'clarification') return
    ok(current.reserve === '51568' && spent === '-3500', 'Неверный остаток или повторный учёт в расходах')
    if (index === 0) return
    const correction = turns[1]?.input?.history.at(-1)?.content
    if (correction === memoCorrection) ok(transfer.memo === 'Резерв', 'Примечание исходной записи не исправлено')
    else if (correction?.startsWith('Убери лишние')) ok(!duplicate, 'Лишние плановые строки остались')
    if (index < 2) return
    const [early, end] = await Promise.all([balances(onDay(30)), balances(onDay(31))])
    note(`30 декабря ${JSON.stringify(early)}, 31 декабря ${JSON.stringify(end)}.`)
    ok(early.reserve === '43202.58' && early.parking === '294934.58' && early.mortgage === '2400000'
      && end.reserve === '4473.58' && end.parking === '294934.58' && end.mortgage === '2382871'
      && [early, end].every(b => b.main === current.main && b.available === current.available),
    'После уточнения даты суммы должны измениться один раз, отдельно 30 и 31 декабря')
    if (index !== 3) return
    const final = turns[3]!
    const answer = final.reply?.text.replace(/(?<=\d)\s+(?=\d)/gu, '') ?? ''
    ok(final.steps.some(s => s.name === 'runQuery' && s.ok)
      && [current.main, current.reserve, '3500'].every(n => new RegExp(`(?<!\\d)${n}(?!\\d)`).test(answer)),
    'Ответ об итогах не совпал с запросом к БД')
  },
}
