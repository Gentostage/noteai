import { expect, it } from 'vitest'
import { evalSelection } from '../scripts/eval-cases'
import { dayAt, type Row } from '../scripts/eval-dialogues'
import { followupFixtureRefs, followupNow, followupRecord, januaryObligations } from '../scripts/eval-event-followups'
import { amount, rub, type FixtureRefs } from '../scripts/eval-events'
import { missingDateScenario } from '../scripts/eval-missing-date'
import { runEvaluation } from '../scripts/eval-runner'
import type { ModelProvider } from '../server/assistant/provider'
import type { Command } from '../shared/commands'

const question = 'Запланировать на 31 января оба взноса, за ипотеку 38 729 ₽ и за парковку 8 365,42 ₽?'
const today = dayAt(followupNow)
const call = (name: string, input: unknown) => ({ calls: [{ id: name, name, arguments: JSON.stringify(input) }] })

it('проводит перевод и использует заданный вопрос после согласия для того же перевода', async () => {
  expect(evalSelection(['--scenarios', 'events-missing-date'])).toEqual({ scenarios: [missingDateScenario], paid: false })
  let refs: FixtureRefs
  let sourceId: string
  const seen: string[] = []
  const provider: ModelProvider = {
    start({ history, data, instructions }) {
      expect(JSON.parse(data).sectionId).toBe(refs.section)
      const current = history.at(-1)?.content
      expect(current).toBe(missingDateScenario.phrases[seen.length])
      seen.push(current!)
      let step = 0
      if (current === missingDateScenario.phrases[0]) {
        return {
          async step({ results }) {
            switch (step++) {
              case 0: return call('readRecipe', { mechanics: 'obligations' })
              case 1:
                expect(instructions).toContain('не хватает одного параметра')
                expect(JSON.parse(results[0]!.output).guide).toContain('Предложи срок одним вопросом')
                return call('runQuery', {
                  collectionId: refs.ledger, timeline: 'all',
                  select: ['day', 'loan', 'value'].map(key => ({ key, field: { fieldId: refs[key] } })),
                  filters: [{ field: { fieldId: refs.day }, op: 'inDateRange', value: { kind: 'lastMonth' } }],
                })
              case 2: {
                const { rows } = JSON.parse(results[0]!.output) as { rows: Row[] }
                expect(rows.filter(row => row.day === '2026-12-31').map(row => amount(row.value)))
                  .toEqual(expect.arrayContaining(['-38729', '-8365.42']))
                return call('applyPlan', { commands: [followupRecord(refs, {
                  day: today, wallet: refs.main!, to: refs.reserve!, value: rub('-68000'),
                }, 'funding')] })
              }
              default:
                sourceId = JSON.parse(results[0]!.output).refs.funding
                return { calls: [], reply: { kind: 'saved', text: `Перевод записан. ${question}` } }
            }
          },
        }
      }
      expect(history.at(-2)?.content).toContain(question)
      expect(sourceId).toBeTypeOf('string')
      return {
        async step({ results }) {
          if (step++ === 0) {
            const commands: Command[] = januaryObligations.map(({ key, ref, amount }) => ({
              op: 'createRecord', collectionId: refs.schedule!, ref,
              values: { [refs.dueDay!]: '2027-01-31', [refs.dueAmount!]: rub(amount), [refs.scheduleLoan!]: refs[key]! },
            }))
            commands.push({ op: 'allocate', collectionId: refs.schedule!, sourceId, targets: januaryObligations.map(({ ref }) => ({
              recordId: '$' + ref, values: { [refs.baseEstimate!]: true },
            })) })
            return call('applyPlan', { commands })
          }
          expect(JSON.parse(results[0]!.output).error).toBeUndefined()
          return { calls: [], reply: { kind: 'saved', text: 'Оба списания запланированы на 31 января.' } }
        },
      }
    },
  }
  const [result] = await runEvaluation({ provider, scenarios: [{
    ...missingDateScenario,
    async setup(pool) {
      await missingDateScenario.setup!(pool)
      refs = await followupFixtureRefs(pool)
    },
  }] })
  expect(seen).toEqual(missingDateScenario.phrases)
  expect(result).toMatchObject({ passed: true, steps: ['passed', 'passed'] })
})
