import { describe, expect, it } from 'vitest'
import { computedFixtureRefs, computedScenarios } from '../scripts/eval/computed'
import { runEvaluation } from '../scripts/eval/runner'
import type { ModelProvider } from '../server/assistant/provider'
import type { Command } from '../shared/commands'

const checkedValues: Record<string, string[]> = {
  'existing-balances': ['Кедр. Остаток 889.4 RUB, ожидается 889.4 RUB.', 'Поездки. Остаток 165.25 EUR, ожидается 165.25 EUR.'],
  'new-balances': ['Липа. Остаток 2750 RUB, ожидается 2750 RUB.', 'Резерв. Остаток 5100 RUB, ожидается 5100 RUB.'],
  'subscription-usage': ['Утренний. Тренировок 2, ожидается 2.', 'Вечерний. Тренировок 1, ожидается 1.',
    'Запасной. Тренировок 0, ожидается 0.'],
}

function fromScratch(includeBalance: boolean): Command[] {
  return [
    { op: 'createSection', name: 'Финансы', ref: 'finance' },
    { op: 'createCollection', sectionId: '$finance', name: 'Кошельки', ref: 'wallets' },
    { op: 'createCollection', sectionId: '$finance', name: 'Движения', ref: 'ledger' },
    { op: 'createCollection', sectionId: '$finance', name: 'Виды', ref: 'categories' },
    { op: 'addField', collectionId: '$categories', name: 'Тип', type: 'text', ref: 'description' },
    { op: 'setTitleField', collectionId: '$categories', fieldId: '$description' },
    { op: 'addField', collectionId: '$wallets', name: 'Подпись', type: 'text', ref: 'title' },
    { op: 'setTitleField', collectionId: '$wallets', fieldId: '$title' },
    { op: 'addField', collectionId: '$ledger', name: 'Кошелёк', type: 'link', targetCollectionId: '$wallets', ref: 'wallet' },
    { op: 'addField', collectionId: '$ledger', name: 'Когда', type: 'date', ref: 'date' },
    { op: 'addField', collectionId: '$ledger', name: 'Вид', type: 'link', targetCollectionId: '$categories', ref: 'marker' },
    { op: 'addField', collectionId: '$ledger', name: 'Сколько', type: 'money', ref: 'amount' },
    { op: 'createRecord', collectionId: '$categories', values: { $description: 'Начальный остаток' }, ref: 'initial' },
    { op: 'createRecord', collectionId: '$categories', values: { $description: 'Расход' }, ref: 'expense' },
    { op: 'createRecord', collectionId: '$wallets', values: { $title: 'Карта Липа' }, ref: 'card' },
    { op: 'createRecord', collectionId: '$wallets', values: { $title: 'Резерв' }, ref: 'reserve' },
    ...(includeBalance ? [{
      op: 'addComputedField' as const, collectionId: '$wallets', name: 'Остаток',
      computed: {
        sourceCollectionId: '$ledger', linkFieldId: '$wallet', aggregate: 'sum' as const, fieldId: '$amount', filters: [],
        sinceLast: { dateFieldId: '$date', partitionFieldId: '$wallet', markerFieldId: '$marker', markerValue: '$initial' },
      },
    }] : []),
  ]
}

function operations(refs: Record<string, string>): Command[] {
  return [
    { wallet: 'card', date: '2026-11-09', amount: '-200' },
    { wallet: 'card', date: '2026-11-10', amount: '3200', marker: true },
    { wallet: 'reserve', date: '2026-11-10', amount: '5100', marker: true },
    { wallet: 'card', date: '2026-11-11', amount: '-450' },
  ].map(({ wallet, date, marker, amount }) => ({
    op: 'createRecord', collectionId: refs.ledger!, values: {
      [refs.wallet!]: refs[wallet]!, [refs.date!]: date, [refs.marker!]: marker ? refs.initial! : refs.expense!,
      [refs.amount!]: { amount, currency: 'RUB' },
    },
  }))
}

function addToExisting(dialogue: string, refs: Record<string, string>): Command {
  if (dialogue === 'subscription-usage') {
    return {
      op: 'addComputedField', collectionId: refs.subscriptions!, name: 'Занятий списано',
      computed: { sourceCollectionId: refs.workouts!, linkFieldId: refs.passLink!, aggregate: 'count', filters: [] },
    }
  }
  return {
    op: 'addComputedField', collectionId: refs.accounts!, name: 'Доступно',
    computed: {
      sourceCollectionId: refs.ledger!, linkFieldId: refs.account!, aggregate: 'sum', fieldId: refs.amount!, filters: [],
      sinceLast: { dateFieldId: refs.date!, partitionFieldId: refs.account!, markerFieldId: refs.category!, markerValue: refs.opening! },
    },
  }
}

describe('eval вычисляемых столбцов', () => {
  it.each(computedScenarios.flatMap(scenario => [true, false].map(computed => ({ scenario, computed }))))(
    '$scenario.name, вычисляемый столбец $computed', async ({ scenario, computed }) => {
      let refs: Record<string, string> = {}
      const seen: { text: string, sectionId: string | null }[] = []
      const provider: ModelProvider = {
        start({ history, data }) {
          const index = seen.length
          seen.push({ text: history.at(-1)?.content ?? '', sectionId: JSON.parse(data).sectionId })
          return {
            async step({ results }) {
              if (results.length) {
                for (const result of results) Object.assign(refs, JSON.parse(result.output).refs)
                return { reply: { kind: 'saved', text: 'Текст намеренно не содержит данных проверки.' }, calls: [] }
              }
              const calls = []
              const commands = scenario.dialogue === 'new-balances' ? (index === 0 ? fromScratch(computed) : operations(refs))
                : computed ? [addToExisting(scenario.dialogue, refs)] : []
              if (commands.length) calls.push({ id: 'plan', name: 'applyPlan', arguments: JSON.stringify({ commands }) })
              if (!computed && index === 0) {
                calls.push({ id: 'rule', name: 'saveNote', arguments: JSON.stringify({ title: 'Условие', text: scenario.phrases[0], enabled: true }) })
              }
              return { calls }
            },
          }
        },
      }
      const [result] = await runEvaluation({ provider, scenarios: [{
        ...scenario,
        async setup(pool) {
          if (!scenario.setup) return
          await scenario.setup(pool)
          refs = await computedFixtureRefs(pool)
        },
      }] })
      expect(seen.map(({ text }) => text)).toEqual(scenario.phrases)
      if (scenario.dialogue === 'new-balances') {
        expect(seen.map(({ sectionId }) => sectionId)).toEqual([null, refs.finance])
      }
      expect(result?.passed).toBe(computed)
      expect(result?.steps).toEqual(scenario.phrases.map(() => computed ? 'passed' : 'failed'))
      const turn = result?.transcript?.turns[computed ? seen.length - 1 : 0]
      expect(turn?.modelSteps).toBe(2)
      if (computed) {
        expect(turn?.checks).toEqual(expect.arrayContaining(checkedValues[scenario.dialogue]!))
      }
      else {
        expect(result).toMatchObject({ code: 'ASSERTION' })
        expect(turn?.checks).toEqual(expect.arrayContaining([
          'Итог saved. В журнале этого сообщения есть изменения.',
          expect.stringContaining('saveNote=ok'),
          expect.stringMatching(/^Нарушение\. На .* нет .*вычисляемого/),
        ]))
      }
    },
  )
})
