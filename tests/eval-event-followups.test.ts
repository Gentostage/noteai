import { expect, it } from 'vitest'
import type { Command } from '../shared/commands'
import type { ModelProvider } from '../server/assistant/provider'
import { dayAt, evalTimeZone } from '../scripts/eval/dialogues'
import { followupFixtureRefs, followupNow, followupRecord, followupScenario, januaryObligations } from '../scripts/eval/event-followups'
import { rub, type FixtureRefs } from '../scripts/eval/events'
import { runEvaluation } from '../scripts/eval/runner'

const today = dayAt(followupNow)

function allocate(refs: FixtureRefs): Command[] {
  return [
    followupRecord(refs, { day: today, wallet: refs.main!, to: refs.reserve!, value: rub('-68000') }, 'januaryTransfer'),
    ...januaryObligations.map(({ key, ref, day, amount }): Command => ({
      op: 'createRecord', collectionId: refs.schedule!, ref,
      values: { [refs.dueDay!]: day, [refs.dueAmount!]: rub(amount), [refs.scheduleLoan!]: refs[key]! },
    })),
    {
      op: 'allocate', collectionId: refs.schedule!, sourceId: '$januaryTransfer',
      targets: [
        { recordId: '$parkingDue', ref: 'parkingExecution', values: { [refs.baseEstimate!]: true } },
        { recordId: '$mortgageDue', ref: 'mortgageExecution', values: { [refs.baseEstimate!]: true } },
      ],
    },
  ]
}

it('проводит весь январский диалог в одном чате с реальными инструментами и проверкой БД', async () => {
  let refs: FixtureRefs
  let mortgageExecution: string | undefined
  const seen: string[] = []
  const commands = (index: number): Command[] => {
    switch (index) {
      case 0: return allocate(refs)
      case 1:
        expect(mortgageExecution).toBeTypeOf('string')
        return [{ op: 'fulfill', collectionId: refs.ledger!, recordId: mortgageExecution! }]
      case 2: return [followupRecord(refs, {
        day: today, wallet: refs.main!, loan: refs.creditCard!, value: rub('-41000'),
      }, undefined, true)]
      case 3: return [{ op: 'markValue', fieldId: refs.manualDebt!, recordId: refs.mortgage!, value: rub('2365200') }]
      default: throw new Error('В сценарии четыре хода')
    }
  }
  const provider: ModelProvider = {
    start({ history, data }) {
      const index = seen.length
      const { sectionId, now } = JSON.parse(data)
      expect(sectionId).toBe(refs.section)
      expect(now).toBe(new Intl.DateTimeFormat('ru-RU', { timeZone: evalTimeZone, dateStyle: 'full', timeStyle: 'short' }).format(followupNow))
      expect(history.filter(({ role }) => role === 'user').map(({ content }) => content)).toEqual(followupScenario.phrases.slice(0, index + 1))
      seen.push(history.at(-1)?.content ?? '')
      return {
        async step({ results }) {
          if (!results.length) return { calls: [{ id: 'plan', name: 'applyPlan', arguments: JSON.stringify({ commands: commands(index) }) }] }
          const result = JSON.parse(results[0]!.output)
          expect(result.error).toBeUndefined()
          if (index === 0) mortgageExecution = result.refs.mortgageExecution
          return { reply: { kind: 'saved', text: 'Сохранил.' }, calls: [] }
        },
      }
    },
  }
  const [result] = await runEvaluation({ provider, scenarios: [{
    ...followupScenario,
    async setup(pool) {
      await followupScenario.setup!(pool)
      refs = await followupFixtureRefs(pool)
    },
  }] })
  expect(seen).toEqual(followupScenario.phrases)
  expect(result).toMatchObject({ passed: true, steps: ['passed', 'passed', 'passed', 'passed'] })
  expect(result?.transcript?.turns.map(turn => turn.checks.includes('Инструменты applyPlan=ok.'))).toEqual([true, true, true, true])
})
