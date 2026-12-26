import { describe, expect, it } from 'vitest'
import type { Command } from '../shared/commands'
import type { FieldValue } from '../shared/fields'
import type { ModelProvider, ToolCall } from '../server/assistant/provider'
import { applyPlan, runQuery } from '../server/engine'
import { dayAt, evalTimeZone, type DialogueScenario } from '../scripts/eval-dialogues'
import { eventEvalNow, eventFixtureRefs, eventScenarios, verifySupplyBalances } from '../scripts/eval-events'
import { runEvaluation } from '../scripts/eval-runner'
import { withTemporaryDatabase } from './temp-db'

type Refs = Awaited<ReturnType<typeof eventFixtureRefs>>
type EventDialogue = Parameters<typeof eventFixtureRefs>[1]

const today = dayAt(eventEvalNow)
const tomorrow = dayAt(eventEvalNow, 1)
const localMidnight = new Date(`${tomorrow}T00:00:00+03:00`)
const rub = (amount: string) => ({ amount, currency: 'RUB' })
const tool = (name: string, input: unknown): ToolCall => ({ id: name, name, arguments: JSON.stringify(input) })
const plan = (commands: Command[]) => tool('applyPlan', { commands })

function entry(refs: Refs, values: Record<string, FieldValue>): Command {
  return { op: 'createRecord', collectionId: refs.ledger!, values }
}

function money(refs: Refs): Command[] {
  const monthEnd = '2026-12-31'
  return [
    { op: 'updateRecord', collectionId: refs.ledger!, recordId: refs.wrongExpense!, values: {
      [refs.to!]: refs.reserve!, [refs.category!]: null,
    } },
    entry(refs, {
      [refs.day!]: today, [refs.from!]: refs.reserve!, [refs.loan!]: refs.creditCard!, [refs.value!]: rub('-16432'),
      [refs.category!]: refs.cardRepayment!, [refs.loanMark!]: true, [refs.bankAvailable!]: rub('48600'),
    }),
    entry(refs, {
      [refs.day!]: monthEnd, [refs.from!]: refs.reserve!, [refs.loan!]: refs.mortgage!, [refs.value!]: rub('-38729'),
      [refs.split!]: true, [refs.estimated!]: true,
    }),
    entry(refs, {
      [refs.day!]: monthEnd, [refs.from!]: refs.reserve!, [refs.loan!]: refs.parking!, [refs.value!]: rub('-8365.42'),
      [refs.split!]: true, [refs.estimated!]: true,
    }),
  ]
}

function supply(refs: Refs): Command[] {
  return [
    entry(refs, { [refs.day!]: today, [refs.from!]: refs.home!, [refs.to!]: refs.travel!, [refs.value!]: -6, [refs.drug!]: refs.vitamin! }),
    entry(refs, { [refs.day!]: tomorrow, [refs.from!]: refs.home!, [refs.value!]: -2, [refs.drug!]: refs.vitamin! }),
  ]
}

function hours(refs: Refs, review = 30): Command {
  return entry(refs, {
    [refs.day!]: tomorrow, [refs.from!]: refs.irina!, [refs.to!]: refs.maxim!, [refs.value!]: -90,
    [refs.practice!]: 60, [refs.review!]: review,
  })
}

const commandsByDialogue: Record<EventDialogue, (refs: Refs) => Command[]> = {
  'events-money': money,
  'events-supply': supply,
  'events-hours': refs => [hours(refs)],
}

function stub(call: (phrase: string) => ToolCall, seen: string[]): ModelProvider {
  return {
    start({ history, data }) {
      const { now } = JSON.parse(data)
      expect(now).toBe(new Intl.DateTimeFormat('ru-RU', { timeZone: evalTimeZone, dateStyle: 'full', timeStyle: 'short' }).format(eventEvalNow))
      const phrase = history.at(-1)?.content ?? ''
      seen.push(phrase)
      return {
        async step({ results }) {
          if (!results.length) return { calls: [call(phrase)] }
          if (JSON.parse(results[0]!.output).error) {
            return { reply: { kind: 'clarification', text: 'Уточните разбивку?' }, calls: [] }
          }
          return { reply: { kind: 'saved', text: 'Сохранил.' }, calls: [] }
        },
      }
    },
  }
}

describe('eval связанных событий', () => {
  it.each(eventScenarios)('$name через инструменты модели и временную БД', async (scenario) => {
    const dialogue = scenario.dialogue as EventDialogue
    const seen: string[] = []
    let refs: Refs
    const provider = stub(() => plan(commandsByDialogue[dialogue](refs)), seen)
    const [result] = await runEvaluation({ provider, scenarios: [{
      ...scenario,
      async setup(pool) {
        await scenario.setup!(pool)
        refs = await eventFixtureRefs(pool, dialogue)
      },
    }] })
    expect(seen).toEqual(scenario.phrases)
    expect(result).toMatchObject({ passed: true, steps: ['passed'] })
    expect(result?.transcript?.turns[0]?.checks).toContain('Инструменты applyPlan=ok.')
  })

  it('учитывает отметку пересчёта только с её даты', async () => {
    const scenario = eventScenarios.find(scenario => scenario.dialogue === 'events-supply')!
    await withTemporaryDatabase(async (pool) => {
      await scenario.setup!(pool)
      const refs = await eventFixtureRefs(pool, 'events-supply')
      const context = { pool, timeZone: evalTimeZone, now: eventEvalNow }
      await applyPlan(supply(refs), { ...context, clientId: 'schedule-intake', source: scenario.phrases[0]! })
      await verifySupplyBalances(pool, refs, localMidnight, '22', '6')
      await applyPlan([
        entry(refs, { [refs.day!]: tomorrow, [refs.from!]: refs.home!, [refs.stocktake!]: true, [refs.value!]: 11, [refs.drug!]: refs.vitamin! }),
      ], { ...context, clientId: 'stocktake', source: 'Пересчитал: дома осталось 11 таблеток витамина D.' })
      await verifySupplyBalances(pool, refs, new Date(localMidnight.getTime() - 1), '24', '6')
      await verifySupplyBalances(pool, refs, localMidnight, '11', '6')
    })
  })

  it('отклоняет весь план с неверной разбивкой и отменяет корректную передачу', async () => {
    const scenario = eventScenarios.find(scenario => scenario.dialogue === 'events-hours')!
    const invalid = 'Передай ещё 90 минут занятия от Ирины Максиму, из них 60 минут практики и 29 минут разбора.'
    const undo = 'Отмени передачу занятия.'
    let refs: Refs
    const seen: string[] = []
    const provider = stub((phrase) => {
      if (phrase === undo) return tool('undo', {})
      if (phrase === invalid) return plan([
        entry(refs, { [refs.day!]: today, [refs.from!]: refs.irina!, [refs.value!]: 5 }),
        hours(refs, 29),
      ])
      return plan([hours(refs)])
    }, seen)
    const acceptance: DialogueScenario = {
      ...scenario, phrases: [...scenario.phrases, invalid, undo],
      stepNames: [...scenario.stepNames, 'Отклонение неверной разбивки', 'Отмена передачи'], readOnly: [1],
      async setup(pool) {
        await scenario.setup!(pool)
        refs = await eventFixtureRefs(pool, 'events-hours')
      },
      async verify(pool, index, turns, note) {
        if (index < 2) {
          if (index === 1) expect(turns[index]?.steps).toContainEqual(expect.objectContaining({
            name: 'applyPlan', ok: false, result: expect.objectContaining({ error: expect.objectContaining({ code: 'VALIDATION' }) }),
          }))
          await scenario.verify(pool, index, turns, note)
          return
        }
        const [ledger, totals] = await Promise.all([
          runQuery({ collectionId: refs.ledger, timeline: 'all' }, { pool, now: localMidnight, timeZone: evalTimeZone }),
          runQuery({ collectionId: refs.owners, select: [{ key: 'value', field: { fieldId: refs.balance } }] },
            { pool, now: localMidnight, timeZone: evalTimeZone }),
        ])
        expect(ledger.rows.map(row => row.id).sort()).toEqual([refs.assigned, refs.empty].sort())
        expect(totals.rows.map(row => [row.id, String(row.value)])).toEqual(expect.arrayContaining([[refs.irina, '90'], [refs.maxim, '0']]))
      },
    }
    const [result] = await runEvaluation({ provider, scenarios: [acceptance] })
    expect(seen).toEqual(acceptance.phrases)
    expect(result).toMatchObject({ passed: true, steps: ['passed', 'passed', 'passed'] })
    expect(result?.transcript?.turns[1]?.checks).toContain('Инструменты applyPlan=error.')
    expect(result?.transcript?.turns[2]?.checks).toContain('Инструменты undo=ok.')
  })
})
