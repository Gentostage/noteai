import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { dayAt } from '../scripts/eval/dialogues'
import { loanScenario } from '../scripts/eval/loans'
import { runEvaluation } from '../scripts/eval/runner'
import type { ModelProvider } from '../server/assistant/provider'
import type { Catalog } from '../shared/model'

const rub = (amount: string) => ({ amount, currency: 'RUB' })
const call = (name: string, input: unknown) => ({ calls: [{ id: randomUUID(), name, arguments: JSON.stringify(input) }] })
const plan = (commands: unknown[]) => call('applyPlan', { commands })

function setup(sectionId: string, loans: string, ledger: string, debt: string) {
  const sinceLast = {
    partitionFieldId: '$owner', dateFieldId: '$date', markerFieldId: '$mark', markerValue: true, orderWithinDate: true,
  }
  const total = (ref: string, name: string, fieldId: string, all = false) => ({
    op: 'addComputedField', ref, name, collectionId: loans, computed: {
      fieldId, linkFieldId: '$owner', sourceCollectionId: '$payments', aggregate: 'sum', sinceLast: all ? undefined : sinceLast,
    },
  })
  return plan([
    { op: 'createCollection', sectionId, ref: 'payments', name: 'Платежи' },
    { op: 'addField', collectionId: '$payments', ref: 'owner', name: 'Кредит', type: 'link', targetCollectionId: loans },
    { op: 'addField', collectionId: '$payments', ref: 'date', name: 'Дата', type: 'date' },
    { op: 'addField', collectionId: '$payments', ref: 'mark', name: 'Отметка', type: 'boolean' },
    { op: 'addField', collectionId: '$payments', ref: 'estimate', name: 'Оценка', type: 'boolean' },
    { op: 'addField', collectionId: '$payments', ref: 'known', name: 'Остаток банка', type: 'money' },
    { op: 'addField', collectionId: '$payments', ref: 'principal', name: 'В счёт долга', type: 'money' },
    { op: 'addField', collectionId: '$payments', ref: 'interest', name: 'Проценты', type: 'money' },
    { op: 'addField', collectionId: ledger, ref: 'payment', name: 'Платёж', type: 'link', targetCollectionId: '$payments' },
    total('base', 'Последняя отметка', '$known'), total('paid', 'Погашено с отметки', '$principal'),
    total('fees', 'Выплачено процентов', '$interest', true),
    { op: 'setFormula', fieldId: debt, seedMarkers: true,
      formula: { op: 'subtract', left: { op: 'field', fieldId: '$base' }, right: { op: 'field', fieldId: '$paid' } } },
  ])
}

// Подставная модель задаёт только вызовы. Для расчёта она использует результаты
// предыдущих инструментов, а тот же сценарий eval отдельно проверяет строки БД.
const provider: ModelProvider = {
  start({ data, history }) {
    const { catalog, sectionId, directories } = JSON.parse(data) as {
      catalog: Catalog, sectionId: string, directories: Record<string, { id: string, label: string }[]>
    }
    const turn = loanScenario.phrases.indexOf(history.at(-1)!.content)
    const table = (name: string) => catalog.collections.find(t => t.name === name)!.id
    const id = (collectionId: string, name: string) => catalog.fields.find(f => f.collectionId === collectionId && f.name === name)!.id
    const loans = table('Кредиты')
    const ledger = table('Операции')
    const debt = id(loans, 'Остаток долга')
    const date = dayAt(new Date())
    let stage = 0
    let interest: string
    return {
      async step({ results }) {
        const result = results.length ? JSON.parse(results[0]!.output) : undefined
        if (result?.error) throw new Error(result.error.message)
        if (result?.groupId) return { calls: [], reply: {
          kind: 'saved', text: turn === 1 ? 'Проценты оценены за месяц, банк считает по дням.' : 'Записал.',
        } }
        if (!turn) return setup(sectionId, loans, ledger, debt)
        const payments = table('Платежи')
        const movement = (principal: string, fee: string, known?: string) => ({
          op: 'createRecord', collectionId: payments, ref: 'entry', values: {
            [id(payments, 'Кредит')]: directories[loans]![0]!.id,
            [id(payments, 'Дата')]: date, [id(payments, 'Отметка')]: !!known,
            [id(payments, 'Остаток банка')]: known ? rub(known) : null,
            [id(payments, 'В счёт долга')]: rub(principal), [id(payments, 'Проценты')]: rub(fee),
            [id(payments, 'Оценка')]: turn === 1,
          },
        })
        const debit = (amount: string) => ({
          op: 'createRecord', collectionId: ledger, values: {
            [id(ledger, 'Платёж')]: '$entry', [id(ledger, 'Сумма')]: rub(amount), [id(ledger, 'Дата')]: date,
            [id(ledger, 'Счёт')]: directories[table('Счета')]![0]!.id,
            [id(ledger, 'Категория')]: directories[table('Категории')]!.find(r => r.label === 'Платёж по кредиту')!.id,
          },
        })
        if (turn === 3) return plan([movement('0', '0', '838700')])
        if (turn === 2) return plan([movement('50000', '0'), debit('-50000')])
        switch (stage++) {
          case 0:
            return call('runQuery', { collectionId: loans, select: [
              { key: 'current', field: { fieldId: debt } },
              { key: 'rate', field: { fieldId: id(loans, 'Годовая ставка') } },
            ] })
          case 1:
            return call('calculate', { op: 'multiply', left: result.rows[0].current.amount, right: result.rows[0].rate })
          case 2:
            return call('calculate', { op: 'divide', left: result.value, right: '1200', scale: 2 })
          case 3:
            interest = result.value
            return call('calculate', { op: 'subtract', left: '20000', right: interest })
          default:
            return plan([movement(result.value, interest), debit('-20000')])
        }
      },
    }
  },
}

it('сохраняет известный долг, разделяет платёж и обновляет долг по новой отметке, не теряя процентов', async () => {
  const [result] = await runEvaluation({ provider, scenarios: [loanScenario] })
  expect(result, JSON.stringify(result?.transcript?.turns)).toMatchObject({
    passed: true, steps: ['passed', 'passed', 'passed', 'passed'],
  })
})
