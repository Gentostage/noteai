import { randomUUID } from 'node:crypto'
import type { ModelProvider } from '../server/assistant/provider'
import type { FieldValue } from '../shared/fields'
import type { Catalog } from '../shared/model'

export const structurePhrase = 'Добавь в «Расходы» столбец «Магазин».'
export const structureReply = 'Добавил столбец «Магазин» в «Расходы».'
export const financePhrase = 'Напомни, для чего этот раздел.'
export const financeReply = 'Здесь собраны расходы.'
export const mixedPhrase = 'обед 450, жим 80 кг на 5 раз'
export const financeDraft = 'обед 450'
export const sportDraft = 'жим 80 кг на 5 раз'
export const newSectionPhrase = 'веди сон, лёг в 23:40'
export const newSectionDraft = 'лёг в 23:40'
export const mainTransitionPhrase = 'Покажи жим за месяц.'
export const heldPhrase = 'Собери общую сводку по моим записям.'
export const heldReply = 'Общая сводка готова.'
export const openNotePhrase = 'Открой схему подсветки'
export const heldNotePhrase = 'Перейди к схеме подсветки'
export const locateNotePhrase = 'Где схема подсветки?'
export const noteTitle = 'Схема подсветки'
export const parallelPhrase = 'Как я могу использовать раздел «Спорт»?'
export const parallelReply = 'Здесь можно отслеживать тренировки.'
export const helpPhrase = 'Можно ли перенести карточку на другую доску с экрана?'

const answers = new Map([
  [financePhrase, financeReply],
  [heldPhrase, heldReply],
  [parallelPhrase, parallelReply],
])

type ProposedRecord = { collection: string, values: Record<string, FieldValue>, reply: string }
const proposalRecords = new Map<string, ProposedRecord>([
  [financeDraft, {
    collection: 'Расходы', values: { Название: 'Обед', Сумма: { amount: '450', currency: 'RUB' } },
    reply: 'Записал обед за 450 ₽.',
  }],
  [sportDraft, {
    collection: 'Тренировки', values: { Жим: '80', Повторы: 5 }, reply: 'Записал жим 80 кг на 5 раз.',
  }],
  [newSectionDraft, {
    collection: 'Ночи', values: { Отбой: '23:40' }, reply: 'Записал отбой в 23:40.',
  }],
])

function call(name: string, args: unknown) {
  return { calls: [{ id: randomUUID(), name, arguments: JSON.stringify(args) }] }
}

export function chatSession(phrase: string): ReturnType<ModelProvider['start']> | undefined {
  if (phrase === helpPhrase) return {
    async step({ results }) {
      if (!results.length) return call('readHelp', { query: phrase })
      const { sections, roadmap } = JSON.parse(results[0]!.output)
      const article = sections.find((s: { target: { id: string } }) => s.target.id === 'boards')
      if (!article || !roadmap?.target) throw new Error('В подсказке нет досок или карты')
      return { calls: [], reply: {
        kind: 'answer', text: 'Попросите чат досок перенести карточку. Перенос мышью намечен.',
        targets: [article.target, roadmap.target],
      } }
    },
  }
  if ([openNotePhrase, heldNotePhrase, locateNotePhrase].includes(phrase)) return {
    async step({ results }) {
      if (!results.length) return call('findEntries', { area: 'notes', query: noteTitle })
      const { items } = JSON.parse(results[0]!.output) as { items: { id: string, title: string }[] }
      const note = items.find(row => row.title === noteTitle)
      if (!note) throw new Error('В текущем чате не видна тестовая заметка')
      return { calls: [], reply: {
        kind: 'answer', text: 'Вот **«' + note.title + '»**.',
        targets: [{ kind: 'entry', id: note.id, open: phrase !== locateNotePhrase }],
      } }
    },
  }
  const text = answers.get(phrase)
  if (text) return { async step() { return { calls: [], reply: { kind: 'answer', text } } } }
  const record = proposalRecords.get(phrase)
  if (record) return recordSession(record)
  if (phrase === mixedPhrase) return mixedSession()
  if (phrase === newSectionPhrase) return newSectionSession()
  if (phrase === mainTransitionPhrase) return {
    async step() {
      return {
        calls: [],
        reply: {
          kind: 'answer', text: 'Это не про «Финансы».',
          transitions: [{ sectionId: null, draft: phrase }],
        },
      }
    },
  }
  if (phrase !== structurePhrase) return

  let step = 0
  let sectionId: string
  return {
    async step({ results }) {
      if (step++ === 0) return call('describeCatalog', {})
      const result = JSON.parse(results[0]!.output)
      if (result.error) throw new Error(result.error.message)
      if (step === 2) {
        const catalog = result as Catalog
        const finance = catalog.sections.find(section => section.name === 'Финансы')
        if (!finance) throw new Error('В примере нет раздела финансов')
        sectionId = finance.id
        return call('describeCatalog', { sectionId })
      }
      if (step === 3) {
        const catalog = result as Catalog
        const collection = catalog.collections.find(item => item.sectionId === sectionId && item.name === 'Расходы')
        if (!collection) throw new Error('В примере нет таблицы расходов')
        return call('applyPlan', {
          expectedSchemaVersion: catalog.schemaVersion,
          commands: [{ op: 'addField', collectionId: collection.id, name: 'Магазин', type: 'text' }],
        })
      }
      return {
        calls: [],
        reply: { kind: 'saved', text: structureReply, transitions: [{ sectionId, draft: '' }] },
      }
    },
  }
}

function mixedSession(): ReturnType<ModelProvider['start']> {
  let described = false
  return {
    async step({ results }) {
      if (!described) {
        described = true
        return call('describeCatalog', {})
      }
      const { sections } = JSON.parse(results[0]!.output) as Catalog
      const finance = sections.find(item => item.name === 'Финансы')
      const sport = sections.find(item => item.name === 'Спорт')
      if (!finance || !sport) throw new Error('В примере нет Финансов или Спорта')
      return {
        calls: [],
        reply: {
          kind: 'answer',
          text: 'Подтвердите запись обеда и тренировки.',
          transitions: [
            { sectionId: finance.id, draft: financeDraft },
            { sectionId: sport.id, draft: sportDraft },
          ],
        },
      }
    },
  }
}

function newSectionSession(): ReturnType<ModelProvider['start']> {
  let step = 0
  return {
    async step({ results }) {
      if (step++ === 0) return call('describeCatalog', {})
      const result = JSON.parse(results[0]!.output)
      if (result.error) throw new Error(result.error.message)
      if (step === 2) {
        const existing = (result as Catalog).sections.find(section => section.name === 'Сон')
        if (existing) return {
          calls: [],
          reply: { kind: 'answer', text: '', transitions: [{ sectionId: existing.id, draft: newSectionDraft }] },
        }
        return call('applyPlan', {
          expectedSchemaVersion: result.schemaVersion,
          commands: [
            { op: 'createSection', name: 'Сон', ref: 'sleep' },
            { op: 'createCollection', sectionId: '$sleep', name: 'Ночи', ref: 'nights' },
            { op: 'addField', collectionId: '$nights', name: 'Отбой', type: 'text', ref: 'bedtime' },
            { op: 'setTitleField', collectionId: '$nights', fieldId: '$bedtime' },
          ],
        })
      }
      const sectionId = result.refs?.sleep
      if (!sectionId) throw new Error('В примере не создан раздел «Сон»')
      return {
        calls: [],
        reply: {
          kind: 'saved', text: '',
          transitions: [{ sectionId, draft: newSectionDraft }],
        },
      }
    },
  }
}

function recordSession(record: ProposedRecord): ReturnType<ModelProvider['start']> {
  let step = 0
  return {
    async step({ results }) {
      if (step++ === 0) return call('describeCatalog', {})
      const result = JSON.parse(results[0]!.output)
      if (result.error) throw new Error(result.error.message)
      if (step === 2) {
        const catalog = result as Catalog
        const collection = catalog.collections.find(item => item.name === record.collection)
        if (!collection) throw new Error('В примере нет таблицы ' + record.collection)
        const values = Object.fromEntries(Object.entries(record.values).map(([name, value]) => {
          const field = catalog.fields.find(item => item.collectionId === collection.id && item.name === name)
          if (!field) throw new Error('В примере нет поля ' + name)
          return [field.id, value]
        }))
        return call('applyPlan', {
          expectedSchemaVersion: catalog.schemaVersion,
          commands: [{ op: 'createRecord', collectionId: collection.id, values }],
        })
      }
      return { calls: [], reply: { kind: 'saved', text: record.reply } }
    },
  }
}
