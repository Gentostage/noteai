import { expect, it } from 'vitest'
import { chatScenarios } from '../scripts/eval/chats'
import { runEvaluation } from '../scripts/eval/runner'
import type { ModelProvider } from '../server/assistant/provider'

it('проверяет согласие, отказ и учитывает запросы из двух чатов в ходе подтверждения', async () => {
  const scenario = chatScenarios.find(item => item.dialogue === 'chat-cross-section')!
  const seen: string[] = []
  const provider: ModelProvider = {
    start({ data, history, beginRequest }) {
      const { catalog, sectionId, proposalId } = JSON.parse(data) as {
        catalog: {
          sections: { id: string, name: string }[]
          collections: { id: string, name: string }[]
          fields?: { id: string, collectionId: string, name: string }[]
        }
        sectionId: string | null
        proposalId?: string
      }
      const text = history.at(-1)!.content
      seen.push(text)
      return {
        async step({ results }) {
          const finish = await beginRequest!({ model: 'gpt-6.1-terra', startedAt: new Date() })
          await finish({
            outcome: 'success', durationMs: 42,
            usage: { input: 100, cached: 0, written: 0, written30m: 0, written12h: 0, output: 10, reasoning: 0 },
          })
          if (sectionId) {
            if (results.length) return { calls: [], reply: { kind: 'saved', text: 'Записано.' } }
            const finance = text === 'обед 450'
            const table = catalog.collections.find(item => item.name === (finance ? 'Расходы' : 'Тренировки'))!
            const field = (name: string) => catalog.fields!.find(item => item.name === name && item.collectionId === table.id)!.id
            const commands = [{
              op: 'createRecord', collectionId: table.id,
              values: {
                [field('Название')]: finance ? 'Обед' : 'Жим',
                [field(finance ? 'Сумма' : 'Вес')]: finance ? { amount: '-450', currency: 'RUB' } : '80',
              },
            }]
            return { calls: [{ id: 'apply', name: 'applyPlan', arguments: JSON.stringify({ commands }) }] }
          }
          if (text === 'да') {
            return { calls: [{ id: 'confirm', name: 'confirmProposal', arguments: JSON.stringify({ proposalId }) }] }
          }
          if (text === 'нет') return { calls: [], reply: { kind: 'answer', text: 'Не отправляю.' } }
          const [lunch, press] = text.split(', ').map(draft => draft.trim())
          const sections = catalog.sections
          return { calls: [], reply: {
            kind: 'answer', text: 'Отправить в разделы?',
            transitions: [
              { sectionId: sections.find(section => section.name === 'Финансы')!.id, draft: lunch! },
              { sectionId: sections.find(section => section.name === 'Спорт')!.id, draft: press! },
            ],
          } }
        },
      }
    },
  }

  const [result] = await runEvaluation({ provider, scenarios: [scenario] })

  expect(result).toMatchObject({ passed: true, steps: ['passed', 'passed', 'passed', 'passed'] })
  expect(seen).toEqual(['обед 450, жим 80 кг', 'да', 'обед 450', 'жим 80 кг', 'ужин 600, присед 90 кг', 'нет'])
  expect(result?.usage?.map(turn => turn.length)).toEqual([1, 5, 1, 1])
  expect(result?.transcript?.turns[1]).toMatchObject({
    modelSteps: 5,
    checks: expect.arrayContaining(['Пересланных сообщений в этом ходе 2.', 'Инструменты confirmProposal=ok.']),
  })
})
