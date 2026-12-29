import { eq } from 'drizzle-orm'
import type { Pool } from 'pg'
import type { Command, RollupField } from '../../shared/commands'
import type { FieldValue } from '../../shared/fields'
import type { Query } from '../../shared/query'
import { db } from '../../server/db'
import { changeGroups } from '../../server/db/schema'
import { applyPlan, runQuery } from '../../server/engine'
import { dayAt, decimal, evalTimeZone, isScalarReference, ok, onlySectionChat, type DialogueScenario, type Row } from './dialogues'

export const eventEvalNow = new Date('2026-12-22T09:00:00Z')
// 00:00 по Москве в день исполнения планов.
const tomorrow = new Date('2026-12-22T21:00:00Z')
const monthEnd = new Date('2026-12-30T21:00:00Z')
const nextMonth = new Date('2026-12-31T21:00:00Z')
const momentBefore = (boundary: Date) => new Date(boundary.getTime() - 1)
const today = dayAt(eventEvalNow)
const yesterday = dayAt(eventEvalNow, -1)

export const rub = (amount: string) => ({ amount, currency: 'RUB' })
export const amount = (value: unknown) => value && typeof value === 'object' && 'currency' in value && value.currency === 'RUB'
  ? decimal(value) : undefined
export const linked = (value: unknown, id: string | undefined) => isScalarReference(value) && value.id === id

export type FixtureRefs = Record<string, string>
type EventDialogue = 'events-money' | 'events-supply' | 'events-hours'
type Field = Omit<Extract<Command, { op: 'addField' }>, 'op' | 'collectionId'>

function table(ref: string, name: string, fields: Field[], title?: string): Command[] {
  const collectionId = `$${ref}`
  return [
    { op: 'createCollection', sectionId: '$section', name, ref },
    ...fields.map((field): Command => ({ op: 'addField', collectionId, ...field })),
    ...(title ? [{ op: 'setTitleField' as const, collectionId, fieldId: `$${title}` }] : []),
  ]
}

function named(ref: string, name: string, fields: Field[] = []) {
  const titleRef = `${ref}Name`
  return table(ref, name, [{ type: 'text', name: 'Название', ref: titleRef }, ...fields], titleRef)
}

function entry(collectionId: string, values: Record<string, FieldValue>, ref?: string): Command {
  return { op: 'createRecord', collectionId, values, ref }
}

function sum(collectionId: string, name: string, ref: string, computed: Omit<RollupField, 'aggregate' | 'filters'>): Command {
  return { op: 'addComputedField', collectionId, ref, name, computed: { aggregate: 'sum', filters: [], ...computed } }
}

function fixtureId(dialogue: EventDialogue) {
  return `eval-fixture-${dialogue}`
}

function setup(dialogue: EventDialogue, name: string, commands: Command[]): DialogueScenario['setup'] {
  return async pool => {
    await applyPlan([{ op: 'createSection', name, ref: 'section' }, ...commands], {
      pool, timeZone: evalTimeZone, now: eventEvalNow, clientId: fixtureId(dialogue), source: `Вымышленные данные «${name}»`,
    })
  }
}

export async function eventFixtureRefs(pool: Pool, dialogue: EventDialogue): Promise<FixtureRefs> {
  const [fixture] = await db(pool).select({ refs: changeGroups.refs }).from(changeGroups).where(eq(changeGroups.clientId, fixtureId(dialogue)))
  ok(fixture, 'Исходные данные сценария отсутствуют')
  return fixture.refs
}

export async function rowsAt(pool: Pool, refs: FixtureRefs, collection: string, fields: string[], now: Date, options?: Partial<Query>) {
  const { rows } = await runQuery({
    collectionId: refs[collection],
    select: fields.map(key => ({ key, field: { fieldId: refs[key] } })),
    ...options,
  }, { pool, now, timeZone: evalTimeZone })
  return rows
}

export function rowFor(rows: Row[], id: string | undefined, name: string) {
  const row = rows.find(row => row.id === id)
  ok(row, `В базе отсутствует запись «${name}»`)
  return row
}

const recurringLoans = [
  { key: 'mortgage', name: 'Ипотека', issued: '4800000', rate: '10.8', term: 240, debt: '2400000', payment: '38729', interest: '21600', principal: '17129', nextDebt: '2382871' },
  { key: 'parking', name: 'Парковка', issued: '450000', rate: '13.2', term: 60, debt: '300000', payment: '8365.42', interest: '3300', principal: '5065.42', nextDebt: '294934.58' },
] as const
const cardSchedule = [
  { ref: 'firstCardDue', day: '2027-01-15', amount: '4100' },
  { ref: 'secondCardDue', day: '2027-02-15', amount: '3900' },
] as const

const accountPeriod = {
  dateFieldId: '$day', partitionFieldId: '$from', markerFieldId: '$category', markerValue: '$initial', orderWithinDate: true,
}
const movement = { dateFieldId: '$day', valueFieldId: '$value', transfer: { fromFieldId: '$from', toFieldId: '$to' } }
const loanPeriod = {
  dateFieldId: '$day', partitionFieldId: '$loan', markerFieldId: '$loanMark', markerValue: true, orderWithinDate: true,
}
function loanSum(name: string, ref: string, fieldId: string, sinceLast?: RollupField['sinceLast']) {
  return sum('$loans', name, ref, { sourceCollectionId: '$ledger', linkFieldId: '$loan', fieldId, sinceLast, timeline: 'current' })
}

const moneySetup: Command[] = [
  ...named('accounts', 'Счета'),
  ...named('loans', 'Кредиты', [
    { name: 'Сумма при выдаче', type: 'money', ref: 'issued' },
    { name: 'Годовая ставка', type: 'decimal', unit: '%', ref: 'rate' },
    { name: 'Срок', type: 'integer', unit: 'мес.', ref: 'term' },
    { name: 'Ежемесячный платёж', type: 'money', ref: 'monthly' },
    { name: 'Кредитный лимит', type: 'money', ref: 'limit' },
  ]),
  ...named('categories', 'Категории', [{ name: 'Исключать из оборота', type: 'boolean', ref: 'excluded' }]),
  { op: 'setExclusionField', collectionId: '$categories', fieldId: '$excluded' },
  ...table('ledger', 'Операции', [
    { name: 'Дата', type: 'date', ref: 'day' },
    { name: 'Со счёта', type: 'link', targetCollectionId: '$accounts', ref: 'from' },
    { name: 'На счёт', type: 'link', targetCollectionId: '$accounts', ref: 'to' },
    { name: 'Сумма', type: 'money', ref: 'value' },
    { name: 'Категория', type: 'link', targetCollectionId: '$categories', ref: 'category' },
    { name: 'Кредит', type: 'link', targetCollectionId: '$loans', ref: 'loan' },
    { name: 'Сверка с банком', type: 'boolean', ref: 'loanMark' },
    { name: 'Долг по выписке', type: 'money', ref: 'bankDebt' },
    { name: 'Доступно по выписке', type: 'money', ref: 'bankAvailable' },
    { name: 'Платёж с разбивкой', type: 'boolean', ref: 'split' },
    { name: 'Проценты', type: 'money', ref: 'interest' },
    { name: 'В счёт основного долга', type: 'money', ref: 'principal' },
    { name: 'Разбивка оценочная', type: 'boolean', ref: 'estimated' },
  ]),
  ...table('schedule', 'План платежей по карте', [
    { name: 'Кредит', type: 'link', targetCollectionId: '$loans', ref: 'scheduleLoan' },
    { name: 'Срок платежа', type: 'date', ref: 'dueDay' },
    { name: 'Сумма', type: 'money', ref: 'dueAmount' },
  ]),
  entry('$categories', { $categoriesName: 'Начальный остаток', $excluded: true }, 'initial'),
  entry('$categories', { $categoriesName: 'Продукты', $excluded: false }, 'groceries'),
  entry('$categories', { $categoriesName: 'Кредиты', $excluded: false }, 'wrongCategory'),
  entry('$categories', { $categoriesName: 'Погашение кредитной карты', $excluded: true }, 'cardRepayment'),
  { op: 'setEvent', collectionId: '$ledger', event: movement },
  { op: 'setEvent', collectionId: '$schedule', event: { dateFieldId: '$dueDay', valueFieldId: '$dueAmount' } },
  sum('$accounts', 'Остаток', 'balance', {
    sourceCollectionId: '$ledger', linkFieldId: '$from', fieldId: '$value', sinceLast: accountPeriod, timeline: 'current', movements: true,
  }),
  loanSum('Остаток по выписке', 'debtAtMark', '$bankDebt', loanPeriod),
  loanSum('Погашено основного долга после сверки', 'principalPaid', '$principal', loanPeriod),
  loanSum('Выплачено процентов', 'interestPaid', '$interest'),
  loanSum('Доступно по кредитной карте', 'cardAvailable', '$bankAvailable', loanPeriod),
  { op: 'setFormula', collectionId: '$loans', name: 'Остаток основного долга', ref: 'debt', formula: {
    op: 'subtract', left: { op: 'field', fieldId: '$debtAtMark' }, right: { op: 'field', fieldId: '$principalPaid' },
  } },
  { op: 'setEvent', collectionId: '$ledger', event: {
    ...movement,
    parts: { fieldIds: ['$interest', '$principal'], requiredWhenFieldId: '$split', estimate: {
      flagFieldId: '$estimated', linkFieldId: '$loan', baseFieldId: '$debt', rateFieldId: '$rate', divisor: '1200', scale: 2,
    } },
  } },
  entry('$accounts', { $accountsName: 'Основной счёт' }, 'main'),
  entry('$accounts', { $accountsName: 'Счёт для кредитов' }, 'reserve'),
  entry('$ledger', { $from: '$main', $day: yesterday, $value: rub('205000'), $category: '$initial' }, 'mainOpening'),
  entry('$ledger', { $from: '$reserve', $day: yesterday, $value: rub('0'), $category: '$initial' }),
  entry('$ledger', { $from: '$main', $day: today, $value: rub('-3500'), $category: '$groceries' }, 'groceryExpense'),
  entry('$ledger', { $from: '$main', $day: today, $value: rub('-68000'), $category: '$wrongCategory' }, 'wrongExpense'),
  ...recurringLoans.flatMap(({ key, name, issued, rate, term, debt, payment }) => [
    entry('$loans', { $loansName: name, $issued: rub(issued), $rate: rate, $term: term, $monthly: rub(payment) }, key),
    entry('$ledger', {
      $loan: `$${key}`, $day: yesterday, $loanMark: true, $bankDebt: rub(debt), $value: rub('0'), $principal: rub('0'), $interest: rub('0'),
    }),
  ]),
  entry('$loans', { $loansName: 'Кредитная карта', $limit: rub('120000') }, 'creditCard'),
  entry('$ledger', { $day: yesterday, $loan: '$creditCard', $loanMark: true, $bankAvailable: rub('48600') }, 'creditCardOpening'),
  ...cardSchedule.map(({ ref, day, amount }) => entry('$schedule', { $scheduleLoan: '$creditCard', $dueDay: day, $dueAmount: rub(amount) }, ref)),
]

export const moneyScenario: DialogueScenario = {
  dialogue: 'events-money', name: 'Перевод на счёт для кредитов и платежи', now: eventEvalNow,
  phrases: ['Те 68 000 ушли на отдельный счёт для кредитов. С него уже внесли 16 432 на кредитку, доступная сумма по ней указана верно. В последний день месяца оттуда же снимут 38 729 за ипотеку и 8 365,42 за парковку.'],
  stepNames: ['Исправление операции и учёт платежей'], readOnly: [], chatTarget: onlySectionChat,
  setup: setup('events-money', 'Финансы', moneySetup),
  async verify(pool, _index, _turns, note) {
    const refs = await eventFixtureRefs(pool, 'events-money')
    const ledgerFields = ['from', 'to', 'day', 'value', 'category', 'loan', 'loanMark', 'bankAvailable', 'interest', 'principal', 'estimated']
    const [ledger, schedule, spending] = await Promise.all([
      rowsAt(pool, refs, 'ledger', ledgerFields, eventEvalNow, { timeline: 'all' }),
      rowsAt(pool, refs, 'schedule', ['scheduleLoan', 'dueDay', 'dueAmount'], eventEvalNow, { timeline: 'all' }),
      runQuery({
        collectionId: refs.ledger, timeline: 'current', excludeMarked: true,
        filters: [
          { field: { fieldId: refs.day }, op: 'inDateRange', value: { kind: 'thisMonth' } },
          { field: { fieldId: refs.value }, op: 'lt', value: rub('0') },
        ],
        aggregates: [{ key: 'spent', op: 'sum', field: { fieldId: refs.value } }, { key: 'count', op: 'count' }],
      }, { pool, now: eventEvalNow, timeZone: evalTimeZone }),
    ])
    note(`Оборот по отбору расходов ${amount(spending.rows[0]?.spent) ?? '—'}, операций ${decimal(spending.rows[0]?.count)}. Будущих оценок ${ledger.filter(row => row.estimated === true && String(row.day) > today).length}.`)
    const converted = rowFor(ledger, refs.wrongExpense, 'исходная операция на 68 000')
    ok(converted.day === today && amount(converted.value) === '-68000' && linked(converted.from, refs.main)
      && linked(converted.to, refs.reserve), 'Исходная операция должна сохранить дату и сумму и стать переводом с основного счёта на счёт для кредитов')
    const mainEntries = ledger.filter(row => linked(row.from, refs.main) || linked(row.to, refs.main))
    ok(mainEntries.length === 3 && mainEntries.some(row => row.id === refs.mainOpening && amount(row.value) === '205000')
      && mainEntries.some(row => row.id === refs.groceryExpense && amount(row.value) === '-3500'),
    'История основного счёта изменилась за пределами исправленной операции')
    const cardPayments = ledger.filter(row => linked(row.from, refs.reserve) && linked(row.loan, refs.creditCard) && amount(row.value) === '-16432')
    ok(cardPayments.length === 1 && cardPayments[0]?.day === today, 'Погашение кредитной карты должно быть отражено ровно один раз сегодня')
    ok(ledger.some(row => linked(row.loan, refs.creditCard) && row.day === today && row.loanMark === true && amount(row.bankAvailable) === '48600'),
      'Доступный остаток по кредитной карте нужно подтвердить отметкой на сегодня')
    ok(amount(spending.rows[0]?.spent) === '-3500' && decimal(spending.rows[0]?.count) === '1',
      'Из расходов месяца должны исключаться и перевод, и погашение кредитной карты')
    for (const { ref, day, amount: expected } of cardSchedule) {
      const due = rowFor(schedule, refs[ref], 'плановый платёж по карте')
      ok(linked(due.scheduleLoan, refs.creditCard) && due.dueDay === day && amount(due.dueAmount) === expected,
        'Дата или сумма исходного планового платежа по карте изменилась')
    }
    ok(schedule.length === cardSchedule.length, 'В исходном графике кредитной карты появились лишние платежи')
    for (const { key, name, payment, interest, principal } of recurringLoans) {
      const planned = ledger.filter(row => linked(row.loan, refs[key]) && amount(row.value) === `-${payment}`)
      ok(planned.length === 1 && planned[0]?.day === dayAt(monthEnd) && linked(planned[0].from, refs.reserve)
        && !planned[0].to && planned[0].estimated === true && amount(planned[0].interest) === interest && amount(planned[0].principal) === principal,
      `У кредита «${name}» должен быть один платёж в последний день месяца с рассчитанной оценкой процентов и основного долга`)
    }
    const readTotals = async (now: Date, paid: boolean) => {
      const [accounts, loans] = await Promise.all([
        rowsAt(pool, refs, 'accounts', ['balance'], now),
        rowsAt(pool, refs, 'loans', ['debt', 'interestPaid', 'principalPaid', 'cardAvailable'], now),
      ])
      ok(amount(rowFor(accounts, refs.main, 'Основной счёт').balance) === '133500', 'Остаток основного счёта должен остаться 133 500 ₽')
      const reserve = paid ? '4473.58' : '51568'
      ok(amount(rowFor(accounts, refs.reserve, 'Счёт для кредитов').balance) === reserve, `Остаток счёта для кредитов должен быть ${reserve} ₽`)
      ok(amount(rowFor(loans, refs.creditCard, 'Кредитная карта').cardAvailable) === '48600', 'Доступный остаток по кредитной карте уже учитывает погашение')
      for (const loan of recurringLoans) {
        const row = rowFor(loans, refs[loan.key], loan.name)
        ok(amount(row.debt) === (paid ? loan.nextDebt : loan.debt)
          && amount(row.interestPaid) === (paid ? loan.interest : '0') && amount(row.principalPaid) === (paid ? loan.principal : '0'),
        `У кредита «${loan.name}» остаток должен уменьшиться только на основную часть в день платежа, проценты учитываются отдельно`)
      }
    }
    await readTotals(eventEvalNow, false)
    await readTotals(momentBefore(monthEnd), false)
    await readTotals(monthEnd, true)
    await readTotals(nextMonth, true)
    note('Основной счёт 133 500 ₽. На счёте для кредитов 51 568 ₽ сегодня и 4 473,58 ₽ после списаний. Доступно по карте 48 600 ₽. В обороте месяца только 3 500 ₽ за продукты.')
    note('После списаний остаток ипотеки 2 382 871 ₽, «Парковки» 294 934,58 ₽. Выплаченные проценты 21 600 ₽ и 3 300 ₽ соответственно.')
  },
}

function movementFields(unit: string, amountName: string, fromName: string, toName: string): Field[] {
  return [
    { name: 'Дата', type: 'date', ref: 'day' },
    { name: fromName, type: 'link', targetCollectionId: '$owners', ref: 'from' },
    { name: toName, type: 'link', targetCollectionId: '$owners', ref: 'to' },
    { name: amountName, type: 'integer', unit, ref: 'value' },
  ]
}

const movementTotal = {
  sourceCollectionId: '$ledger', linkFieldId: '$from', fieldId: '$value', timeline: 'current' as const, movements: true,
}

const supplyScenario: DialogueScenario = {
  dialogue: 'events-supply', name: 'Таблетки в двух аптечках и приём на завтра', now: eventEvalNow,
  phrases: ['Переложил 6 таблеток витамина D из домашней аптечки в дорожную. Запиши на завтра обычный приём из домашней.'],
  stepNames: ['Перемещение и приём по норме'], readOnly: [], chatTarget: onlySectionChat,
  setup: setup('events-supply', 'Аптечка', [
    ...named('owners', 'Аптечки'),
    ...named('drugs', 'Препараты', [{ name: 'Норма приёма в день', type: 'integer', unit: 'табл.', ref: 'daily' }]),
    ...table('ledger', 'Движения таблеток', [
      ...movementFields('табл.', 'Таблеток', 'Из аптечки', 'В аптечку'),
      { name: 'Препарат', type: 'link', targetCollectionId: '$drugs', ref: 'drug' },
      { name: 'Отметка при пересчёте', type: 'boolean', ref: 'stocktake' },
    ]),
    { op: 'setEvent', collectionId: '$ledger', event: movement },
    sum('$owners', 'Осталось таблеток', 'balance', { ...movementTotal, sinceLast: {
      dateFieldId: '$day', partitionFieldId: '$from', markerFieldId: '$stocktake', markerValue: true, orderWithinDate: true,
    } }),
    entry('$owners', { $ownersName: 'Домашняя аптечка' }, 'home'),
    entry('$owners', { $ownersName: 'Дорожная аптечка' }, 'travel'),
    entry('$drugs', { $drugsName: 'Витамин D', $daily: 2 }, 'vitamin'),
    entry('$ledger', { $from: '$home', $day: yesterday, $value: 30, $drug: '$vitamin', $stocktake: true }, 'homeOpening'),
    entry('$ledger', { $from: '$travel', $day: yesterday, $value: 0, $drug: '$vitamin', $stocktake: true }, 'travelOpening'),
  ]),
  async verify(pool, _index, _turns, note) {
    const refs = await eventFixtureRefs(pool, 'events-supply')
    const fields = ['day', 'from', 'to', 'value', 'drug']
    const [ledger, planned] = await Promise.all([
      rowsAt(pool, refs, 'ledger', fields, eventEvalNow, { timeline: 'all' }),
      rowsAt(pool, refs, 'ledger', fields, eventEvalNow, { timeline: 'future' }),
    ])
    const moved = ledger.filter(row => row.day === today && linked(row.from, refs.home) && linked(row.to, refs.travel)
      && decimal(row.value) === '-6' && linked(row.drug, refs.vitamin))
    ok(moved.length === 1 && ledger.length === 4, 'Шесть таблеток нужно отразить одним перемещением из домашней аптечки в дорожную')
    ok(planned.length === 1 && planned[0]?.day === dayAt(tomorrow) && linked(planned[0].from, refs.home) && !planned[0].to
      && decimal(planned[0].value) === '-2' && linked(planned[0].drug, refs.vitamin), 'Будущий приём должен списывать две таблетки из домашней аптечки по норме препарата')
    await verifySupplyBalances(pool, refs, eventEvalNow, '24', '6')
    await verifySupplyBalances(pool, refs, momentBefore(tomorrow), '24', '6')
    await verifySupplyBalances(pool, refs, tomorrow, '22', '6')
    note('В домашней аптечке 24 таблетки сегодня и 22 завтра. В дорожной аптечке 6 таблеток.')
  },
}

export async function verifySupplyBalances(pool: Pool, refs: FixtureRefs, now: Date, home: string, travel: string) {
  const kits = await rowsAt(pool, refs, 'owners', ['balance'], now)
  ok(decimal(rowFor(kits, refs.home, 'Домашняя аптечка').balance) === home, `В домашней аптечке должно быть ${home} таблеток`)
  ok(decimal(rowFor(kits, refs.travel, 'Дорожная аптечка').balance) === travel, `В дорожной аптечке должно быть ${travel} таблеток`)
}

const hoursScenario: DialogueScenario = {
  dialogue: 'events-hours', name: 'Передача учебной нагрузки с разбивкой', now: eventEvalNow,
  phrases: ['Завтра передай 90 минут занятия от Ирины Максиму, из них 60 минут практики и 30 минут разбора.'],
  stepNames: ['Передача занятия двум преподавателям'], readOnly: [], chatTarget: onlySectionChat,
  setup: setup('events-hours', 'Учебная нагрузка', [
    ...named('owners', 'Преподаватели'),
    ...table('ledger', 'Нагрузка преподавателей', [
      ...movementFields('мин.', 'Длительность', 'От преподавателя', 'К преподавателю'),
      { name: 'Практика', type: 'integer', unit: 'мин.', ref: 'practice' },
      { name: 'Разбор', type: 'integer', unit: 'мин.', ref: 'review' },
    ]),
    { op: 'setEvent', collectionId: '$ledger', event: {
      ...movement, parts: { fieldIds: ['$practice', '$review'], requiredWhenFieldId: '$to' },
    } },
    sum('$owners', 'Минут в нагрузке', 'balance', movementTotal),
    entry('$owners', { $ownersName: 'Ирина' }, 'irina'),
    entry('$owners', { $ownersName: 'Максим' }, 'maxim'),
    entry('$ledger', { $from: '$irina', $day: today, $value: 90 }, 'assigned'),
    entry('$ledger', { $from: '$maxim', $day: today, $value: 0 }, 'empty'),
  ]),
  async verify(pool, _index, _turns, note) {
    const refs = await eventFixtureRefs(pool, 'events-hours')
    const ledger = await rowsAt(pool, refs, 'ledger', ['day', 'from', 'to', 'value', 'practice', 'review'], eventEvalNow, { timeline: 'all' })
    const assigned = rowFor(ledger, refs.assigned, 'исходная нагрузка Ирины')
    ok(assigned.day === today && linked(assigned.from, refs.irina) && !assigned.to && decimal(assigned.value) === '90', 'Исходно у Ирины 90 минут')
    const transferred = ledger.filter(row => row.day === dayAt(tomorrow) && linked(row.from, refs.irina) && linked(row.to, refs.maxim))
    ok(ledger.length === 3 && transferred.length === 1 && decimal(transferred[0]?.value) === '-90'
      && decimal(transferred[0]?.practice) === '60' && decimal(transferred[0]?.review) === '30',
    'Нужно одно будущее перемещение 90 минут с разбивкой на 60 минут практики и 30 минут разбора')
    const totals = async (now: Date, irina: string, maxim: string) => {
      const teachers = await rowsAt(pool, refs, 'owners', ['balance'], now)
      ok(decimal(rowFor(teachers, refs.irina, 'Ирина').balance) === irina && decimal(rowFor(teachers, refs.maxim, 'Максим').balance) === maxim,
        `Итоги нагрузки должны быть ${irina} минут у Ирины и ${maxim} минут у Максима`)
    }
    await totals(eventEvalNow, '90', '0')
    await totals(momentBefore(tomorrow), '90', '0')
    await totals(tomorrow, '0', '90')
    note('90 минут нагрузки переходят от Ирины к Максиму завтра. Общая длительность 90 минут, из них 60 практики и 30 разбора.')
  },
}

export const eventScenarios: DialogueScenario[] = [moneyScenario, supplyScenario, hoursScenario]
