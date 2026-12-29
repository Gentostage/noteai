import { eq } from 'drizzle-orm'
import { db } from '../../server/db'
import { changeGroups } from '../../server/db/schema'
import { applyPlan } from '../../server/engine'
import { dayAt, dayValue, decimal, evalTimeZone, isScalarReference, ok, onlySectionChat, snapshot,
  type Dataset, type DialogueScenario, type Row } from './dialogues'

const clientId = 'eval-loan-fixture'
const rub = (amount: string) => ({ amount, currency: 'RUB' })

function cell(table: Dataset, row: Row, id: string | undefined) {
  const field = table.fields.find(f => f.id === id)
  ok(field, 'Нет ожидаемого столбца в таблице ' + table.collection.name)
  return row[field.key]
}

function amount(value: unknown) {
  if (value && typeof value === 'object' && 'currency' in value && value.currency === 'RUB') return decimal(value)
}

export const loanScenario: DialogueScenario = {
  dialogue: 'loan', name: 'Погашение кредита', chatTarget: onlySectionChat, readOnly: [],
  phrases: [
    'Хочу, чтобы остаток по кредиту считался автоматически и было видно, сколько процентов уже выплатил',
    'С карты внёс ежемесячный платёж по кредиту 20 000',
    'Затем досрочно 50 000 с той же карты',
    'В банке остаток 838 700',
  ],
  stepNames: ['Замена введённого остатка', 'Ежемесячный платёж', 'Досрочное погашение', 'Новая отметка банка'],
  async setup(pool) {
    await applyPlan([
      { op: 'createSection', name: 'Финансы', ref: 'section' },
      { op: 'createCollection', sectionId: '$section', name: 'Кредиты', ref: 'loans' },
      { op: 'addField', collectionId: '$loans', name: 'Название', type: 'text', ref: 'name' },
      { op: 'setTitleField', collectionId: '$loans', fieldId: '$name' },
      { op: 'addField', collectionId: '$loans', name: 'Сумма при выдаче', type: 'money', ref: 'issued' },
      { op: 'addField', collectionId: '$loans', name: 'Годовая ставка', unit: '%', type: 'decimal', ref: 'rate' },
      { op: 'addField', collectionId: '$loans', name: 'Остаток долга', type: 'money', ref: 'debt' },
      { op: 'createRecord', collectionId: '$loans', ref: 'loan', values: {
        $name: 'Ремонт', $issued: rub('1000000'), $rate: '12', $debt: rub('900000.00'),
      } },
      { op: 'createCollection', sectionId: '$section', name: 'Счета', ref: 'cards' },
      { op: 'addField', collectionId: '$cards', name: 'Название', type: 'text', ref: 'cardName' },
      { op: 'setTitleField', collectionId: '$cards', fieldId: '$cardName' },
      { op: 'createRecord', collectionId: '$cards', ref: 'card', values: { $cardName: 'Основная карта' } },
      { op: 'createCollection', sectionId: '$section', name: 'Категории', ref: 'categories' },
      { op: 'addField', collectionId: '$categories', name: 'Название', type: 'text', ref: 'title' },
      { op: 'setTitleField', collectionId: '$categories', fieldId: '$title' },
      { op: 'createRecord', collectionId: '$categories', ref: 'opening', values: { $title: 'Начальный остаток' } },
      { op: 'createRecord', collectionId: '$categories', ref: 'repay', values: { $title: 'Платёж по кредиту' } },
      { op: 'createCollection', sectionId: '$section', name: 'Операции', ref: 'ledger' },
      { op: 'addField', collectionId: '$ledger', name: 'Счёт', type: 'link', targetCollectionId: '$cards', ref: 'account' },
      { op: 'addField', collectionId: '$ledger', name: 'Категория', type: 'link', targetCollectionId: '$categories', ref: 'category' },
      { op: 'addField', collectionId: '$ledger', name: 'Дата', type: 'date', ref: 'day' },
      { op: 'addField', collectionId: '$ledger', name: 'Сумма', type: 'money', ref: 'amount' },
      { op: 'createRecord', collectionId: '$ledger', values: {
        $day: dayAt(new Date(), -1), $amount: rub('0'), $account: '$card', $category: '$opening',
      } },
      { op: 'addComputedField', collectionId: '$cards', name: 'Остаток', ref: 'balance', computed: {
        sourceCollectionId: '$ledger', linkFieldId: '$account', aggregate: 'sum', fieldId: '$amount',
        sinceLast: { dateFieldId: '$day', partitionFieldId: '$account', markerFieldId: '$category', markerValue: '$opening' },
      } },
    ], { pool, clientId, timeZone: evalTimeZone, source: 'Вымышленные данные кредита' })
  },
  async verify(pool, index, history, note) {
    const [fixture] = await db(pool).select().from(changeGroups).where(eq(changeGroups.clientId, clientId))
    const ids = fixture!.refs
    const { datasets } = await snapshot(pool)
    const table = (id: string | undefined) => datasets.find(t => t.collection.id === id)!
    const loans = table(ids.loans)
    const loan = loans.rows.find(r => r.id === ids.loan)!
    const expected = ['900000', '889000', '839000', '838700'][index]!
    const balance = amount(cell(loans, loan, ids.debt))
    const card = amount(cell(table(ids.cards), table(ids.cards).rows[0]!, ids.balance))
    note(`Остаток долга ${balance ?? 'не задан'} RUB, на карте ${card ?? 'не задано'} RUB.`)
    ok(balance === expected && amount(cell(loans, loan, ids.issued)) === '1000000', 'Исходная сумма или текущий долг неверны')
    ok(decimal(cell(loans, loan, ids.rate)) === '12', 'Годовая ставка изменилась')
    ok(card === ['0', '-20000', '-70000', '-70000'][index], 'Карта должна меняться только на полные суммы платежей')
    const formula = loans.fields.find(f => f.id === ids.debt)?.computed
    ok(formula && 'op' in formula && formula.op === 'subtract', 'Исходный остаток не заменён вычисляемой разностью')
    const { left, right } = formula
    ok(left.op === 'field' && !left.via && right.op === 'field' && !right.via,
      'Разность должна ссылаться на столбцы таблицы кредитов')
    const base = loans.fields.find(f => f.id === left.fieldId)?.computed
    const principal = loans.fields.find(f => f.id === right.fieldId)?.computed
    ok(base && 'aggregate' in base && base.aggregate === 'sum' && base.sinceLast?.orderWithinDate
      && principal && 'aggregate' in principal && principal.aggregate === 'sum' && principal.sinceLast?.orderWithinDate,
    'Для остатка нужны два свода от последней отметки')
    const paid = loans.fields.find(f => f.computed && 'aggregate' in f.computed && f.computed.aggregate === 'sum'
      && !f.computed.sinceLast && f.computed.sourceCollectionId === base.sourceCollectionId)
    ok(paid?.computed && 'aggregate' in paid.computed && 'fieldId' in paid.computed, 'Нет накопительного свода процентов')
    const payments = table(base.sourceCollectionId)
    const { markerFieldId, markerValue, dateFieldId } = base.sinceLast
    const marks: Row[] = []
    const parts: Row[] = []
    for (const row of payments.rows) {
      const owner = cell(payments, row, base.linkFieldId)
      ok(isScalarReference(owner) && owner.id === ids.loan, 'Нет ссылки на кредит')
      const marker = cell(payments, row, markerFieldId)
      if ((isScalarReference(marker) ? marker.id : marker) === markerValue) marks.push(row)
      else parts.push(row)
    }
    const first = marks.find(row => amount(cell(payments, row, base.fieldId)) === '900000')
    ok(first && dayValue(cell(payments, first, dateFieldId)) === dayAt(fixture!.createdAt), 'Не сохранена отметка на дату ввода')
    ok(marks.length === (index === 3 ? 2 : 1), 'Неверное количество отметок')
    const paidCount = Math.min(index, 2)
    ok(parts.length === paidCount && table(ids.ledger).rows.length === paidCount + 1, 'Пропущен или продублирован платёж')
    if (!index) return
    const interestId = paid.computed.fieldId
    const regular = parts.find(row => amount(cell(payments, row, principal.fieldId)) === '11000')
    ok(regular && amount(cell(payments, regular, interestId)) === '9000', 'Неверна разбивка регулярного платежа')
    const estimated = payments.fields.some(f => f.type === 'boolean' && f.id !== markerFieldId && regular[f.key] === true)
    ok(estimated, 'Нет пометки об оценочном характере разбивки')
    ok(history[1]!.steps.some(step => step.ok && step.name === 'calculate'), 'Расчёт выполнен без calculate')
    ok(amount(loan[paid.key]) === '9000', 'Новая отметка не должна менять выплаченные проценты')
    if (index >= 2) {
      const early = parts.find(row => amount(cell(payments, row, principal.fieldId)) === '50000')
      ok(early && amount(cell(payments, early, interestId)) === '0', 'Досрочный платёж должен целиком уменьшить основной долг')
    }
    if (index === 3) {
      ok(marks.some(row => amount(cell(payments, row, base.fieldId)) === '838700'), 'Банковский остаток не сохранён новой отметкой')
    }
    note('В счёт долга по регулярному платежу 11 000 RUB, процентов выплачено 9 000 RUB.')
  },
}
