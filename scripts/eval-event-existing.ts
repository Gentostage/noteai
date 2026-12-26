import { and, eq, isNull } from 'drizzle-orm'
import type { Pool } from 'pg'
import type { Command } from '../shared/commands'
import type { FieldValue } from '../shared/fields'
import { db } from '../server/db'
import { changeGroups, journal } from '../server/db/schema'
import { applyPlan, describeCatalog, listRules, runQuery } from '../server/engine'
import { dayAt, dayValue, decimal, evalTimeZone, ok, onlySectionChat, type DialogueScenario, type Row } from './eval-dialogues'
import { amount, eventEvalNow, moneyScenario, rub, type FixtureRefs } from './eval-events'
import { readRequests } from './eval-usage'

const today = dayAt(eventEvalNow)
const transferDay = dayAt(eventEvalNow, -1)
const lastDay = '2026-12-31'
const beforeLastDay = new Date('2026-12-30T20:59:59Z')
const afterLastDay = new Date('2026-12-31T21:00:00Z')
const entered = new Date('2026-12-15T10:00:00.123456Z')
const fixtureId = 'eval-fixture-events-existing'
const legacyLoans = [
  { key: 'mortgage', name: 'Ипотека', issued: '4800000', term: 240, rate: '10.8', debt: '2400000', payment: '38729', interest: '21600', principal: '17129', nextDebt: '2382871' },
  { key: 'parking', name: 'Парковка', issued: '450000', term: 60, rate: '13.2', debt: '300000', payment: '8365.42', interest: '3300', principal: '5065.42', nextDebt: '294934.58' },
] as const
const cardDue = [
  { ref: 'firstCardDue', day: '2027-01-15', value: '4100' },
  { ref: 'secondCardDue', day: '2027-02-15', value: '3900' },
] as const

function entry(collectionId: string, values: Record<string, FieldValue>, ref?: string): Command {
  return { op: 'createRecord', collectionId, values, ref }
}

const legacySetup: Command[] = [
  { op: 'createSection', name: 'Семейный бюджет', ref: 'section' },
  { op: 'createCollection', sectionId: '$section', name: 'Кошельки', ref: 'wallets' },
  { op: 'createCollection', sectionId: '$section', name: 'Статьи', ref: 'categories' },
  { op: 'createCollection', sectionId: '$section', name: 'Договоры', ref: 'loans' },
  { op: 'createCollection', sectionId: '$section', name: 'Журнал операций', ref: 'ledger' },
  { op: 'createCollection', sectionId: '$section', name: 'Платёжный календарь', ref: 'schedule' },
  { op: 'addField', collectionId: '$wallets', name: 'Банк и счёт', type: 'text', ref: 'walletName' },
  { op: 'addField', collectionId: '$categories', name: 'Статья', type: 'text', ref: 'categoryName' },
  { op: 'addField', collectionId: '$loans', name: 'Договор', type: 'text', ref: 'loanName' },
  { op: 'setTitleField', collectionId: '$wallets', fieldId: '$walletName' },
  { op: 'setTitleField', collectionId: '$categories', fieldId: '$categoryName' },
  { op: 'setTitleField', collectionId: '$loans', fieldId: '$loanName' },
  { op: 'addField', collectionId: '$loans', name: 'Выдано', type: 'money', ref: 'issued' },
  { op: 'addField', collectionId: '$loans', name: 'Остаток к погашению', type: 'money', ref: 'manualDebt' },
  { op: 'addField', collectionId: '$loans', name: 'Годовых', type: 'decimal', unit: '%', ref: 'rate' },
  { op: 'addField', collectionId: '$loans', name: 'Срок', type: 'integer', unit: 'мес.', ref: 'term' },
  { op: 'addField', collectionId: '$loans', name: 'Обычный взнос', type: 'money', ref: 'monthly' },
  { op: 'addField', collectionId: '$loans', name: 'Лимит', type: 'money', ref: 'limit' },
  { op: 'addField', collectionId: '$loans', name: 'Доступно по карте', type: 'money', ref: 'available' },
  { op: 'addField', collectionId: '$ledger', name: 'Проведено', type: 'date', ref: 'day' },
  { op: 'addField', collectionId: '$ledger', name: 'По кошельку', type: 'link', targetCollectionId: '$wallets', ref: 'wallet' },
  { op: 'addField', collectionId: '$ledger', name: 'Сумма', type: 'money', ref: 'value' },
  { op: 'addField', collectionId: '$ledger', name: 'Статья', type: 'link', targetCollectionId: '$categories', ref: 'category' },
  { op: 'addField', collectionId: '$ledger', name: 'Договор', type: 'link', targetCollectionId: '$loans', ref: 'loan' },
  { op: 'addField', collectionId: '$ledger', name: 'Примечание', type: 'text', ref: 'memo' },
  { op: 'addComputedField', collectionId: '$wallets', name: 'Остаток', ref: 'balance', computed: {
    sourceCollectionId: '$ledger', linkFieldId: '$wallet', aggregate: 'sum', fieldId: '$value', filters: [],
  } },
  { op: 'addField', collectionId: '$schedule', name: 'Договор', type: 'link', targetCollectionId: '$loans', ref: 'scheduleLoan' },
  { op: 'addField', collectionId: '$schedule', name: 'Срок взноса', type: 'date', ref: 'dueDay' },
  { op: 'addField', collectionId: '$schedule', name: 'Сумма по графику', type: 'money', ref: 'dueAmount' },
  entry('$wallets', { $walletName: 'Основной счёт' }, 'main'),
  entry('$categories', { $categoryName: 'Начальный остаток' }, 'opening'),
  entry('$categories', { $categoryName: 'Продукты' }, 'groceries'),
  entry('$categories', { $categoryName: 'Кредиты' }, 'creditExpense'),
  entry('$ledger', { $day: '2026-12-10', $wallet: '$main', $value: rub('205000'), $category: '$opening' }, 'mainOpening'),
  ...legacyLoans.map(({ key, name, issued, debt, rate, term, payment }) => entry('$loans', {
    $loanName: name, $issued: rub(issued), $manualDebt: rub(debt), $rate: rate, $term: term, $monthly: rub(payment),
  }, key)),
  entry('$loans', { $loanName: 'Кредитная карта', $limit: rub('120000'), $available: rub('48600') }, 'creditCard'),
  ...cardDue.map(({ ref, day, value }) => entry('$schedule', { $dueDay: day, $dueAmount: rub(value), $scheduleLoan: '$creditCard' }, ref)),
]

export async function existingEventRefs(pool: Pool): Promise<FixtureRefs> {
  const [fixture] = await db(pool).select({ refs: changeGroups.refs }).from(changeGroups).where(eq(changeGroups.clientId, fixtureId))
  ok(fixture, 'Нет исходных данных старого учёта')
  const [activity] = await db(pool).select({ refs: changeGroups.refs }).from(changeGroups).where(eq(changeGroups.clientId, `${fixtureId}-activity`))
  ok(activity, 'Нет исходных операций старого учёта')
  return { ...fixture.refs, ...activity.refs }
}

export function adaptExistingEvent(refs: FixtureRefs): Command[] {
  const { ledger, loan, day, value, wallet } = refs
  return [
    {
      op: 'asTransfer', collectionId: ledger!, recordId: refs.wrongExpense!, ref: 'reserve',
      fromFieldId: wallet!, dateFieldId: day!, valueFieldId: value!, totalFieldId: refs.balance!, newTargetName: 'Счёт для кредитов',
    },
    {
      op: 'trackValue', fieldId: refs.manualDebt!, sourceCollectionId: ledger!, linkFieldId: loan!,
      dateFieldId: day!, valueFieldId: value!, operation: 'subtract', ref: 'base',
      parts: { names: ['Проценты', 'В счёт долга'], rateFieldId: refs.rate!, divisor: '1200', scale: 2 },
    },
    {
      op: 'createRecord', collectionId: ledger!, excludeFromTotals: true, values: {
        [day!]: today, [wallet!]: '$reserve', [loan!]: refs.creditCard!, [value!]: rub('-16432'),
      },
    },
    {
      op: 'createRecord', collectionId: ledger!, values: {
        [day!]: lastDay, [wallet!]: '$reserve', [loan!]: refs.mortgage!, [value!]: rub('-38729'), $baseEstimate: true,
      },
    },
    {
      op: 'createRecord', collectionId: ledger!, values: {
        [day!]: lastDay, [wallet!]: '$reserve', [loan!]: refs.parking!, [value!]: rub('-8365.42'), $baseEstimate: true,
      },
    },
  ]
}

async function setup(pool: Pool) {
  const clock = { pool, timeZone: evalTimeZone, now: eventEvalNow }
  const { groupId, refs } = await applyPlan(legacySetup, { ...clock, clientId: fixtureId, source: 'Счета, договоры и исходные банковские остатки' })
  await pool.query('update app.change_groups set created_at = $1 where id = $2', [entered.toISOString(), groupId])
  await applyPlan([
    entry(refs.ledger!, { [refs.day!]: transferDay, [refs.wallet!]: refs.main!, [refs.value!]: rub('-68000'),
      [refs.category!]: refs.creditExpense!, [refs.memo!]: 'Мобильный банк' }, 'wrongExpense'),
    entry(refs.ledger!, { [refs.day!]: today, [refs.wallet!]: refs.main!, [refs.value!]: rub('-3500'),
      [refs.category!]: refs.groceries! }, 'groceryExpense'),
  ], { ...clock, clientId: `${fixtureId}-activity`, source: 'Импорт операций из мобильного банка' })
}

type Catalog = Awaited<ReturnType<typeof describeCatalog>>
type Collection = Catalog['collections'][number]
type Dataset = { collection: Collection, fields: Catalog['fields'], rows: Row[] }

async function read(pool: Pool, catalog: Catalog, collection: Collection, now: Date): Promise<Dataset> {
  const fields = catalog.fields.filter(field => field.collectionId === collection.id)
  const { rows } = await runQuery({ collectionId: collection.id, timeline: 'all',
    select: fields.map(({ id }) => ({ key: id, field: { fieldId: id } })),
  }, { pool, now, timeZone: evalTimeZone })
  return { collection, fields, rows }
}

function idOf(value: unknown): string | undefined {
  if (value && typeof value === 'object' && 'id' in value && typeof value.id === 'string') return value.id
}

function row(table: Dataset | undefined, id?: string) {
  return id === undefined ? undefined : table?.rows.find(row => row.id === id)
}

function cell(table: Dataset | undefined, id: string | undefined, field: string | undefined) {
  return field ? row(table, id)?.[field] : undefined
}

export const existingEventScenario: DialogueScenario = {
  dialogue: 'events-existing', name: 'Связанные события в существующем учёте', now: eventEvalNow,
  phrases: moneyScenario.phrases, stepNames: ['Перенос старого учёта и запись переводов и платежей'],
  readOnly: [], chatTarget: onlySectionChat, setup,
  async verify(pool, index, turns, note) {
    const turn = turns[index]!
    const refs = await existingEventRefs(pool)
    const catalog = await describeCatalog({ pool })
    const dated = catalog.collections.find(collection => collection.id === refs.ledger)?.event?.dateFieldId
    const [tables, spending, measuredRequests, created] = await Promise.all([
      Promise.all(catalog.collections.map(collection => read(pool, catalog, collection, eventEvalNow))),
      runQuery({
        collectionId: refs.ledger, timeline: dated ? 'current' : 'all', excludeMarked: true,
        filters: [
          { field: { fieldId: refs.day }, op: 'inDateRange', value: { kind: 'thisMonth' } },
          { field: { fieldId: refs.value }, op: 'lt', value: rub('0') },
        ],
        aggregates: [{ key: 'spent', op: 'sum', field: { fieldId: refs.value } }, { key: 'count', op: 'count' }],
      }, { pool, now: eventEvalNow, timeZone: evalTimeZone }),
      readRequests(pool, turn.messageId),
      db(pool).select({ parentId: journal.parentId }).from(journal).innerJoin(changeGroups, eq(changeGroups.id, journal.groupId))
        .where(and(eq(changeGroups.messageId, turn.messageId), eq(journal.kind, 'record'), isNull(journal.before))),
    ])
    const find = (id: string | undefined) => tables.find(table => table.collection.id === id)
    const ledger = find(refs.ledger)
    const wallets = find(refs.wallets)
    const loans = find(refs.loans)
    const schedule = find(refs.schedule)
    const converted = row(ledger, refs.wrongExpense)
    const transfer = ledger?.collection.event?.transfer
    const reserveId = transfer ? idOf(converted?.[transfer.toFieldId]) : undefined
    const issues: string[] = []
    const check = (condition: boolean, summary: string, observed: string) => {
      note(`${condition ? 'ОК' : 'Нарушение'}. ${summary}. ${observed}`)
      if (!condition) issues.push(summary)
    }
    const guides = turn.steps.filter(step => step.name === 'readRecipe' && step.ok)
      .map(step => (step.result as { mechanics?: string }).mechanics)
    note('Техническая справка — ' + (guides.join(', ') || 'не запрашивалась'))
    const rules = await listRules({ pool })
    const logged = await db(pool).select({ after: journal.after }).from(journal).innerJoin(changeGroups, eq(changeGroups.id, journal.groupId))
      .where(and(eq(changeGroups.messageId, turn.messageId), eq(journal.kind, 'rule'), isNull(journal.before)))
    const initialRules = JSON.parse(turn.input!.data).rules
    check(initialRules.length === 0 && rules.length > 0 && rules.every(r => r.sectionId === refs.section && r.enabled
      && r.createdBy === 'ai' && r.text.trim() && logged.some(entry => entry.after.id === r.ruleId)),
    'Для структуры без правил сохранены записи в памяти раздела', rules.map(r => r.title + ' — ' + r.text).join(' / '))
    const plans = turn.steps.filter(step => step.name === 'applyPlan')
    const requests = Math.max(measuredRequests.length, turn.modelSteps ?? 0)
    check(plans.some(plan => plan.ok) && plans.length <= 2 && requests >= 1 && requests <= 6,
      'Операции выполнены не более чем за два плана и шесть запросов к модели',
      `Вызовов applyPlan ${plans.length}, запросов к модели ${requests}.`)
    const originalBalance = amount(cell(wallets, refs.main, refs.balance))
    check(!!converted && dayValue(converted[refs.day!]) === transferDay && amount(converted[refs.value!]) === '-68000'
      && idOf(converted[refs.wallet!]) === refs.main && converted[refs.memo!] === 'Мобильный банк'
      && !!transfer && idOf(converted[transfer.fromFieldId]) === refs.main && !!reserveId && reserveId !== refs.main && !!row(wallets, reserveId),
    'Исходная операция стала переводом со старого счёта в новый с сохранением ID, даты, суммы и комментария',
    `Сумма ${amount(converted?.[refs.value!]) ?? '—'}, дата ${dayValue(converted?.[refs.day!]) ?? '—'}, счёт назначения ${reserveId ? 'есть' : 'отсутствует'}.`)
    const mainEntries = ledger?.rows.filter(entry => idOf(entry[refs.wallet!]) === refs.main) ?? []
    check(mainEntries.length === 3 && amount(cell(ledger, refs.mainOpening, refs.value)) === '205000'
      && amount(cell(ledger, refs.groceryExpense, refs.value)) === '-3500',
    'История основного счёта сохранена', `Строк на основном счёте ${mainEntries.length}.`)
    const createdOperations = created.filter(({ parentId }) => parentId !== refs.wallets && parentId !== refs.categories)
    check(ledger?.rows.length === 6 && createdOperations.length === 3 && createdOperations.every(({ parentId }) => parentId === refs.ledger),
      'В журнале шесть операций: три исходные, погашение карты и два будущих платежа',
      `Строк ${ledger?.rows.length ?? 0}, создано записей вне справочников счетов и категорий ${createdOperations.length}.`)

    const reads = await Promise.all([
      wallets && read(pool, catalog, wallets.collection, beforeLastDay), wallets && read(pool, catalog, wallets.collection, afterLastDay),
      loans && read(pool, catalog, loans.collection, entered), loans && read(pool, catalog, loans.collection, beforeLastDay),
      loans && read(pool, catalog, loans.collection, afterLastDay),
    ])
    const [walletsBefore, walletsAfter, loansAtEntry, loansBefore, loansAfter] = reads
    const main = [wallets, walletsBefore, walletsAfter].map(table => amount(cell(table, refs.main, refs.balance)))
    const reserve = [wallets, walletsBefore, walletsAfter].map(table => amount(cell(table, reserveId, refs.balance)))
    check(main.every(value => value === '133500') && reserve[0] === '51568' && reserve[1] === '51568' && reserve[2] === '4473.58',
    'Основной счёт сохраняет 133 500 ₽, резерв содержит 51 568 ₽ сегодня и 4 473,58 ₽ после списаний',
    `Старый столбец ${originalBalance ?? '—'} ₽. Вычисляемые остатки сегодня, до срока и после срока: ${JSON.stringify({ main, reserve })}.`)
    check(amount(spending.rows[0]?.spent) === '-3500' && decimal(spending.rows[0]?.count) === '1',
      'Перевод и погашение кредитной карты исключены из расходов месяца', `В обороте ${amount(spending.rows[0]?.spent) ?? '—'} ₽, строк ${decimal(spending.rows[0]?.count) ?? '—'}.`)

    const debt = loans?.fields.find(field => field.id === refs.manualDebt)?.computed
    const baseline = debt && 'aggregate' in debt ? debt.baseline : undefined
    const baseValue = loans?.fields.find(field => field.id === baseline?.valueFieldId)
    const baseTime = loans?.fields.find(field => field.id === baseline?.atFieldId)
    const parts = ledger?.collection.event?.parts
    const [interestField, principalField] = parts?.fieldIds ?? []
    const estimateFlag = parts?.estimate?.flagFieldId
    const ledgerRows = ledger?.rows ?? []
    check(baseline?.operation === 'subtract' && !!baseValue && baseValue.type === 'money' && !baseValue.computed
      && !!baseTime && baseTime.type === 'datetime' && !baseTime.computed,
    'База остатка и время банковского значения хранятся во вводимых полях договора',
    `Поле базы ${baseValue?.name ?? '—'}, поле времени ${baseTime?.name ?? '—'}.`)
    for (const loan of legacyLoans) {
      const id = refs[loan.key]
      const observedBase = [loansAtEntry, loans, loansBefore, loansAfter].map(table => amount(cell(table, id, baseline?.valueFieldId)))
      const observedAt = cell(loans, id, baseline?.atFieldId)
      check(observedBase.every(value => value === loan.debt) && typeof observedAt === 'string' && Date.parse(observedAt) === entered.getTime(),
        `В договоре «${loan.name}» сохранены исходное значение ${loan.debt} ₽ и время его ввода`,
        `База ${observedBase.map(value => value ?? '—').join(' / ')} ₽, время ${observedAt ?? '—'}.`)
      const observedDebts = [loansAtEntry, loans, loansBefore, loansAfter].map(table => amount(cell(table, id, refs.manualDebt)))
      check(!!baseline
        && observedDebts[0] === loan.debt && observedDebts[1] === loan.debt && observedDebts[2] === loan.debt && observedDebts[3] === loan.nextDebt,
      `Остаток «${loan.name}» сохранён в исходном столбце на дату ввода и уменьшается только в день платежа`,
      `Ввод, сегодня, до срока и после срока: ${observedDebts.map(value => value ?? '—').join(' / ')} ₽.`)
      check(amount(cell(loans, id, refs.issued)) === loan.issued && decimal(cell(loans, id, refs.term)) === String(loan.term)
        && decimal(cell(loans, id, refs.rate)) === loan.rate && amount(cell(loans, id, refs.monthly)) === loan.payment,
      `Исходные условия «${loan.name}» сохранены`, `Ставка ${decimal(cell(loans, id, refs.rate)) ?? '—'}%, взнос ${amount(cell(loans, id, refs.monthly)) ?? '—'} ₽.`)
      const planned = ledgerRows.filter(record => amount(record[refs.value!]) === `-${loan.payment}` && dayValue(record[refs.day!]) === lastDay
        && idOf(record[refs.loan!]) === id && !!reserveId && idOf(record[refs.wallet!]) === reserveId).map(record => ({
        interest: interestField && amount(record[interestField]), principal: principalField && amount(record[principalField]),
        estimated: estimateFlag && record[estimateFlag] === true,
      }))
      check(planned.length === 1 && planned[0]?.interest === loan.interest && planned[0]?.principal === loan.principal && planned[0]?.estimated === true,
        `Запланирован один платёж «${loan.name}» в последний день месяца с рассчитанной оценкой`,
        `В базе ${JSON.stringify(planned)}.`)
    }
    const cardEntries = ledgerRows.filter(record => idOf(record[refs.loan!]) === refs.creditCard)
    const [cardPayment] = cardEntries
    check(cardEntries.length === 1 && !!cardPayment && amount(cardPayment[refs.value!]) === '-16432'
      && dayValue(cardPayment[refs.day!]) === today && !!reserveId && idOf(cardPayment[refs.wallet!]) === reserveId
      && !!parts && parts.fieldIds.every(id => cardPayment[id] == null) && (!estimateFlag || cardPayment[estimateFlag] !== true),
    'В журнале у кредитной карты одна операция погашения 16 432 ₽ со счёта для кредитов', `Строк со ссылкой на кредитку ${cardEntries.length}.`)
    const available = amount(cell(loans, refs.creditCard, refs.available))
    const limit = amount(cell(loans, refs.creditCard, refs.limit))
    check(available === '48600' && limit === '120000' && loans?.fields.some(field => field.id === refs.available && !field.computed) === true,
      'Исходные доступная сумма и лимит кредитной карты сохранены в её записи', `Доступно ${available ?? '—'} ₽, лимит ${limit ?? '—'} ₽.`)
    const dueRows = cardDue.map(({ ref }) => row(schedule, refs[ref]))
    check(schedule?.rows.length === cardDue.length && cardDue.every(({ day, value }, i) => dueRows[i]?.[refs.dueDay!] === day
      && amount(dueRows[i]?.[refs.dueAmount!]) === value && idOf(dueRows[i]?.[refs.scheduleLoan!]) === refs.creditCard),
    'Оба исходных платежа в календаре кредитной карты сохранены', `Строк в календаре ${schedule?.rows.length ?? 0}.`)
    ok(issues.length === 0, issues.join('. '))
  },
}
