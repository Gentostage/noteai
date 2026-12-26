import { expect, it } from 'vitest'
import type { ModelProvider } from '../server/assistant/provider'
import { runEvaluation } from '../scripts/eval-runner'
import { upcomingRefs, upcomingScenario } from '../scripts/eval-upcoming'

it.each([
  { duplicate: false, outcome: 'показывает исходные платежи с выведенной суммой и подписью' },
  { duplicate: true, outcome: 'отклоняет результат с отдельным списком тех же платежей' },
])('$outcome', async ({ duplicate }) => {
  let refs: Record<string, string> = {}
  const provider: ModelProvider = {
    start({ data, history }) {
      expect(JSON.parse(data).sectionId).toBeNull()
      expect(history).toEqual([{ role: 'user', content: 'Выведи в «Ближайшем» на Главной запланированные взносы по кредитам' }])
      return {
        async step({ results }) {
          if (!results.length) {
            const calls = [{ id: 'configure', name: 'applyPlan', arguments: JSON.stringify({ commands: [{
              op: 'setEvent', collectionId: refs.payments, event: { dateFieldId: refs.date },
            }] }) }]
            if (duplicate) calls.push({ id: 'duplicate', name: 'changeWidgets', arguments: JSON.stringify({ commands: [{
              op: 'create', sectionId: refs.finance, title: 'Плановые платежи', template: 'list',
              bindings: { data: { kind: 'query', query: { collectionId: refs.payments, timeline: 'future', select: [
                { key: 'date', field: { fieldId: refs.date } }, { key: 'amount', field: { fieldId: refs.amount } },
                { key: 'loan', field: { fieldId: refs.loan } },
              ] } } },
            }] }) })
            return { calls }
          }
          const configured = JSON.parse(results.find(result => result.id === 'configure')!.output)
          expect(configured.error).toBeUndefined()
          expect(configured.inferredRoles).toEqual([{
            collectionId: refs.payments, valueFieldId: refs.amount, labelFieldId: refs.loan,
          }])
          if (duplicate) expect(JSON.parse(results.find(result => result.id === 'duplicate')!.output).error).toBeUndefined()
          return { calls: [], reply: { kind: 'saved', text: 'Плановые платежи теперь в «Ближайшем».' } }
        },
      }
    },
  }
  const [result] = await runEvaluation({ provider, scenarios: [{
    ...upcomingScenario,
    async setup(pool) {
      await upcomingScenario.setup!(pool)
      refs = await upcomingRefs(pool)
    },
  }] })
  expect(result?.transcript?.turns[0]?.modelSteps).toBe(2)
  const checks = result?.transcript?.turns[0]?.checks.join('\n')
  if (duplicate) {
    expect(result).toMatchObject({ passed: false, code: 'ASSERTION', steps: ['failed'] })
    expect(checks).toContain('Инструменты applyPlan=ok, changeWidgets=ok.')
    expect(checks).toContain('создан или закреплён дублирующий виджет')
  }
  else {
    expect(result).toMatchObject({ passed: true, steps: ['passed'] })
    expect(checks).toContain('Кедровый 2026-12-28 18243.67 RUB, Янтарный 2026-12-31 7061.09 RUB')
  }
})
