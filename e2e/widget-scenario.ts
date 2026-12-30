import { randomUUID } from 'node:crypto'
import type { ModelProvider } from '../server/assistant/provider'
import type { Catalog, QueryResult } from '../shared/model'

export const gymCard = 'Абонемент в зал'
export const gymWidgetPhrase = `Создай виджет «${gymCard}» с остатком занятий.`
export const gymWidgetReply = `Добавил виджет «${gymCard}» на обзор раздела.`

export const exhibitionSection = 'Выставка'
export const standsTable = 'Стенды'
export const exhibitsTable = 'Экспонаты'
export const standName = 'Северный стенд'
export const standCapacity = 'Вместимость'
export const exhibitKind = 'Вид'
export const exhibitSpace = 'Мест на стенде'
export const exhibitGroup = 'Графика'
export const occupiedInput = 'Занято'
export const formulaCard = 'Свободно на стенде'
export const formulaWidgetPhrase = `Добавь виджет «${formulaCard}». Из вместимости северного стенда вычти места, занятые графикой.`
export const formulaWidgetReply = `Добавил виджет «${formulaCard}» с расчётом свободных мест.`

function call(name: string, input: unknown) {
  return { calls: [{ id: randomUUID(), name, arguments: JSON.stringify(input) }] }
}

export function gymWidgetSession(): ReturnType<ModelProvider['start']> {
  let step = 0
  return {
    async step({ results }) {
      if (step++ === 0) return call('describeCatalog', {})
      const result = JSON.parse(results[0]!.output)
      if (result.error) throw new Error(result.error.message)
      if (step === 2) {
        const catalog = result as Catalog
        const gym = catalog.sections.find(section => section.name === 'Зал')
        const passes = catalog.collections.find(collection => collection.sectionId === gym?.id && collection.name === 'Абонементы')
        const remaining = catalog.fields.find(field => field.collectionId === passes?.id && field.name === 'Осталось')
        if (!gym || !passes || !remaining) throw new Error('В примере нет поля остатка занятий')
        return call('changeWidgets', { commands: [{
          op: 'create', sectionId: gym.id, title: gymCard, template: 'card',
          style: { background: 'green', size: 'medium' },
          bindings: { value: {
            kind: 'query', key: 'remaining',
            query: { collectionId: passes.id, select: [{ key: 'remaining', field: { fieldId: remaining.id } }], limit: 1 },
          } },
        }] })
      }
      return { reply: { kind: 'saved', text: gymWidgetReply }, calls: [] }
    },
  }
}

export function formulaWidgetSession(): ReturnType<ModelProvider['start']> {
  let step = 0
  let catalog: Catalog
  return {
    async step({ results }) {
      if (step++ === 0) return call('describeCatalog', {})
      const result = JSON.parse(results[0]!.output)
      if (result.error) throw new Error(result.error.message)
      if (step === 2) {
        catalog = result as Catalog
        const stands = catalog.collections.find(collection => collection.name === standsTable)
        if (!stands?.titleFieldId) throw new Error('В примере нет таблицы стендов')
        return call('runQuery', {
          collectionId: stands.id,
          filters: [{ field: { fieldId: stands.titleFieldId }, op: 'eq', value: standName }],
        })
      }
      if (step === 3) {
        const stands = catalog.collections.find(collection => collection.name === standsTable)
        const exhibits = catalog.collections.find(collection => collection.name === exhibitsTable)
        const capacity = catalog.fields.find(field => field.collectionId === stands?.id && field.name === standCapacity)
        const kind = catalog.fields.find(field => field.collectionId === exhibits?.id && field.name === exhibitKind)
        const space = catalog.fields.find(field => field.collectionId === exhibits?.id && field.name === exhibitSpace)
        const recordId = (result as QueryResult).rows[0]?.id
        if (!stands || !exhibits || !capacity || !kind || !space || typeof recordId !== 'string') {
          throw new Error('В примере нет исходных данных расчёта')
        }
        return call('changeWidgets', { commands: [{
          op: 'create', sectionId: stands.sectionId, title: formulaCard, template: 'card',
          style: { background: 'blue' },
          bindings: { value: {
            kind: 'formula',
            inputs: {
              [standCapacity]: { kind: 'record', collectionId: stands.id, recordId, fieldId: capacity.id },
              [occupiedInput]: {
                kind: 'query',
                query: {
                  collectionId: exhibits.id,
                  aggregates: [{ op: 'sum', key: 'space', field: { fieldId: space.id } }],
                  filters: [{ field: { fieldId: kind.id }, op: 'eq', value: exhibitGroup }],
                },
              },
            },
            formula: { op: 'subtract', left: { op: 'input', name: standCapacity }, right: { op: 'input', name: occupiedInput } },
          } },
        }] })
      }
      return { reply: { kind: 'saved', text: formulaWidgetReply }, calls: [] }
    },
  }
}
