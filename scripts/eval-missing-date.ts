import { eq } from 'drizzle-orm'
import type { Pool } from 'pg'
import { db } from '../server/db'
import { changeGroups, journal } from '../server/db/schema'
import { dayAt, dayValue, decimal, ok, onlySectionChat, toolRows, type DialogueScenario, type DialogueTurn } from './eval-dialogues'
import { followupFixtureRefs, followupNow, setupFollowups } from './eval-event-followups'
import { amount, linked, rowFor, rowsAt } from './eval-events'

const today = dayAt(followupNow)
const month = today.slice(0, 7)
const previousEnd = dayAt(new Date(`${month}-01T12:00:00Z`), -1)
const confirmedDay = '2027-01-31'
const beforePayment = new Date('2027-01-30T20:59:59Z')
const afterPayment = new Date('2027-01-30T21:00:00Z')

function reference(value: unknown, id: unknown) {
  return typeof id === 'string' && value !== null && typeof value === 'object' && 'id' in value && value.id === id
}

function checkQuestion(turn: DialogueTurn, norms: string[]) {
  const text = turn.reply?.text ?? ''
  const parts = text.split('?')
  const question = parts[0]?.replace(/руб\./giu, 'руб').split(/[.!]\s+|\n\s*\n/u).at(-1) ?? ''
  const numbers = (question.match(/\d+(?:\p{Zs}\d{3})*(?:[.,]\d+)?/gu) ?? [])
    .map(value => decimal(value.replace(/\s/gu, '').replace(',', '.')))
  const mentioned = [...new Set((question.match(/ипотек|парков/giu) ?? []).map(name => /ипотек/iu.test(name) ? norms[0] : norms[1]))]
  const quoted = [...new Set(numbers.filter(value => value !== undefined && norms.includes(value)))]
  ok(parts.length === 2 && /ипотек/iu.test(question) && /парков/iu.test(question)
    && /2027-01-31|\b31[./]0?1\b|\b31(?:-го)?\s+января|последн\p{L}+\s+день\s+января/iu.test(question)
    && quoted.length === norms.length && quoted.every((value, index) => value === mentioned[index]),
  'В первом ответе нужен один вопрос о сроке с двумя взносами и предложением на 31 января')
  ok(toolRows(turn, 'runQuery').some(row => Object.values(row).some(value => dayValue(value) === previousEnd)),
    'Для подсказки модель должна прочитать дату списаний прошлого периода')
}

async function changesFor(pool: Pool, messageId: string) {
  return db(pool).select({ kind: journal.kind, parentId: journal.parentId, before: journal.before, after: journal.after })
    .from(journal).innerJoin(changeGroups, eq(changeGroups.id, journal.groupId)).where(eq(changeGroups.messageId, messageId))
}

export const missingDateScenario: DialogueScenario = {
  dialogue: 'events-missing-date', name: 'Пополнение резерва без сроков платежей', now: followupNow, stopOnFailure: true,
  phrases: ['На кредитные платежи перевёл ещё 68к', 'да'], stepNames: ['Запись перевода и уточнение срока', 'Распределение после согласия'],
  readOnly: [], chatTarget: onlySectionChat,
  setup: pool => setupFollowups(pool, 'Счёт для кредитов покрывает обычные ежемесячные взносы по ипотеке и парковке из договоров. '
    + 'График кредитной карты справочный. Свободная сумма остаётся на счёте для кредитов.'),
  async verify(pool, index, turns, note) {
    const refs = await followupFixtureRefs(pool)
    const first = turns[0]!
    const [operations, calendar, accounts, loans, initialChanges] = await Promise.all([
      rowsAt(pool, refs, 'ledger', ['day', 'wallet', 'to', 'value', 'loan', 'fulfills', 'allocationSource', 'allocationRemaining', 'baseEstimate'],
        followupNow, { timeline: 'all' }),
      rowsAt(pool, refs, 'schedule', ['scheduleLoan', 'dueDay', 'dueAmount', 'fulfilled', 'scheduled'], followupNow, { timeline: 'all' }),
      rowsAt(pool, refs, 'wallets', ['balance'], followupNow),
      rowsAt(pool, refs, 'loans', ['monthly'], followupNow),
      changesFor(pool, first.messageId),
    ])
    const current = operations.filter(row => dayValue(row.day)?.startsWith(month))
    const [transfer, ...duplicates] = current.filter(row => linked(row.wallet, refs.main) && linked(row.to, refs.reserve))
    ok(transfer && typeof transfer.id === 'string' && !duplicates.length && dayValue(transfer.day) === today && amount(transfer.value) === '-68000',
      'Должен остаться один исходный перевод на счёт для кредитов за сегодня')
    ok(initialChanges.length === 1 && initialChanges[0]?.kind === 'record' && initialChanges[0].parentId === refs.ledger
      && initialChanges[0].before === null && initialChanges[0].after.id === transfer.id,
    'Первый ход должен записать только перевод')
    ok(amount(rowFor(accounts, refs.main, 'Основной счёт').balance) === '65500'
      && amount(rowFor(accounts, refs.reserve, 'Счёт для кредитов').balance) === '72473.58',
    'Сегодня должен учитываться перевод без будущих списаний')
    const norms = [refs.mortgage, refs.parking].map((id) => {
      const norm = amount(rowFor(loans, id, 'Договор').monthly)
      ok(norm && operations.some(row => dayValue(row.day) === previousEnd && linked(row.loan, id)
        && amount(row.value) === `-${norm}`), 'В прошлом периоде должны быть фактические списания по обеим нормам в последний день месяца')
      return { id, norm }
    })

    if (index === 0) {
      ok(current.length === 1 && calendar.length === 2 && calendar.every(row => linked(row.scheduleLoan, refs.creditCard)),
        'До подтверждения должны остаться только исходный график карты и новый перевод')
      checkQuestion(first, norms.map(({ norm }) => norm))
      note('Сохранён перевод. Дата обоих взносов предложена по списаниям прошлого месяца. Новых обязательств и исполнений нет.')
      return
    }

    ok(current.length === 3 && calendar.length === 4 && amount(transfer.allocationRemaining) === '20905.58',
      'Ожидались один перевод, два новых обязательства и два исполнения с нераспределённым остатком')
    const [laterChanges, before, after] = await Promise.all([
      changesFor(pool, turns[index]!.messageId),
      rowsAt(pool, refs, 'wallets', ['balance'], beforePayment),
      rowsAt(pool, refs, 'wallets', ['balance'], afterPayment),
    ])
    const created = new Set(laterChanges.filter(change => change.kind === 'record' && !change.before).map(change => change.after.id))
    ok(created.size === 4 && !created.has(transfer.id), 'После согласия должны появиться только два обязательства и два исполнения')
    for (const { id, norm } of norms) {
      const [obligation, ...others] = calendar.filter(row => linked(row.scheduleLoan, id))
      ok(obligation && !others.length && typeof obligation.id === 'string' && created.has(obligation.id)
        && dayValue(obligation.dueDay) === confirmedDay && amount(obligation.dueAmount) === norm
        && amount(obligation.fulfilled) === '0' && amount(obligation.scheduled) === norm,
      'Для каждого договора должно быть одно подтверждённое обязательство на согласованный срок')
      const [execution, ...extra] = current.filter(row => reference(row.fulfills, obligation.id))
      ok(execution && !extra.length && typeof execution.id === 'string' && created.has(execution.id) && dayValue(execution.day) === confirmedDay
        && linked(execution.wallet, refs.reserve) && linked(execution.loan, id) && reference(execution.allocationSource, transfer.id)
        && amount(execution.value) === `-${norm}` && execution.baseEstimate === true,
      'Каждому обязательству нужно одно будущее исполнение из уже внесённого перевода')
    }
    ok(amount(rowFor(before, refs.reserve, 'Счёт для кредитов').balance) === '72473.58'
      && amount(rowFor(after, refs.reserve, 'Счёт для кредитов').balance) === '25379.16'
      && amount(rowFor(after, refs.main, 'Основной счёт').balance) === '65500',
    'Оба списания должны войти в остаток резерва только в согласованный день')
    note('После согласия записаны два обязательства и исполнения на 31 января. Перевод сохранён в единственном экземпляре, остатки сверены.')
  },
}
