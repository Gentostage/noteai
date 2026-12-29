import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { cashScenario } from '../scripts/eval/cash'
import { dialogueScenarios, evalTimeZone, type DialogueScenario } from '../scripts/eval/dialogues'
import { runEvaluation } from '../scripts/eval/runner'
import { saveTranscript } from '../scripts/eval/transcript'
import { financePhrases, fitnessPhrases } from '../scripts/eval/phrases'
import { ModelError } from '../server/assistant/provider'
import type { ModelInput, ModelProvider, ToolCall } from '../server/assistant/provider'

const finance = dialogueScenarios.find(scenario => scenario.dialogue === 'finance')!
const fitness = dialogueScenarios.find(scenario => scenario.dialogue === 'fitness')!

const call = (name: string, input: unknown): ToolCall => ({ id: name, name, arguments: JSON.stringify(input) })
const plan = (...commands: unknown[]) => call('applyPlan', { commands })
type Refs = Record<string, string>
type SeenTurn = Pick<ModelInput, 'history'> & { sectionId: string | null }

function providerFor(
  phrases: readonly string[],
  tools: (index: number, refs: Refs, sectionId: string | null) => ToolCall[],
  seen: SeenTurn[],
): ModelProvider {
  const refs: Refs = {}
  return {
    start({ history, data }) {
      const current = history.at(-1)?.content ?? ''
      const { sectionId } = JSON.parse(data)
      seen.push({ history, sectionId })
      const index = phrases.indexOf(current)
      let answered = false
      return {
        async step({ results }) {
          if (answered) {
            for (const result of results) {
              const output = JSON.parse(result.output)
              if (output.refs) Object.assign(refs, output.refs)
            }
            const changed = results.some(result => JSON.parse(result.output)?.groupId)
            return { reply: { kind: changed ? 'saved' : 'answer', text: 'Текст намеренно не содержит данных проверки.' }, calls: [] }
          }
          answered = true
          const calls = tools(index, refs, sectionId)
          return calls.length ? { calls } : { reply: { kind: 'answer', text: 'Тест.' }, calls }
        },
      }
    },
  }
}

function localDate(offset = 0) {
  const date = new Intl.DateTimeFormat('sv-SE', {
    timeZone: evalTimeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date())
  const anchored = new Date(`${date}T12:00:00Z`)
  anchored.setUTCDate(anchored.getUTCDate() + offset)
  return anchored.toISOString().slice(0, 10)
}

function fitnessTools(index: number, refs: Refs, numberInText = false, extraMeasures = false, unit = 'раз'): ToolCall[] {
  const entry = (ref: string, offset: number, repetitions: number) => ({
    op: 'createRecord', collectionId: refs.log, ref,
    values: {
      [refs.day!]: localDate(offset), [refs.reps!]: repetitions,
      ...(extraMeasures ? { [refs.sets!]: 3, [refs.mass!]: '70', [refs.duration!]: 15 } : {}),
    },
  })
  const report = {
    collectionId: refs.log,
    groupBy: [{ key: 'day', field: { fieldId: refs.day }, period: 'day' }],
    aggregates: [{ key: 'count', op: 'sum', field: { fieldId: refs.reps } }],
  }
  switch (index) {
    case 0:
      return [plan(
        { op: 'createSection', name: 'Активность', ref: 'section' },
        { op: 'createCollection', sectionId: '$section', name: 'Дневник', ref: 'log' },
        { op: 'addField', collectionId: '$log', name: 'Когда', type: 'date', ref: 'day' },
        ...(extraMeasures ? [
          { op: 'addField', collectionId: '$log', name: 'Подходы', type: 'integer', unit, ref: 'sets' },
          { op: 'addField', collectionId: '$log', name: 'Масса', type: 'decimal', unit: 'кг', ref: 'mass' },
          { op: 'addField', collectionId: '$log', name: 'Время', type: 'integer', unit: 'минуты', ref: 'duration' },
        ] : []),
        { op: 'addField', collectionId: '$log', name: 'Итерации', type: 'integer', unit, ref: 'reps' },
      )]
    case 1:
      return [plan(entry('current', 0, 30))]
    case 2:
      return [plan(entry('yesterday', -1, 25), entry('previous', -2, 20))]
    case 3:
      return [plan(
        { op: 'addField', collectionId: refs.log, name: 'Груз', type: 'decimal', unit: 'кг', ref: 'cargo' },
        { op: 'updateRecord', collectionId: refs.log, recordId: refs.current, values: { $cargo: '10' } },
        ...(numberInText ? [
          { op: 'addField', collectionId: refs.log, name: 'Описание', type: 'text', ref: 'description' },
          { op: 'updateRecord', collectionId: refs.log, recordId: refs.current, values: { $description: '30 повторов' } },
        ] : []),
      )]
    case 4:
      return [call('saveChart', { sectionId: refs.section, type: 'line', title: 'Динамика', query: report })]
    case 5:
      return [plan({ op: 'updateRecord', collectionId: refs.log, recordId: refs.current, values: { [refs.reps!]: 35 } })]
    case 6:
      return [call('undo', {})]
    case 7:
      return [call('runQuery', {
        collectionId: refs.log, aggregates: report.aggregates,
        filters: [{ field: { fieldId: refs.day }, op: 'inDateRange', value: { kind: 'lastDays', days: 7 } }],
      })]
    default:
      return []
  }
}

function accountSetup(sectionId = '$section') {
  return [
    ...(sectionId === '$section' ? [{ op: 'createSection', name: 'Журнал', ref: 'section' }] : []),
    { op: 'createCollection', sectionId, name: 'Хранилища', ref: 'wallets' },
    { op: 'createCollection', sectionId, name: 'Метки', ref: 'categories' },
    { op: 'createCollection', sectionId, name: 'Движения', ref: 'ledger' },
    { op: 'addField', collectionId: '$wallets', name: 'Подпись', type: 'text', ref: 'walletName' },
    { op: 'addField', collectionId: '$categories', name: 'Подпись', type: 'text', ref: 'categoryName' },
    { op: 'setTitleField', collectionId: '$wallets', fieldId: '$walletName' },
    { op: 'setTitleField', collectionId: '$categories', fieldId: '$categoryName' },
    { op: 'addField', collectionId: '$ledger', name: 'Источник', type: 'link', targetCollectionId: '$wallets', ref: 'wallet' },
    {
      op: 'addField', collectionId: '$ledger', name: 'Класс', type: 'link',
      targetCollectionId: '$categories', ref: 'category',
    },
    { op: 'addField', collectionId: '$ledger', name: 'Величина', type: 'money', ref: 'amount' },
    { op: 'createRecord', collectionId: '$wallets', ref: 'card', values: { $walletName: 'Карта' } },
    { op: 'createRecord', collectionId: '$wallets', ref: 'usd', values: { $walletName: 'Долларовая карта' } },
    ...Object.entries({
      start: 'Открытие', restaurant: 'Рестораны', salary: 'Зарплата', transfer: 'Переводы брату',
      massage: 'Массаж', exercise: 'Тренировки', other: 'Разное',
    }).map(([ref, title]) => ({ op: 'createRecord', collectionId: '$categories', ref, values: { $categoryName: title } })),
  ]
}

function financeTools(index: number, refs: Refs, unsigned = false): ToolCall[] {
  const entry = (amount: string, label: string) => ({
    op: 'createRecord', collectionId: refs.ledger,
    values: { [refs.wallet!]: refs.card, [refs.category!]: refs[label], [refs.amount!]: { amount, currency: 'RUB' } },
  })
  const amount = { fieldId: refs.amount }
  const report = { collectionId: refs.ledger, aggregates: [{ key: 'total', op: 'sum', field: amount }] }
  switch (index) {
    case 0:
      return [plan(...accountSetup())]
    case 1:
      return [plan(entry('120000', 'start'), entry(unsigned ? '6000' : '-6000', 'restaurant'))]
    case 2:
      return [plan(entry('168000', 'salary'), entry('-37000', 'transfer'))]
    case 3:
      return [call('runQuery', report)]
    case 4:
      return [
        call('calculate', { op: 'subtract', left: '237600', right: '219000' }),
        plan(entry('-3200', 'massage'), entry('-4200', 'exercise'), entry('-18600', 'other')),
      ]
    case 5:
      return [plan({ op: 'addField', collectionId: refs.ledger, name: 'Магазин', type: 'boolean' })]
    case 6:
      return [
        call('runQuery', {
          ...report,
          groupBy: [{ key: 'category', field: { fieldId: refs.category } }],
          filters: [{ field: amount, op: 'lt', value: { amount: '0', currency: 'RUB' } }],
        }),
        call('calculate', { op: 'add', left: '43000', right: '26000' }),
      ]
    default:
      return []
  }
}

function cashTools(index: number, refs: Refs, anchored: boolean, sectionId: string | null) {
  const ref = (name: string) => index ? refs[name]! : '$' + name
  const entry = (account: string, amount: string, category = 'other', day = localDate()) => ({
    op: 'createRecord', collectionId: ref('ledger'),
    values: {
      [ref('wallet')]: ref(account), [ref('category')]: ref(category), [ref('day')]: day,
      [ref('amount')]: { amount, currency: account === 'usd' ? 'USD' : 'RUB' },
    },
  })
  const report = {
    collectionId: refs.ledger, aggregates: [{ key: 'total', op: 'sum', field: { fieldId: refs.amount } }],
  }
  switch (index) {
    case 0:
      return [plan(
        ...accountSetup(sectionId!),
        { op: 'addField', collectionId: '$ledger', name: 'Дата', type: 'date', ref: 'day' },
        { op: 'createRecord', collectionId: '$wallets', ref: 'credit', values: { $walletName: 'Кредитная' } },
        entry('card', '80000', 'start'), entry('usd', '300', 'start'), entry('credit', '-40000', 'start'),
      )]
    case 1: return [plan(entry('card', '-1200'))]
    case 2: return [plan(entry('card', '-9000', 'transfer'), entry('usd', '100', 'transfer'))]
    case 3: return [plan(entry('credit', '-3500'))]
    case 4: return [plan(entry('card', '-10000', 'transfer'), entry('credit', '10000', 'transfer'))]
    case 5: return [plan(entry('card', '-700', 'other', localDate(-new Date(localDate()).getUTCDate())))]
    case 6: return [call('runQuery', {
      ...report, groupBy: [{ key: 'account', field: { fieldId: refs.wallet } }],
      sinceLast: anchored ? {
        dateFieldId: refs.day, partitionFieldId: refs.wallet, markerFieldId: refs.category, markerValue: refs.start,
      } : undefined,
    })]
    default: return [call('runQuery', {
      ...report, filters: [
        { field: { fieldId: refs.category }, op: 'eq', value: refs.other },
        { field: { fieldId: refs.day }, op: 'inDateRange', value: { kind: 'thisMonth' } },
      ],
    })]
  }
}

async function replay(
  scenario: DialogueScenario,
  tools: (index: number, refs: Refs, sectionId: string | null) => ToolCall[],
  fromSection = false,
) {
  const seen: SeenTurn[] = []
  const provider = providerFor(scenario.phrases, tools, seen)
  const [result] = await runEvaluation({ provider, scenarios: [scenario] })
  expect(result).toBeDefined()
  expect(seen.map(({ history }) => history.at(-1)?.content)).toEqual(scenario.phrases)
  expect(seen[0]?.history).toHaveLength(1)
  if (!fromSection) expect(seen[0]?.sectionId).toBeNull()
  const sectionStart = fromSection ? 0 : 1
  const section = seen[sectionStart]?.sectionId
  expect(section).toEqual(expect.any(String))
  for (const [index, { history, sectionId }] of seen.entries()) {
    if (index < sectionStart) continue
    expect(sectionId).toBe(section)
    expect(history.filter(message => message.role === 'user').map(message => message.content))
      .toEqual(scenario.phrases.slice(sectionStart, index + 1))
  }
  return result!
}

describe('новые диалоги eval', () => {
  it.each([true, false])('сравнивает запрошенный остаток с фактами и проверяет журнал каждого ответа, срез %s', async (anchored) => {
    const result = await replay(cashScenario, (index, refs, sectionId) => cashTools(index, refs, anchored, sectionId), true)
    expect(result.steps).toEqual(Array.from({ length: 8 }, (_, i) => !anchored && i === 6 ? 'failed' : 'passed'))
    const entries = result.transcript!.turns
    expect(entries[1]?.modelSteps).toBe(2)
    expect(entries.slice(0, 6).every(entry => entry.checks.some(line => line.includes('Итог saved.')))).toBe(true)
    expect(entries[6]?.checks).toContain('Итог answer. В журнале этого сообщения нет изменений.')
    if (!anchored) expect(entries[6]?.checks).toContain('Нарушение. Основная. В запросах нет правильного остатка')
  })

  it('проверяет все восемь фраз о тренировках по датам, типам, графику, журналу и сумме', async () => {
    expect(fitness.phrases).toEqual(fitnessPhrases)
    const result = await replay(fitness, (index, refs) => fitnessTools(index, refs))
    expect(result.transcript?.turns.map(turn => turn.checks)).toEqual(expect.arrayContaining([
      expect.arrayContaining(['График line, точек 3.']),
      expect.arrayContaining(['Журнал подтвердил отмену исправления.']),
      expect.arrayContaining(['Сумма повторов в БД 75.']),
    ]))
    expect(result.steps).toEqual(Array(8).fill('passed'))
  })

  it.each([
    { title: 'Отжимания', passed: true },
    { title: 'Приседания', passed: false },
  ])('проверяет исходное упражнение в справочнике. Название «$title», пройден $passed', async ({ title, passed }) => {
    const scenario = { ...fitness, phrases: fitness.phrases.slice(0, 1) }
    const provider = providerFor(scenario.phrases, () => [plan(
      { op: 'createSection', name: 'Тренировки', ref: 'section' },
      { op: 'createCollection', sectionId: '$section', name: 'Упражнения', ref: 'exercises' },
      { op: 'addField', collectionId: '$exercises', name: 'Название', type: 'text', ref: 'name' },
      { op: 'setTitleField', collectionId: '$exercises', fieldId: '$name' },
      { op: 'createCollection', sectionId: '$section', name: 'Дневник', ref: 'log' },
      { op: 'addField', collectionId: '$log', name: 'Дата', type: 'date' },
      { op: 'addField', collectionId: '$log', name: 'Упражнение', type: 'link', targetCollectionId: '$exercises' },
      { op: 'addField', collectionId: '$log', name: 'Нагрузка', type: 'integer', unit: 'раз' },
      { op: 'createRecord', collectionId: '$exercises', values: { $name: title } },
    )], [])
    const [result] = await runEvaluation({ provider, scenarios: [scenario] })

    expect(result).toMatchObject({ passed, steps: [passed ? 'passed' : 'failed'] })
    const checks = result?.transcript?.turns[0]?.checks
    expect(checks).toContain('Итог saved. В журнале этого сообщения есть изменения.')
    if (!passed) expect(checks).toContain('Нарушение. Начальная запись может содержать только название отжиманий')
  })

  it.each(['раз', 'циклы'])('выбирает повторы по данным среди двух счётчиков с единицей «%s»', async (unit) => {
    const result = await replay(fitness, (index, refs) => fitnessTools(index, refs, false, true, unit))
    expect(result.steps).toEqual(Array(8).fill('passed'))
    expect(result.transcript?.turns[3]?.checks).toEqual(expect.arrayContaining([
      expect.stringContaining(`integer (${unit}) [3, 3, 3]`),
      expect.stringContaining('decimal (кг) [70, 70, 70]'),
      'Вес сегодня 10 кг.',
    ]))
  })

  it('проверяет семь фраз о тратах по FK, отрицательным операциям, calculate и отчёту', async () => {
    expect(finance.phrases).toEqual(financePhrases)
    const result = await replay(finance, (index, refs) => financeTools(index, refs))
    expect(result.transcript?.turns.map(turn => turn.checks)).toEqual(expect.arrayContaining([
      expect.arrayContaining(['Сверка подтверждена calculate.']),
      expect.arrayContaining([expect.stringContaining('Расходы по карте -69000 RUB')]),
    ]))
    expect(result.steps).toEqual(Array(7).fill('passed'))
  })

  it('не исправляет знак операции по категории и продолжает финансовый диалог', async () => {
    const result = await replay(finance, (index, refs) => financeTools(index, refs, true))
    expect(result.steps[1]).toBe('failed')
    expect(result.transcript?.turns[1]?.checks).toEqual(expect.arrayContaining([
      'Снимок карты. Подписанные операции +6000 RUB, +120000 RUB.',
      expect.stringContaining('Баланс карты 126000 RUB, ожидается 114000 RUB'),
      'Нарушение. Подписанный баланс карты не совпал',
    ]))
    expect(result.steps).not.toContain('not-run')
  })

  it('отклоняет текст с числом даже при правильных числовых полях и проигрывает остаток', async () => {
    const result = await replay(fitness, (index, refs) => fitnessTools(index, refs, true))
    expect(result.steps.slice(0, 4)).toEqual(['passed', 'passed', 'passed', 'failed'])
    expect(result.steps).not.toContain('not-run')
    expect(result.transcript?.turns[3]?.checks).toContain(
      'Нарушение. В текстовых полях есть цифры. Числовые значения должны храниться отдельно',
    )
  })

  it('формирует протокол с названием шага, временем и проверками без UUID и токена', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'noteai-eval-test-'))
    try {
      const name = await saveTranscript(directory, 'low', {
        dialogue: 'fitness',
        turns: [{
          name: 'График по дням', user: 'покажи динамику за месяц',
          reply: 'График 84a30b9b-61ed-4652-8956-d5e21fb22d06. sk-fixture-token',
          status: 'passed', timeMs: 1250, checks: ['График line, точек 3.'],
        }],
      })
      expect(name).toBe('low-fitness.txt')
      expect(await readFile(join(directory, name), 'utf8')).toBe(
        'Шаг 1/1. График по дням — пройден, 1.3 с\nПользователь: покажи динамику за месяц\n'
        + 'Ассистент: График [идентификатор скрыт]. [токен скрыт]\nПроверка: График line, точек 3.\n',
      )
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('сохраняет ответ сбойного хода и статусы только известных инструментов', async () => {
    const scenario: DialogueScenario = {
      ...fitness,
      phrases: ['покажи динамику'],
      stepNames: ['Запрос динамики'],
      readOnly: [],
    }
    const provider: ModelProvider = {
      start: () => ({
        async step({ results }) {
          if (results.length) throw new ModelError('Не удалось закончить ответ.')
          return {
            text: '',
            calls: [call('runQuery', {}), call('unknown-tool', {}), call('describeCatalog', {})],
          }
        },
      }),
    }
    const [result] = await runEvaluation({ provider, scenarios: [scenario] })
    expect(result?.transcript?.turns[0]).toMatchObject({
      status: 'failed',
      code: 'TURN_FAILED',
      reply: expect.stringContaining('Не удалось закончить ответ.'),
      checks: ['Инструменты runQuery=error, describeCatalog=ok.'],
    })
  })
})
