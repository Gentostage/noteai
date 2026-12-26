import { randomUUID } from 'node:crypto'
import type { ModelProvider } from '../server/assistant/provider'
import type { Catalog } from '../shared/model'

export const gymCard = 'Абонемент в зал'
export const gymWidgetPhrase = `Создай виджет «${gymCard}» с остатком занятий.`
export const gymWidgetReply = `Добавил виджет «${gymCard}» на обзор раздела.`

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
