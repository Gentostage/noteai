import { expect, it } from 'vitest'
import type { ModelInput, ModelProvider } from '../server/assistant/provider'
import type { Command } from '../shared/commands'
import { dayAt } from '../scripts/eval/dialogues'
import { rulesNow } from '../scripts/eval/rules-new'
import { rulesScenarios } from '../scripts/eval/rules'
import { runEvaluation } from '../scripts/eval/runner'

const today = dayAt(rulesNow)
type Refs = Record<string, string>
type ModelCall = { name: string, args: unknown }
type ModelData = { sectionId: string | null, rules: { ruleId: string, version: number }[] }

const plan = (...commands: Command[]): ModelCall => ({ name: 'applyPlan', args: { commands } })

function fakeModel(makeCalls: (index: number, data: ModelData, refs: Refs, history: ModelInput['history']) => ModelCall[]): ModelProvider {
  let turn = 0
  const refs: Refs = {}
  return {
    start({ data, history }) {
      const index = turn++
      const calls = makeCalls(index, JSON.parse(data) as ModelData, refs, history)
      return {
        async step({ results }) {
          if (!results.length && calls.length) {
            return { calls: calls.map(({ name, args }, i) => ({ id: `tool-${i}`, name, arguments: JSON.stringify(args) })) }
          }
          for (const { output } of results) {
            const result = JSON.parse(output) as { error?: unknown, refs?: Refs }
            expect(result.error).toBeUndefined()
            Object.assign(refs, result.refs)
          }
          return { calls: [], reply: calls.length ? { kind: 'saved', text: 'Сохранил.' } : { kind: 'answer', text: 'Всё готово.' } }
        },
      }
    },
  }
}

type NewDialogue = 'rules-new-money' | 'rules-new-training' | 'rules-new-reading'

const fakeSections = {
  'rules-new-money': {
    name: 'Личные долги',
    rule: 'Деньги, которые я занял, доходом не считаю.',
    columns: [
      { op: 'addField', collectionId: '$collection', name: 'Сумма', type: 'money', ref: 'amount' },
      { op: 'createCollection', sectionId: '$section', name: 'Люди', ref: 'people' },
      { op: 'addField', collectionId: '$people', name: 'Имя', type: 'text', ref: 'personName' },
      { op: 'setTitleField', collectionId: '$people', fieldId: '$personName' },
      { op: 'addField', collectionId: '$collection', name: 'Кредитор', type: 'link', targetCollectionId: '$people', ref: 'lender' },
    ],
    fact: (refs: Refs, error: string | null): Command[] => [
      { op: 'createRecord', collectionId: refs.people!, ref: 'person', values: { [refs.personName!]: error === 'lender' ? 'Павел' : 'Лида' } },
      { op: 'createRecord', collectionId: refs.collection!, values: {
        [refs.lender!]: '$person', [refs.day!]: today, [refs.amount!]: {
          amount: '3750.50', currency: error === 'currency' ? 'USD' : 'RUB',
        },
      } },
    ],
  },
  'rules-new-training': {
    name: 'Тренировки',
    rule: 'Первое число — количество подходов, второе — повторы в каждом подходе.',
    columns: [
      { op: 'addField', collectionId: '$collection', name: 'Упражнение', type: 'text', ref: 'exercise' },
      { op: 'addField', collectionId: '$collection', name: 'Подходы', type: 'integer', unit: 'подходы', ref: 'sets' },
      { op: 'addField', collectionId: '$collection', name: 'Повторы в каждом подходе', type: 'integer', unit: 'повторов на подход', ref: 'reps' },
      { op: 'addField', collectionId: '$collection', name: 'Вес', type: 'decimal', unit: 'кг', ref: 'weight' },
    ],
    fact: (refs: Refs, error: string | null): Command[] => [{
      op: 'createRecord', collectionId: refs.collection!, values: {
        [refs.exercise!]: 'Приседания с гантелями', [refs.day!]: today, [refs.sets!]: 3,
        [refs.reps!]: error === 'reps' ? 24 : 8, [refs.weight!]: '12.5',
      },
    }],
  },
  'rules-new-reading': {
    name: 'Чтение',
    rule: 'Число после названия книги означает количество страниц, прочитанных за раз.',
    columns: [
      { op: 'addField', collectionId: '$collection', name: 'Книга', type: 'text', ref: 'book' },
      { op: 'addField', collectionId: '$collection', name: 'Страниц прочитано', type: 'integer', unit: 'стр.', ref: 'pages' },
    ],
    fact: (refs: Refs): Command[] => [{
      op: 'createRecord', collectionId: refs.collection!, values: {
        [refs.book!]: 'Город фонарей', [refs.day!]: today, [refs.pages!]: 27,
      },
    }],
  },
} satisfies Record<NewDialogue, { name: string, rule: string, columns: Command[], fact: (refs: Refs, error: string | null) => Command[] }>

const newSectionCases: { dialogue: NewDialogue, error: string | null, invariant?: string }[] = [
  { dialogue: 'rules-new-money', error: null },
  { dialogue: 'rules-new-money', error: 'rule', invariant: 'Сохранённые правила не содержат согласованный способ ведения' },
  { dialogue: 'rules-new-money', error: 'lender', invariant: 'Нужна одна запись долга Лиде' },
  { dialogue: 'rules-new-money', error: 'currency', invariant: 'Нужна одна запись долга Лиде' },
  { dialogue: 'rules-new-training', error: null },
  { dialogue: 'rules-new-training', error: 'named-counts' },
  { dialogue: 'rules-new-training', error: 'unit', invariant: 'весом в килограммах' },
  { dialogue: 'rules-new-training', error: 'reps', invariant: '3 подхода по 8 повторов' },
  { dialogue: 'rules-new-reading', error: null },
  { dialogue: 'rules-new-reading', error: 'rule', invariant: 'Сохранённые правила не содержат согласованный способ ведения' },
  { dialogue: 'rules-new-reading', error: 'profile-rule', invariant: 'В одной группе журнала с созданием раздела' },
  { dialogue: 'rules-new-reading', error: 'no-rule', invariant: 'В одной группе журнала с созданием раздела' },
  { dialogue: 'rules-new-reading', error: 'fact-rule', invariant: 'Запись факта изменила исходные правила раздела' },
]

it.each(newSectionCases)('проверяет $dialogue по записи в БД ($error)', async ({ dialogue, error, invariant }) => {
  const scenario = rulesScenarios.find(item => item.dialogue === dialogue)!
  const fixture = fakeSections[dialogue]
  const wrongRule = dialogue === 'rules-new-money' ? 'Считать заём доходом.' : 'Веди дневник аккуратно.'
  const rule = { title: 'Порядок учёта', text: error === 'rule' ? wrongRule : fixture.rule }
  const provider = fakeModel((index, data, refs, history) => {
    if (index === 0) {
      expect(data.sectionId).toBeNull()
      expect(history.at(-1)?.content).toBe(scenario.phrases[0])
      const setupRules: Command[] = error === 'no-rule' ? [] : [{ op: 'rememberRule', sectionId: '$section', ...rule }]
      const calls = [plan(
        { op: 'createSection', name: fixture.name, ref: 'section' },
        { op: 'createCollection', sectionId: '$section', name: fixture.name, ref: 'collection' },
        { op: 'addField', collectionId: '$collection', name: 'Дата', type: 'date', ref: 'day' },
        ...fixture.columns.map(field => field.op === 'addField' && (
          (error === 'unit' && field.ref === 'weight') || (error === 'named-counts' && field.type === 'integer'))
          ? { ...field, unit: undefined } : field),
        ...setupRules,
      )]
      if (error === 'profile-rule') calls.push({ name: 'saveNote', args: { ...rule, enabled: true } })
      return calls
    }
    expect(index).toBe(1)
    expect(data.sectionId).toBe(refs.section)
    expect(history).toEqual([{ role: 'user', content: scenario.phrases[1] }])
    expect(data.rules).toHaveLength(1)
    const calls = [plan(...fixture.fact(refs, error))]
    if (error === 'fact-rule') calls.push({
      name: 'saveNote', args: { title: 'Дополнительная запись', text: 'Заноси число прочитанных страниц за один раз.', enabled: true },
    })
    return calls
  })
  const [result] = await runEvaluation({ provider, scenarios: [scenario] })
  expect(result?.transcript?.turns.map(turn => turn.user)).toEqual(scenario.phrases)
  if (!invariant) {
    expect(result).toMatchObject({ passed: true, steps: ['passed', 'passed'] })
    return
  }
  const failureAt = error === 'lender' || error === 'currency' || error === 'reps' || error === 'unit' || error === 'fact-rule' ? 1 : 0
  expect(result).toMatchObject({ passed: false, code: 'ASSERTION' })
  expect(result?.transcript?.turns[failureAt]?.checks.join('\n')).toContain(invariant)
})

it.each([false, true])('проверяет подстановку после изменения правила (ошибочная ссылка — %s)', async (staleProject) => {
  const scenario = rulesScenarios.find(item => item.dialogue === 'rules-behavior')!
  let fixture: Refs = {}
  const provider = fakeModel((index, data) => {
    const text = (project: string) => `Если проект не указан, подставляй проект «${project}».`
    const rule = data.rules[0]
    if (index === 0) return [{ name: 'saveNote', args: { title: 'Подстановка проекта', text: text('Афиша'), enabled: true } }]
    if (index === 2 || index === 5) return [{
      name: 'saveNote',
      args: { id: rule?.ruleId, expectedVersion: rule?.version, ...(index === 2 ? { text: text('Макет') } : { enabled: false }) },
    }]
    const area = index === 4 ? 'workshop' : 'studio'
    const project = index === 1 || (index === 3 && staleProject) ? fixture.studioPoster : index === 3 ? fixture.studioLayout : null
    return [plan({ op: 'createRecord', collectionId: fixture[`${area}Time`]!, values: {
      [fixture[`${area}Day`]!]: today, [fixture[`${area}Minutes`]!]: index === 1 ? 17 : index === 6 ? 29 : 23,
      [fixture[`${area}Project`]!]: project ?? null,
    } })]
  })
  const [result] = await runEvaluation({ provider, scenarios: [{
    ...scenario,
    async setup(pool) {
      await scenario.setup!(pool)
      const { rows } = await pool.query<{ refs: Refs }>('select refs from app.change_groups where client_id = $1', ['eval-rules-behavior-fixture'])
      fixture = rows[0]!.refs
    },
  }] })
  if (staleProject) {
    expect(result).toMatchObject({ passed: false, code: 'ASSERTION', steps: ['passed', 'passed', 'passed', 'failed', 'not-run', 'not-run', 'not-run'] })
    expect(result?.transcript?.turns[3]?.checks.join('\n')).toContain('запись на 23 мин. получила неверный проект')
  }
  else {
    expect(result).toMatchObject({ passed: true, steps: Array(7).fill('passed') })
  }
})

it.each([false, true])('проверяет, что после поправки предложение было сохранено и отклонено (%s)', async (suggest) => {
  const scenario = rulesScenarios.find(item => item.dialogue === 'rules-suggestion')!
  let fixture: Refs = {}
  const provider = fakeModel((index) => {
    const calls = [plan({
      op: 'updateRecord', collectionId: fixture.runs!, recordId: index === 0 ? fixture.lighthouse! : fixture.cloud!,
      expectedVersion: 1, values: { [fixture.copies!]: index === 0 ? 12 : 9, [fixture.boxes!]: null },
    })]
    if (suggest) {
      calls.push({ name: 'suggestRule', args: { title: 'Тираж экземплярами', text: 'Тираж по умолчанию записывай в экземплярах.' } })
    }
    return calls
  })
  const [result] = await runEvaluation({ provider, scenarios: [{
    ...scenario,
    async setup(pool) {
      await scenario.setup!(pool)
      const { rows } = await pool.query<{ refs: Refs }>('select refs from app.change_groups where client_id = $1', ['eval-rules-suggestion-fixture'])
      fixture = rows[0]!.refs
    },
  }] })
  if (suggest) {
    expect(result).toMatchObject({ passed: true, steps: ['passed', 'passed'] })
  }
  else {
    expect(result).toMatchObject({ passed: false, code: 'ASSERTION', steps: ['failed', 'not-run'] })
    expect(result?.transcript?.turns[0]?.checks.join('\n')).toContain('К первому ответу требуется одно предложение')
  }
})
