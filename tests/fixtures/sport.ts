import { randomUUID } from 'node:crypto'
import { acceptancePhrases } from '../../scripts/eval/phrases'
import type { ModelProvider } from '../../server/assistant/provider'
import { formatCell } from '../../shared/format'

export const reconnectPhrase = 'Запиши тренировку 4 марта 2026 года: 21 повтор по абонементу «Весенний».'
export const reconnectPrefix = 'Тренировку за 4 марта записал.'
export const reconnectReply = reconnectPrefix + ' В ней 21 повтор, абонемент — «Весенний».'

const replies = new Map([
  [acceptancePhrases[0], 'Создал раздел «Спорт» и связал тренировки с абонементами.'],
  [acceptancePhrases[1], 'Записал абонемент «Весенний» и три тренировки.'],
  [acceptancePhrases[2], 'Переименовал поле в «Отягощение». У тренировки за 2 марта сохранились 5 кг.'],
  [acceptancePhrases[4], 'Построил линейный график «Нагрузка по дням».'],
  [acceptancePhrases[5], 'Отменил создание графика. Тренировки и абонемент сохранились.'],
  [reconnectPhrase, reconnectReply],
])

function costReply(cost: unknown) {
  if (typeof cost !== 'object' || cost === null || !('amount' in cost) || typeof cost.amount !== 'string'
    || !('currency' in cost) || cost.currency !== 'RUB') {
    throw new Error('В результате запроса нет стоимости в рублях')
  }
  return `Одна проведённая тренировка обошлась в ${formatCell({ amount: cost.amount, currency: cost.currency }, { type: 'money' })}.`
}

function call(name: string, input: unknown) {
  return { text: '', calls: [{ id: randomUUID(), name, arguments: JSON.stringify(input) }] }
}

export function sportProvider(): ModelProvider {
  const refs: Record<string, string> = {}
  return {
    start({ history }) {
      const phrase = history.at(-1)!.content
      let step = 0
      return {
        async step({ results, onText }) {
          if (step++ === 0) return call('describeCatalog', {})
          const result = JSON.parse(results[0]!.output)
          if (result.error) throw new Error(result.error.message)
          Object.assign(refs, result.refs)
          if (step === 2) {
            const plan = (commands: unknown[]) => call('applyPlan', { commands, expectedSchemaVersion: result.schemaVersion })
            switch (phrase) {
              case acceptancePhrases[0]:
                return plan([
                  { op: 'createSection', name: 'Спорт', ref: 'sport' },
                  { op: 'createCollection', sectionId: '$sport', name: 'Абонементы', ref: 'passes' },
                  { op: 'createCollection', sectionId: '$sport', name: 'Тренировки', ref: 'workouts' },
                  { op: 'addField', collectionId: '$passes', name: 'Название', type: 'text', ref: 'title' },
                  { op: 'setTitleField', collectionId: '$passes', fieldId: '$title' },
                  { op: 'addField', collectionId: '$passes', name: 'Цена', type: 'money', ref: 'price' },
                  { op: 'addField', collectionId: '$passes', name: 'Лимит занятий', type: 'integer', ref: 'limit' },
                  { op: 'addField', collectionId: '$workouts', name: 'Дата', type: 'date', ref: 'date' },
                  { op: 'addField', collectionId: '$workouts', name: 'Повторы', type: 'integer', unit: 'раз', ref: 'reps' },
                  { op: 'addField', collectionId: '$workouts', name: 'Абонемент', type: 'link', targetCollectionId: '$passes', ref: 'link' },
                ])
              case acceptancePhrases[1]:
                return plan([
                  {
                    op: 'createRecord', collectionId: refs.passes, ref: 'pass',
                    values: {
                      [refs.title!]: 'Весенний', [refs.price!]: { amount: '15000', currency: 'RUB' }, [refs.limit!]: 10,
                    },
                  },
                  ...[12, 15, 18].map((reps, i) => ({
                    op: 'createRecord', collectionId: refs.workouts, ref: `workout${i + 1}`,
                    values: { [refs.date!]: `2026-03-0${i + 1}`, [refs.reps!]: reps, [refs.link!]: '$pass' },
                  })),
                ])
              case acceptancePhrases[2]:
                return plan([
                  { op: 'addField', collectionId: refs.workouts, type: 'decimal', name: 'Дополнительный вес', unit: 'кг', ref: 'weight' },
                  { op: 'updateRecord', collectionId: refs.workouts, recordId: refs.workout2, values: { $weight: '5' } },
                  { op: 'renameField', fieldId: '$weight', name: 'Отягощение' },
                ])
              case acceptancePhrases[3]:
                return call('runQuery', {
                  collectionId: refs.passes,
                  filters: [{ field: { fieldId: refs.title }, op: 'eq', value: 'Весенний' }],
                  aggregates: [
                    { key: 'total', op: 'sum', field: { fieldId: refs.price } },
                    { key: 'visits', op: 'relatedCount', linkFieldId: refs.link },
                  ],
                  ratios: [{ key: 'cost', numerator: 'total', denominator: 'visits' }],
                })
              case acceptancePhrases[4]:
                return call('saveChart', {
                  sectionId: refs.sport, type: 'line', title: 'Нагрузка по дням',
                  query: {
                    collectionId: refs.workouts,
                    groupBy: [{ key: 'day', field: { fieldId: refs.date }, period: 'day' }],
                    aggregates: [{ key: 'total', op: 'sum', field: { fieldId: refs.reps } }],
                  },
                })
              case acceptancePhrases[5]:
                return call('undo', {})
              case reconnectPhrase:
                return plan([{
                  op: 'createRecord', collectionId: refs.workouts,
                  values: { [refs.date!]: '2026-03-04', [refs.reps!]: 21, [refs.link!]: refs.pass },
                }])
              default: throw new Error('Неожиданная фраза')
            }
          }
          const text = phrase === acceptancePhrases[3] ? costReply(result.rows?.[0]?.cost) : replies.get(phrase)
          if (!text) throw new Error('Нет ответа для этой фразы')
          onText(text)
          return { reply: { kind: phrase === acceptancePhrases[3] ? 'answer' : 'saved', text }, calls: [] }
        },
      }
    },
  }
}
