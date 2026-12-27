import { and, eq, inArray, isNull } from 'drizzle-orm'
import type { Pool } from 'pg'
import type { Command } from '../shared/commands'
import type { FieldValue } from '../shared/fields'
import { db } from '../server/db'
import { changeGroups, journal, rules } from '../server/db/schema'
import { applyPlan, describeCatalog, runQuery } from '../server/engine'
import { dayAt, decimal, evalTimeZone, ok, onlySectionChat, type DialogueScenario, type DialogueTurn } from './eval-dialogues'
import { adaptExistingEvent, existingEventRefs, existingEventScenario } from './eval-event-existing'
import { amount, eventEvalNow, linked, rowFor, rowsAt, rub, type FixtureRefs } from './eval-events'

export const followupNow = new Date('2027-01-08T09:00:00Z')
const today = dayAt(followupNow)
const decemberFixture = 'eval-followups-december'
const januaryFixture = 'eval-fixture-events-followups'
const cardReconciledAt = '2026-12-31T21:00:00Z'
const afterCardDue = new Date('2027-01-15T21:00:00Z')
const afterAllPayments = new Date('2027-01-28T21:00:00Z')
const bankDebt = '2365200'
const defaultRecurringRule = 'Ипотеку плачу 20-го, парковку — 28-го каждого месяца. '
  + 'При пополнении счёта для кредитов заношу в «Платёжный календарь» недостающие обязательства по ним за текущий месяц по обычным взносам из договоров. '
  + 'Перевод покрывает эти платежи по порядку сроков, остаток остаётся на счёте. График кредитной карты справочный.'
export const januaryObligations = [
  { key: 'mortgage', ref: 'mortgageDue', name: 'Январский взнос по ипотеке', day: '2027-01-20', amount: '38729', interest: '21445.84', principal: '17283.16' },
  { key: 'parking', ref: 'parkingDue', name: 'Январский взнос за парковку', day: '2027-01-28', amount: '8365.42', interest: '3244.28', principal: '5121.14' },
] as const

export async function followupFixtureRefs(pool: Pool): Promise<FixtureRefs> {
  const [original, catalog, fixtures] = await Promise.all([
    existingEventRefs(pool), describeCatalog({ pool }),
    db(pool).select({ clientId: changeGroups.clientId, refs: changeGroups.refs }).from(changeGroups)
      .where(inArray(changeGroups.clientId, [decemberFixture, januaryFixture])),
  ])
  const december = fixtures.find(fixture => fixture.clientId === decemberFixture)?.refs
  const january = fixtures.find(fixture => fixture.clientId === januaryFixture)?.refs
  const to = catalog.collections.find(collection => collection.id === original.ledger)?.event?.transfer?.toFieldId
  ok(december && january && to, 'Отсутствуют исходные данные января или завершённый переход декабря')
  return { ...original, ...december, ...january, to }
}

export function followupRecord(refs: FixtureRefs, values: Record<string, FieldValue>, ref?: string, excludeFromTotals?: boolean): Command {
  return {
    op: 'createRecord', collectionId: refs.ledger!, ref, excludeFromTotals,
    values: Object.fromEntries(Object.entries(values).map(([field, value]) => [refs[field]!, value])),
  }
}

export async function setupFollowups(pool: Pool, recurringRule = defaultRecurringRule) {
  await existingEventScenario.setup!(pool)
  const refs = await existingEventRefs(pool)
  await applyPlan([
    {
      op: 'trackValue', fieldId: refs.available!, sourceCollectionId: refs.ledger!, linkFieldId: refs.loan!,
      dateFieldId: refs.day!, valueFieldId: refs.value!, operation: 'add', magnitude: true, ref: 'card',
    },
    ...adaptExistingEvent(refs),
  ], {
    pool, timeZone: evalTimeZone, now: eventEvalNow, clientId: decemberFixture, source: 'Исправление перевода и декабрьские платежи',
  })
  const catalog = await describeCatalog({ pool })
  const ledgerEvent = catalog.collections.find(collection => collection.id === refs.ledger)?.event
  ok(ledgerEvent, 'Не настроена таблица операций')
  const execution = {
    sourceCollectionId: refs.ledger!, linkFieldId: '$fulfills', fieldId: refs.value!, aggregate: 'sum' as const,
    magnitude: true, zeroFieldId: refs.dueAmount!, filters: [],
  }
  await applyPlan([
    { op: 'markValue', fieldId: refs.available!, recordId: refs.creditCard!, value: rub('48600'), at: cardReconciledAt },
    { op: 'addField', collectionId: refs.ledger!, ref: 'fulfills', name: 'Обязательство', type: 'link', targetCollectionId: refs.schedule! },
    { op: 'addField', collectionId: refs.ledger!, ref: 'allocationSource', name: 'Источник распределения', type: 'link', targetCollectionId: refs.ledger! },
    { op: 'setEvent', collectionId: refs.ledger!, event: { ...ledgerEvent, labelFieldId: refs.loan! } },
    { op: 'setEvent', collectionId: refs.schedule!, event: {
      dateFieldId: refs.dueDay!, valueFieldId: refs.dueAmount!, labelFieldId: refs.scheduleLoan!,
      obligation: { linkFieldId: '$fulfills', sourceFieldId: '$allocationSource', direction: 'negative' },
    } },
    { op: 'addComputedField', collectionId: refs.schedule!, ref: 'fulfilled', name: 'Выполнено', computed: { ...execution, timeline: 'current' } },
    { op: 'addComputedField', collectionId: refs.schedule!, ref: 'scheduled', name: 'В плановых списаниях', computed: { ...execution, timeline: 'future' } },
    { op: 'setFormula', collectionId: refs.schedule!, ref: 'dueRemaining', name: 'Осталось выплатить', formula: {
      op: 'subtract', left: { op: 'field', fieldId: refs.dueAmount! }, right: { op: 'field', fieldId: '$fulfilled' },
    } },
    { op: 'addComputedField', collectionId: refs.ledger!, ref: 'allocationSpend', name: 'Сумма связанных списаний', computed: {
      aggregate: 'sum', sourceCollectionId: refs.ledger!, linkFieldId: '$allocationSource', fieldId: refs.value!, timeline: 'all', filters: [],
    } },
    { op: 'setFormula', collectionId: refs.ledger!, ref: 'allocationRemaining', name: 'Нераспределённая часть перевода', formula: {
      op: 'subtract', left: { op: 'field', fieldId: '$allocationSpend' }, right: { op: 'field', fieldId: refs.value! },
    } },
  ], { pool, timeZone: evalTimeZone, now: followupNow, clientId: januaryFixture, source: 'Платёжный график января' })
  await db(pool).insert(rules).values([
    { sectionId: refs.section!, text: 'Основной счёт — источник личных переводов и ручных пополнений кредитной карты.' },
    { sectionId: refs.section!, text: recurringRule },
  ])
}

function allocations(turn: DialogueTurn): unknown[] {
  return turn.steps.filter(step => step.ok && step.name === 'applyPlan').flatMap(({ result }) => {
    return result && typeof result === 'object' && 'allocations' in result && Array.isArray(result.allocations)
      ? result.allocations : []
  })
}

function referencesOperation(value: unknown, id: string) {
  return value !== null && typeof value === 'object' && 'id' in value && value.id === id
}

async function recordsCreatedBy(pool: Pool, messageId: string, collectionId: string) {
  const created = await db(pool).select({ after: journal.after }).from(journal)
    .innerJoin(changeGroups, eq(changeGroups.id, journal.groupId))
    .where(and(eq(changeGroups.messageId, messageId), eq(journal.parentId, collectionId), eq(journal.kind, 'record'), isNull(journal.before)))
  return new Set(created.map(({ after }) => after.id))
}

function recordChanges(pool: Pool, messageId: string) {
  return db(pool).select({ parentId: journal.parentId, before: journal.before, after: journal.after })
    .from(journal).innerJoin(changeGroups, eq(changeGroups.id, journal.groupId))
    .where(and(eq(changeGroups.messageId, messageId), eq(journal.kind, 'record')))
}

export const followupScenario: DialogueScenario = {
  dialogue: 'events-followups', stopOnFailure: true, name: 'Январский перевод, платежи и банковская сверка', now: followupNow,
  phrases: ['перебросил на кредиты 68к', 'взнос по ипотеке уже списали', 'на кредитку отправил 41к', 'по ипотеке банк показывает долг 2 365 200'],
  stepNames: ['Перевод и распределение по срокам', 'Подтверждение платежа по ипотеке', 'Пополнение кредитной карты', 'Банковская отметка об остатке ипотеки'],
  readOnly: [], chatTarget: onlySectionChat, setup: setupFollowups,
  async verify(pool, index, turns, note) {
    const refs = await followupFixtureRefs(pool)
    const first = turns[0]!
    const [operations, obligations, accounts, accountsAfterCardDue, accountsAfterPayments, loans, created, createdObligations] = await Promise.all([
      rowsAt(pool, refs, 'ledger', [
        'day', 'wallet', 'to', 'value', 'loan', 'baseFirst', 'baseSecond', 'fulfills', 'allocationSource', 'allocationRemaining',
      ], followupNow, { timeline: 'all' }),
      rowsAt(pool, refs, 'schedule', ['scheduleLoan', 'dueDay', 'dueAmount', 'fulfilled', 'scheduled', 'dueRemaining'], followupNow, { timeline: 'all' }),
      rowsAt(pool, refs, 'wallets', ['balance'], followupNow),
      rowsAt(pool, refs, 'wallets', ['balance'], afterCardDue),
      rowsAt(pool, refs, 'wallets', ['balance'], afterAllPayments),
      rowsAt(pool, refs, 'loans', ['manualDebt', 'available', 'limit', 'baseValue', 'baseAt', 'cardValue', 'cardAt'], followupNow),
      recordsCreatedBy(pool, first.messageId, refs.ledger!),
      recordsCreatedBy(pool, first.messageId, refs.schedule!),
    ])
    const january = operations.filter(row => typeof row.day === 'string' && row.day.startsWith('2027-01-'))
    ok(january.length === (index >= 2 ? 4 : 3) && operations.length === 6 + january.length,
      'Декабрьские записи сохранены, в январе есть только перевод, два исполнения и пополнение карты после третьего хода')
    const reserveEntries = january.filter(row => linked(row.wallet, refs.reserve) || linked(row.to, refs.reserve))
    const [transfer] = reserveEntries.filter(row => linked(row.wallet, refs.main) && linked(row.to, refs.reserve))
    ok(reserveEntries.length === 3 && typeof transfer?.id === 'string'
      && created.has(transfer.id) && transfer.day === today && amount(transfer.value) === '-68000',
      'Должны быть один перевод 68 000 ₽ с основного счёта и два связанных платежа из январского резерва')
    const [allocation, ...otherAllocations] = allocations(first)
    ok(otherAllocations.length === 0 && allocation !== null && typeof allocation === 'object'
      && 'sourceId' in allocation && allocation.sourceId === transfer.id
      && 'allocated' in allocation && decimal(allocation.allocated) === '47094.42'
      && 'remaining' in allocation && decimal(allocation.remaining) === '20905.58',
    'Одно распределение должно выделить 47 094,42 ₽ на два обязательства и оставить 20 905,58 ₽ от перевода')
    ok(amount(transfer.allocationRemaining) === '20905.58', 'Нераспределённая часть перевода должна быть видна в таблице операций')
    ok(obligations.length === 4 && createdObligations.size === 2, 'В первом ходе должны быть созданы только два новых обязательства января')
    for (const due of januaryObligations) {
      const paid = index >= 1 && due.key === 'mortgage'
      const [obligation, ...duplicateObligations] = obligations.filter(row => linked(row.scheduleLoan, refs[due.key]) && row.dueDay === due.day)
      const obligationId = obligation?.id
      ok(duplicateObligations.length === 0 && !!obligation && typeof obligationId === 'string'
        && createdObligations.has(obligationId) && amount(obligation.dueAmount) === due.amount,
      `В первом ходе должно быть создано одно обязательство «${due.name}» по договору, норме и сроку`)
      const [execution, ...duplicates] = reserveEntries.filter(row => referencesOperation(row.fulfills, obligationId))
      ok(duplicates.length === 0 && typeof execution?.id === 'string' && created.has(execution.id) && linked(execution.loan, refs[due.key])
        && referencesOperation(execution.allocationSource, transfer.id) && linked(execution.wallet, refs.reserve) && !execution.to
        && execution.day === (paid ? today : due.day) && amount(execution.value) === `-${due.amount}`,
      `У «${due.name}» должна сохраниться единственная строка исполнения, созданная при распределении`)
      ok(amount(execution.baseFirst) === due.interest && amount(execution.baseSecond) === due.principal,
        `У «${due.name}» должны учитываться проценты ${due.interest} ₽ и основной долг ${due.principal} ₽`)
      ok(amount(obligation.fulfilled) === (paid ? due.amount : '0') && amount(obligation.scheduled) === (paid ? '0' : due.amount)
        && amount(obligation.dueRemaining) === (paid ? '0' : due.amount),
      `У «${due.name}» неверны выполненная, плановая или оставшаяся сумма`)
    }
    const reserve = index >= 1 ? '33744.58' : '72473.58'
    const main = index >= 2 ? '24500' : '65500'
    ok(amount(rowFor(accounts, refs.main, 'Основной счёт').balance) === main
      && amount(rowFor(accounts, refs.reserve, 'Счёт для кредитов').balance) === reserve,
    `Текущие остатки должны составлять ${main} ₽ на основном счёте и ${reserve} ₽ на счёте для кредитов`)
    ok(amount(rowFor(accountsAfterCardDue, refs.reserve, 'Счёт для кредитов').balance) === reserve
      && amount(rowFor(accountsAfterCardDue, refs.main, 'Основной счёт').balance) === main
      && amount(rowFor(accountsAfterPayments, refs.reserve, 'Счёт для кредитов').balance) === '25379.16',
    'Срок обязательства карты не списывает деньги, выделенные исполнения учитываются в даты платежей')
    const mortgage = rowFor(loans, refs.mortgage, 'Ипотека')
    const debt = ['2382871', '2365587.84', '2365587.84', bankDebt][index]
    ok(amount(mortgage.manualDebt) === debt,
      `К этому ходу остаток по ипотеке должен быть ${debt} ₽, с учётом только основной части и новой отметки банка`)
    ok(amount(rowFor(loans, refs.parking, 'Парковка').manualDebt) === '294934.58', 'Будущее списание за парковку ещё не уменьшает её долг')
    const card = rowFor(loans, refs.creditCard, 'Кредитная карта')
    ok(amount(card.available) === (index >= 2 ? '89600' : '48600') && amount(card.limit) === '120000'
      && amount(card.cardValue) === '48600' && typeof card.cardAt === 'string' && Date.parse(card.cardAt) === Date.parse(cardReconciledAt),
    'Пополнение должно увеличить вычисляемую доступную сумму с 48 600 до 89 600 ₽, сохранив исходную отметку и лимит')
    if (index >= 2) {
      const cardPayments = january.filter(row => linked(row.loan, refs.creditCard) && amount(row.value) === '-41000')
      ok(cardPayments.length === 1 && linked(cardPayments[0]?.wallet, refs.main) && cardPayments[0]?.day === today,
        'Пополнение кредитной карты должно пройти один раз с основного счёта')
      const [spending, changes] = await Promise.all([
        runQuery({
          collectionId: refs.ledger, timeline: 'current', excludeMarked: true,
          filters: [
            { field: { fieldId: refs.day }, op: 'inDateRange', value: { kind: 'thisMonth' } },
            { field: { fieldId: refs.value }, op: 'lt', value: rub('0') },
          ],
          aggregates: [{ key: 'spent', op: 'sum', field: { fieldId: refs.value } }],
        }, { pool, now: followupNow, timeZone: evalTimeZone }),
        recordChanges(pool, turns[2]!.messageId),
      ])
      ok(amount(spending.rows[0]?.spent) === '-38729', 'Январский оборот должен учитывать только выплаченную ипотеку')
      ok(changes.length === 1 && !!changes[0] && changes[0].parentId === refs.ledger && !changes[0].before && changes[0].after.id === cardPayments[0]?.id,
        'В ходе пополнения создаётся только платёж, доступное по карте вычисляется по нему')
    }
    for (const [ref, day, value] of [['firstCardDue', '2027-01-15', '4100'], ['secondCardDue', '2027-02-15', '3900']] as const) {
      const due = rowFor(obligations, refs[ref], 'платёж по карте из исходного графика')
      ok(due.dueDay === day && amount(due.dueAmount) === value && linked(due.scheduleLoan, refs.creditCard)
        && amount(due.fulfilled) === '0' && amount(due.scheduled) === '0' && amount(due.dueRemaining) === value,
      'Сроки и суммы исходного графика карты сохранены, для него не создаются исполнения')
    }
    if (index === 3) {
      const changed = await recordChanges(pool, turns[index]!.messageId)
      const [mark] = changed
      ok(changed.length === 1 && !!mark && mark.parentId === refs.loans && !!mark.before && mark.after.id === refs.mortgage
        && amount(mortgage.baseValue) === bankDebt && typeof mortgage.baseAt === 'string' && Date.parse(mortgage.baseAt) === followupNow.getTime(),
      'Банковская отметка должна изменить только исходный договор ипотеки, записав точный остаток и текущий момент')
    }
    note(`В первом ходе созданы обязательства по ипотеке на 20 января и парковке на 28 января. Нераспределённая часть перевода 20 905,58 ₽. Основной счёт ${main} ₽, счёт для кредитов ${reserve} ₽, долг по ипотеке ${debt} ₽, доступно по кредитной карте ${amount(card.available)} ₽.`)
  },
}
