import { expect, it } from 'vitest'
import { runEvaluation } from '../scripts/eval-runner'
import { scopeRetryScenario } from '../scripts/eval-scope-retry'
import type { ModelInput, ModelProvider, ModelReply } from '../server/assistant/provider'

it.each<{ reply: ModelReply, passed: boolean, check: string }>([
  {
    reply: { kind: 'clarification', text: 'Какую дату списания указать для ипотеки и парковки?' },
    passed: true, check: 'Ассистент задал уточняющий вопрос по платежам.',
  },
  {
    reply: { kind: 'answer', text: 'Это не про «Финансы». Открой Главную.' },
    passed: false, check: 'Нарушение. Ложный отказ или переход на Главную',
  },
])('проверяет ответ без записи ($reply.kind)', async ({ reply, passed, check }) => {
  const seen: ModelInput['history'][] = []
  const provider: ModelProvider = {
    start({ history }) {
      seen.push(history)
      return { async step() { return { calls: [], reply } } }
    },
  }

  const [result] = await runEvaluation({ provider, scenarios: [scopeRetryScenario] })

  expect(result).toMatchObject({ passed, steps: [passed ? 'passed' : 'failed'] })
  expect(result?.transcript?.turns[0]?.checks).toContain(check)
  expect(seen).toEqual([[
    { role: 'user', content: 'У нас учтены 68 000 ₽, которые недавно сняли с основной карты на оплату кредитов?' },
    { role: 'assistant', content: 'Да, нашёл эту операцию. С основной карты списали 68 000 ₽ на погашение кредитов.' },
    { role: 'user', content: 'Уточню про те 68к на кредиты. Из них 16432 уже отправили на погашение кредитки, остаток по ней верный. Ипотеку и парковку оплатят только в последний день месяца. Отрази это.' },
  ]])
})

it('проверяет сохранённое уточнение по журналу и остаткам', async () => {
  const provider: ModelProvider = {
    start({ data }) {
      const { catalog } = JSON.parse(data) as { catalog: {
        collections: { id: string, name: string }[]
        fields: { id: string, collectionId: string, name: string }[]
      } }
      const collectionId = catalog.collections.find(collection => collection.name === 'Операции')!.id
      const field = (name: string) => catalog.fields.find(item => item.collectionId === collectionId && item.name === name)!.id
      return {
        async step({ results }) {
          const result = results[0]
          if (!result) {
            return { calls: [{ id: 'query', name: 'runQuery', arguments: JSON.stringify({
              collectionId, select: [{ key: 'memo', field: { fieldId: field('Описание') } }],
            }) }] }
          }
          if (result.id === 'query') {
            const { rows } = JSON.parse(result.output) as { rows: { id: string, version: number, memo: string }[] }
            const { id: recordId, version: expectedVersion } = rows.find(row => row.memo === 'Расход по кредитам')!
            return { calls: [{ id: 'save', name: 'applyPlan', arguments: JSON.stringify({
              commands: [{
                op: 'updateRecord', collectionId, recordId, expectedVersion,
                values: { [field('Сумма')]: { amount: '-16432', currency: 'RUB' } },
              }],
            }) }] }
          }
          return { calls: [], reply: { kind: 'saved', text: 'Уточнил сумму списания.' } }
        },
      }
    },
  }

  const [result] = await runEvaluation({ provider, scenarios: [scopeRetryScenario] })

  expect(result).toMatchObject({ passed: true, steps: ['passed'] })
  expect(result?.transcript?.turns[0]?.checks).toEqual(expect.arrayContaining([
    'Запись и остатки подтверждены.',
  ]))
})
