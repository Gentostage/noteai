import { randomUUID } from 'node:crypto'
import type { ModelProvider } from '../server/assistant/provider'
import { formatCell } from '../shared/format'
import type { Catalog, QueryResult } from '../shared/model'

export const journalRecord = 'Запиши обед за 450 рублей.'
export const journalQuestion = 'Сколько я потратил на обед?'
export const journalSaved = 'Записал обед за 450 ₽.'
export const journalAnswered = 'На обед потрачено 450 ₽.'

function call(name: string, input: unknown) {
  return { calls: [{ id: randomUUID(), name, arguments: JSON.stringify(input) }] }
}

export function journalSession(phrase: string): ReturnType<ModelProvider['start']> {
  let step = 0
  const isRecord = phrase === journalRecord
  return {
    async step({ results }) {
      if (step++ === 0) return call('describeCatalog', {})
      const result = JSON.parse(results[0]!.output)
      if (result.error) throw new Error(result.error.message)
      if (step === 2) {
        const catalog = result as Catalog
        const expenses = catalog.collections.find(collection => collection.name === 'Расходы')
        const amount = catalog.fields.find(field => field.collectionId === expenses?.id && field.name === 'Сумма')
        if (!expenses?.titleFieldId || !amount) throw new Error('В примере нет полей расходов')
        if (isRecord) {
          return call('applyPlan', {
            expectedSchemaVersion: catalog.schemaVersion,
            commands: [{
              op: 'createRecord', collectionId: expenses.id,
              values: { [expenses.titleFieldId]: 'Обед', [amount.id]: { amount: '450', currency: 'RUB' } },
            }],
          })
        }
        return call('runQuery', {
          collectionId: expenses.id,
          filters: [{ field: { fieldId: expenses.titleFieldId }, op: 'eq', value: 'Обед' }],
          aggregates: [{ key: 'total', op: 'sum', field: { fieldId: amount.id } }],
        })
      }
      if (isRecord) return { calls: [], reply: { kind: 'saved', text: journalSaved } }
      const total = (result as QueryResult).rows[0]?.total
      if (typeof total !== 'object' || total === null || !('amount' in total) || !('currency' in total)
        || typeof total.amount !== 'string' || total.currency !== 'RUB') {
        throw new Error('В результате запроса нет расходов в рублях')
      }
      const amount = formatCell({ amount: total.amount, currency: total.currency }, { type: 'money' })
      return { calls: [], reply: { kind: 'answer', text: `На обед потрачено ${amount}.` } }
    },
  }
}
