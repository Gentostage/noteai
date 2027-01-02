import { expect, it } from 'vitest'
import type { Command } from '../shared/commands'
import type { GoalView } from '../shared/goals'
import { goalFixtureRefs, goalScenario } from '../scripts/eval/goals'
import { runEvaluation } from '../scripts/eval/runner'
import type { ModelProvider } from '../server/assistant/provider'

it('чат ведёт цели двух разделов, сообщает остаток после записи и подводит итоги недели', async () => {
  let refs: Awaited<ReturnType<typeof goalFixtureRefs>>
  let turn = 0

  function command(index: number, limit?: GoalView): Command {
    switch (index) {
      case 0:
        return {
          op: 'createGoal', name: 'Эмаль на месяц', period: 'month', direction: 'atMost',
          target: { amount: '275', currency: 'GBP' },
          query: {
            collectionId: refs.operations!, fieldId: refs.amount!, aggregate: 'sum', magnitude: true,
            filters: [
              { field: { fieldId: refs.category! }, op: 'eq', value: refs.enamel! },
              { field: { fieldId: refs.amount! }, op: 'lt', value: '0' },
            ],
          },
        }
      case 1:
        return {
          op: 'createGoal', name: 'Репетиции за неделю', period: 'week', direction: 'atLeast', target: '5',
          query: { collectionId: refs.rehearsals!, aggregate: 'count', filters: [] },
        }
      case 2:
        return {
          op: 'createRecord', collectionId: refs.operations!, values: {
            [refs.operationDate!]: '2033-06-08',
            [refs.category!]: refs.enamel!,
            [refs.amount!]: { amount: '-36.40', currency: 'GBP' },
          },
        }
      case 3:
        return {
          op: 'setGoalTarget', goalId: limit!.id, expectedVersion: limit!.version, target: { amount: '310', currency: 'GBP' },
        }
      case 4:
        return { op: 'removeGoal', goalId: limit!.id, expectedVersion: limit!.version }
      default:
        throw new Error('В сценарии целей появился лишний ход')
    }
  }

  const provider: ModelProvider = {
    start({ data, history, tools }) {
      const current = turn++
      const summary = current === 5
      const choir = current === 1 || summary
      const sectionId = choir ? refs.choir : refs.ceramics
      const foreign = choir ? refs.ceramics : refs.choir
      expect(history.at(-1)?.content).toBe(goalScenario.phrases[current])
      expect(JSON.parse(data).sectionId).toBe(sectionId)
      expect(data).not.toContain(foreign)
      if (summary) expect(tools.some(tool => tool.name === 'periodSummary')).toBe(true)

      return {
        async step({ results }) {
          const [result] = results
          if (!result) {
            if (summary) {
              return { calls: [{ id: 'summary', name: 'periodSummary', arguments: JSON.stringify({ period: 'week', previous: true }) }] }
            }
            return { calls: [{ id: 'recipe', name: 'readRecipe', arguments: JSON.stringify({ mechanics: 'goals' }) }] }
          }
          const output = JSON.parse(result.output)
          expect(output.error).toBeUndefined()
          if (summary) {
            expect(result.id).toBe('summary')
            return { calls: [], reply: { kind: 'answer', text: 'Вот итоги недели.' } }
          }
          if (result.id === 'recipe') {
            expect(output).toMatchObject({ mechanics: 'goals', guide: expect.stringContaining('createGoal') })
            const goals = output.goals as GoalView[]
            expect(goals.map(goal => goal.sectionId)).toEqual(current < 2 ? [] : [sectionId])
            return { calls: [{ id: 'plan', name: 'applyPlan', arguments: JSON.stringify({ commands: [command(current, goals[0])] }) }] }
          }
          expect(result.id).toBe('plan')
          if (current === 2) {
            expect(output.goals).toMatchObject([{
              sectionId, collectionId: refs.operations, current: '79.65', target: '275', remaining: '195.35', currency: 'GBP',
            }])
            const [limit] = output.goals as GoalView[]
            if (!limit || limit.kind === 'current') throw new Error('Ожидалась цель за период')
            return { calls: [], reply: { kind: 'saved', text: `Записано. Осталось ${limit.remaining.replace('.', ',')} £.` } }
          }
          return { calls: [], reply: { kind: 'saved', text: 'Готово.' } }
        },
      }
    },
  }

  const [result] = await runEvaluation({ provider, scenarios: [{
    ...goalScenario,
    async setup(pool) {
      await goalScenario.setup!(pool)
      refs = await goalFixtureRefs(pool)
    },
  }] })
  expect(result, JSON.stringify(result?.transcript?.turns)).toMatchObject({
    passed: true, steps: ['passed', 'passed', 'passed', 'passed', 'passed', 'passed'],
  })
  expect(result?.transcript?.turns[2]).toMatchObject({
    reply: 'Записано. Осталось 195,35 £.',
    checks: expect.arrayContaining(['Инструменты readRecipe=ok, applyPlan=ok.']),
  })
})
