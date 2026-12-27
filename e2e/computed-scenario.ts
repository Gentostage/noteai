import { randomUUID } from 'node:crypto'
import type { ModelProvider } from '../server/assistant/provider'
import type { Catalog, QueryResult } from '../shared/model'

export const computedPhrase = 'Запиши поступление 100 рублей на счёт «Резерв».'
export const computedReply = 'На счёт «Резерв» записано поступление 100 ₽.'
export const operationTitle = 'Пополнение из чата'
export const passBalancePhrase = 'абонемент на 8 занятий, хочу видеть сколько осталось'
export const passBalanceReply = 'У абонемента теперь видны посещения и остаток занятий.'
export const passTitle = 'Весенний'

function call(name: string, input: unknown) {
  return { calls: [{ id: randomUUID(), name, arguments: JSON.stringify(input) }] }
}

export function computedSession(): ReturnType<ModelProvider['start']> {
  let step = 0
  let catalog: Catalog
  return {
    async step({ results }) {
      const result = results[0] && JSON.parse(results[0].output)
      if (result?.error) throw new Error(result.error.message)
      if (step++ === 0) return call('describeCatalog', {})
      if (step === 2) {
        catalog = result as Catalog
        const accounts = catalog.collections.find(collection => collection.name === 'Счета')
        if (!accounts?.titleFieldId) throw new Error('В примере нет названия счёта')
        return call('runQuery', {
          collectionId: accounts.id,
          filters: [{ field: { fieldId: accounts.titleFieldId }, op: 'eq', value: 'Резерв' }],
        })
      }
      if (step === 3) {
        const operations = catalog.collections.find(collection => collection.name === 'Операции')
        const fields = catalog.fields.filter(field => field.collectionId === operations?.id)
        const amount = fields.find(field => field.name === 'Сумма')
        const account = fields.find(field => field.name === 'Счёт')
        const reserve = (result as QueryResult).rows[0]?.id
        if (!operations?.titleFieldId || !amount || !account || typeof reserve !== 'string') {
          throw new Error('В примере нет реквизитов операции')
        }
        return call('applyPlan', {
          expectedSchemaVersion: catalog.schemaVersion,
          commands: [{
            op: 'createRecord', collectionId: operations.id,
            values: {
              [operations.titleFieldId]: operationTitle,
              [account.id]: reserve,
              [amount.id]: { amount: '100', currency: 'RUB' },
            },
          }],
        })
      }
      return { reply: { kind: 'saved', text: computedReply }, calls: [] }
    },
  }
}

export function passBalanceSession(): ReturnType<ModelProvider['start']> {
  let step = 0
  let catalog: Catalog
  return {
    async step({ results }) {
      if (step++ === 0) return call('describeCatalog', {})
      const result = JSON.parse(results[0]!.output)
      if (result.error) throw new Error(result.error.message)
      if (step === 2) {
        catalog = result as Catalog
        const passes = catalog.collections.find(collection => collection.name === 'Абонементы')
        if (!passes?.titleFieldId) throw new Error('В примере нет названия абонемента')
        return call('runQuery', {
          collectionId: passes.id,
          filters: [{ field: { fieldId: passes.titleFieldId }, op: 'eq', value: passTitle }],
        })
      }
      if (step === 3) {
        const passes = catalog.collections.find(collection => collection.name === 'Абонементы')
        const workouts = catalog.collections.find(collection => collection.name === 'Тренировки')
        const link = catalog.fields.find(field => field.collectionId === workouts?.id && field.name === 'Абонемент')
        const passId = (result as QueryResult).rows[0]?.id
        if (!passes || !workouts || !link || typeof passId !== 'string') {
          throw new Error('В примере нет абонемента или связи с тренировками')
        }
        return call('applyPlan', {
          expectedSchemaVersion: catalog.schemaVersion,
          commands: [
            { op: 'addField', collectionId: passes.id, ref: 'limit', name: 'Лимит занятий', type: 'integer', unit: 'занятий' },
            {
              op: 'addComputedField', collectionId: passes.id, ref: 'visited', name: 'Посещено',
              computed: { sourceCollectionId: workouts.id, linkFieldId: link.id, aggregate: 'count' },
            },
            {
              op: 'setFormula', collectionId: passes.id, ref: 'remaining', name: 'Осталось',
              formula: { op: 'subtract', left: { op: 'field', fieldId: '$limit' }, right: { op: 'field', fieldId: '$visited' } },
            },
            { op: 'updateRecord', collectionId: passes.id, recordId: passId, values: { $limit: 8 } },
          ],
        })
      }
      return { reply: { kind: 'saved', text: passBalanceReply }, calls: [] }
    },
  }
}
