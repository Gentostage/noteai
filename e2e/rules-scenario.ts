import { randomUUID } from 'node:crypto'
import type { ModelProvider } from '../server/assistant/provider'

export const acceptedRule = {
  question: 'Показывай дату в формате ДД.ММ.',
  answer: 'Обновление учтено.',
  title: 'Короткая дата',
  text: 'Показывать дату в формате ДД.ММ.',
  sectionId: null,
}
export const declinedRule = {
  question: 'Показывай дату словами.',
  answer: 'Формат уточнён.',
  title: 'Дата словами',
  text: 'Показывать дату словами.',
}

export function ruleSuggestionSession(phrase: string): ReturnType<ModelProvider['start']> | undefined {
  const scenario = [acceptedRule, declinedRule].find(rule => rule.question === phrase)
  if (!scenario) return
  const { title, text, answer } = scenario
  return {
    async step({ results }) {
      if (!results.length) {
        const args = { title, text, enabled: true, ...('sectionId' in scenario && { sectionId: scenario.sectionId }) }
        return { calls: [{ id: randomUUID(), name: 'suggestRule', arguments: JSON.stringify(args) }] }
      }
      const result = JSON.parse(results[0]!.output)
      if (result.offered !== true) throw new Error('В примере предложение правила не создано')
      return { calls: [], reply: { kind: 'answer', text: answer } }
    },
  }
}
