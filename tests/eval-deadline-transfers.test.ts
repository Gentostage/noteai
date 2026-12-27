import { expect, it } from 'vitest'
import { deadlineFixtureRefs, deadlineTransferScenario } from '../scripts/eval-deadline-transfers'
import { runEvaluation } from '../scripts/eval-runner'
import type { ModelProvider } from '../server/assistant/provider'

it('чат исправляет попытку сменить знак срока вместе с перемещением и сохраняет три действия без дублей', async () => {
  let r: Awaited<ReturnType<typeof deadlineFixtureRefs>>
  let turn = 0
  let rejected = false
  let target: string
  const setup = (direction: string) => ({
    op: 'setEvent', collectionId: r.deadlines, event: {
      dateFieldId: r.due, valueFieldId: r.norm, labelFieldId: r.dueProject,
      obligation: { linkFieldId: r.actionProject, objectFieldId: r.dueProject, direction },
    },
  })
  function actions(index: number) {
    if (!index) return [setup('positive')]
    const first = index === 1
    const transfer = index !== 3
    return [
      ...(first ? [
        { op: 'addField', collectionId: r.actions, name: 'Получатель', type: 'link', targetCollectionId: r.accounts, ref: 'to' },
        { op: 'setEvent', collectionId: r.actions, event: {
          dateFieldId: r.day, valueFieldId: r.amount, labelFieldId: r.actionProject,
          transfer: { fromFieldId: r.from, toFieldId: '$to' },
        } },
        ...(rejected ? [] : [setup('negative')]),
      ] : []),
      { op: 'createRecord', collectionId: r.actions, values: {
        [r.day!]: '2032-03-04', [r.actionProject!]: r.lighthouse, [r.from!]: transfer ? r.main : r.reserve,
        ...(transfer && { [first ? '$to' : target]: r.reserve }),
        [r.amount!]: { amount: [null, '-30.25', '-130.75', '-12.40'][index], currency: 'EUR' },
      } },
    ]
  }
  const provider: ModelProvider = {
    start() {
      const current = turn++
      return {
        async step({ results }) {
          if (results.length) {
            const result = JSON.parse(results[0]!.output)
            if (current === 1 && !rejected) {
              expect(result.error).toMatchObject({ code: 'VALIDATION', message: expect.stringContaining('direction') })
              rejected = true
            }
            else {
              expect(result.error).toBeUndefined()
              if (current === 1) target = result.refs.to
              return { reply: { kind: 'saved', text: 'Готово.' }, calls: [] }
            }
          }
          return { calls: [{ id: rejected ? 'next' : 'plan', name: 'applyPlan', arguments: JSON.stringify({ commands: actions(current) }) }] }
        },
      }
    },
  }
  const [result] = await runEvaluation({ provider, scenarios: [{
    ...deadlineTransferScenario,
    async setup(pool) {
      await deadlineTransferScenario.setup!(pool)
      r = await deadlineFixtureRefs(pool)
    },
  }] })
  expect(result, JSON.stringify(result?.transcript?.turns)).toMatchObject({ passed: true, steps: ['passed', 'passed', 'passed', 'passed'] })
  expect(rejected).toBe(true)
})
