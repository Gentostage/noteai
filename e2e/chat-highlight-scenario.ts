import { randomUUID } from 'node:crypto'
import type { ModelProvider } from '../server/assistant/provider'
import type { Catalog, QueryResult } from '../shared/model'

export const highlightEdit = 'Исправь сумму обеда на 520 рублей.'
export const highlightQuick = 'Быстрая заметка: проверить рамки.'

function call(name: string, input: unknown) {
  return { calls: [{ id: randomUUID(), name, arguments: JSON.stringify(input) }] }
}

export function chatHighlightSession(phrase: string): ReturnType<ModelProvider['start']> | undefined {
  if (phrase === highlightQuick) {
    return {
      async step({ results }) {
        return results.length
          ? { calls: [], reply: { kind: 'saved', text: 'Добавил быструю заметку.' } }
          : call('changeEntries', { commands: [{ op: 'create', quick: true, title: 'Проверить рамки' }] })
      },
    }
  }
  if (phrase !== highlightEdit) return
  let step = 0
  let amountId: string
  let collectionId: string
  return {
    async step({ results }) {
      step++
      if (step === 1) return call('describeCatalog', {})
      const data = JSON.parse(results[0]!.output)
      if (step === 2) {
        const catalog = data as Catalog
        const expenses = catalog.collections.find(collection => collection.name === 'Расходы')
        const amount = catalog.fields.find(field => field.collectionId === expenses?.id && field.name === 'Сумма')
        if (!expenses?.titleFieldId || !amount) throw new Error('В примере нет полей расходов')
        collectionId = expenses.id
        amountId = amount.id
        return call('runQuery', {
          collectionId,
          filters: [{ field: { fieldId: expenses.titleFieldId }, op: 'eq', value: 'Обед' }],
          limit: 1,
        })
      }
      if (step === 3) {
        const row = (data as QueryResult).rows[0]
        if (typeof row?.id !== 'string' || typeof row.version !== 'number') throw new Error('В примере нет обеда')
        return call('applyPlan', { commands: [{
          op: 'updateRecord', collectionId, recordId: row.id, expectedVersion: row.version,
          values: { [amountId]: { amount: '520', currency: 'RUB' } },
        }], reply: { text: 'Исправил сумму обеда.' } })
      }
      throw new Error('После исправления суммы модель вызвана повторно')
    },
  }
}
