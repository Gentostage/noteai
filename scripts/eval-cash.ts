import { applyPlan } from '../server/engine'
import {
  calculated, checkNoTextNumbers, containsNumber, dayAt, dayValue, decimal, describeSnapshot, exactSum,
  isScalarReference, ledgers, ok, onlySectionChat, snapshot, toolRows, type DialogueScenario,
} from './eval-dialogues'

const december = dayAt(new Date()).slice(5, 7) === '12'
const expected = [
  ['80000', '300', '-40000'],
  ['78800', '300', '-40000'],
  ['69800', '400', '-40000'],
  ['69800', '400', '-43500'],
  ['59800', '400', '-33500'],
] as const
const accounts = [
  { title: 'Основная', currency: 'RUB', opening: '80000' },
  { title: 'Долларовая', currency: 'USD', opening: '300' },
  { title: 'Кредитная', currency: 'RUB', opening: '-40000' },
] as const

export const cashScenario: DialogueScenario = {
  dialogue: 'cash',
  name: 'Три счёта и расход до начального остатка',
  phrases: [
    'буду вести деньги тут. основная карта 80к, долларовая 300, кредитка долг 40к',
    '1200 такси',
    'купил 100 баксов за 9 тыс',
    'с кредитки взял продукты 3500',
    'закинул на кредитку 10к',
    december ? 'аптека 700 но это еще в ноябре было' : 'аптека 700 но это еще в прошлом месяце было',
    'какие остатки?',
    december ? 'сколько потратил в декабре без переводов и погашений?' : 'сколько потратил в этом месяце без переводов и погашений?',
  ],
  stepNames: ['Начальные остатки', 'Такси', 'Обмен валюты', 'Продукты', 'Пополнение кредитки',
    'Прошлый месяц', 'Остатки с даты ввода', 'Расходы за месяц'],
  readOnly: [6, 7],
  async setup(pool) {
    await applyPlan([{ op: 'createSection', name: 'Деньги' }], {
      pool, clientId: 'eval-cash-fixture', source: 'Пустой раздел для сценария eval',
    })
  },
  chatTarget: onlySectionChat,
  async verify(pool, index, turns, note) {
    const { datasets } = await snapshot(pool)
    describeSnapshot(datasets, note)
    checkNoTextNumbers(datasets)
    // У трёх начальных операций разные получатели. Названия таблиц, карт и порядок строк произвольны.
    const shape = [...ledgers(datasets)].find(({ ledger, amount, account }) => {
      const holders = accounts.map(({ opening }) => {
        const row = ledger.rows.find(entry => decimal(entry[amount.key]) === opening)
        const target = row?.[account.key]
        return isScalarReference(target) ? target.id : undefined
      })
      return holders.every(Boolean) && new Set(holders).size === accounts.length
    })
    ok(shape, 'Нет связанных таблиц счетов, категорий и операций')
    const { ledger, account, category, amount } = shape
    const date = ledger.fields.find(field => field.type === 'date' || field.type === 'datetime')
    ok(date, 'В операциях нет даты')
    const movements = ledger.rows.map(row => {
      const money = row[amount.key]
      const signed = decimal(money)
      const holder = row[account.key]
      const tag = row[category.key]
      const day = dayValue(row[date.key])
      ok(signed && typeof money === 'object' && money && 'currency' in money && day,
        'У каждой операции должны быть дата и денежная сумма')
      ok(isScalarReference(holder) && isScalarReference(tag), 'Операции нужны ссылки на счёт и категорию')
      return { signed, currency: money.currency, day, holder, tag }
    })
    const today = dayAt(turns[0]!.sentAt)
    const previousMonth = dayAt(new Date(today.slice(0, 7) + '-01T12:00:00Z'), -1).slice(0, 7)
    const turn = turns[index]!
    const queried = toolRows(turn, 'runQuery')
    const accountIds = new Set<string>()
    const balances = expected[Math.min(index, expected.length - 1)]!
    for (const [position, { title, currency, opening }] of accounts.entries()) {
      const initial = movements.find(item => item.signed === opening && item.currency === currency)
      ok(initial?.day === today, `${title}. Нет начальной операции на дату ввода`)
      accountIds.add(initial.holder.id)
      const related = movements.filter(item => item.holder.id === initial.holder.id)
      ok(related.every(item => item.currency === currency), `${title}. Неверная валюта операции`)
      const active = related.filter(item => item.day >= initial.day)
      const balance = await exactSum(pool, active.map(item => item.signed))
      const target = balances[position]!
      note(`${title}. С ${initial.day} сумма ${balance} ${currency}, ожидается ${target}.`)
      ok(balance === target, `${title}. Остаток с даты ввода неверен`)
      if (index === 6) {
        ok(containsNumber(queried, target), `${title}. В запросах нет правильного остатка`)
      }
      if (position === 0 && index >= 5) {
        const past = related.filter(item => item.day.slice(0, 7) === previousMonth)
        const sum = await exactSum(pool, past.map(item => item.signed))
        note(`За ${previousMonth} сумма ${sum} RUB.`)
        ok(sum === '-700', 'В прошлом месяце не найден расход 700 по основной карте')
      }
    }
    ok(accountIds.size === 3 && movements.every(item => accountIds.has(item.holder.id)), 'Операции привязаны к неверным счетам')
    ok(movements.length === [3, 4, 6, 7, 9, 10, 10, 10][index], 'Есть пропущенные или лишние операции')
    if (index === 7) {
      ok(queried.length > 0 && ['4700', '-4700'].some(total =>
        containsNumber(queried, total) || calculated(turn, total)), 'Нет расчёта расходов 4700 без переводов и обмена')
      note('Расходы 4700 подтверждены инструментами.')
    }
  },
}
