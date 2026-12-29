import { describe, expect, it, vi } from 'vitest'
import type { ModelProvider } from '../server/assistant/provider'
import { availableScenarios, evalSelection } from '../scripts/eval/cases'
import { totalPrice } from '../scripts/eval/usage'
import { evaluationScenarios } from '../scripts/eval/scenarios'
import type { EvaluationScenario } from '../scripts/eval/scenarios'
import { conversationalPhrases } from '../scripts/eval/phrases'

const createBooks = evaluationScenarios.find(scenario => scenario.name === 'Создание коллекции и первой записи')!

function bookCommands(sectionId: string) {
  return [
    { op: 'createCollection', sectionId, name: 'Прочитанное', ref: 'read' },
    { op: 'addField', collectionId: '$read', name: 'Название', type: 'text', ref: 'title' },
    { op: 'addField', collectionId: '$read', name: 'Страницы', type: 'integer', ref: 'pages' },
    { op: 'createRecord', collectionId: '$read', values: { $title: 'Лесной атлас', $pages: 128 } },
  ]
}

async function executeCli(args: string[]) {
  const argv = process.argv
  try {
    process.argv = [...argv.slice(0, 2), ...args]
    await import('../scripts/eval/index')
  } finally {
    process.argv = argv
  }
}

const confirmed = ['--confirm-paid', '--scenarios', 'create']

describe('eval помощника', () => {
  it('выбирает только явно названные сценарии, не подставляет полный набор', async () => {
    const { runEvaluation } = await import('../scripts/eval/runner')
    const provider: ModelProvider = { start: vi.fn() }
    await expect(runEvaluation({ provider, scenarios: [] })).rejects.toThrow('явный список')
    expect(evalSelection(['--scenarios', 'widget-expense,scope-retry', '--confirm-paid']))
      .toEqual({ scenarios: [availableScenarios.get('widget-expense'), availableScenarios.get('scope-retry')], paid: true })
    expect(evalSelection(confirmed)).toEqual({ scenarios: [createBooks], paid: true })
    expect(evalSelection(['--scenarios', 'create'])).toEqual({ scenarios: [createBooks], paid: false })
    expect(provider.start).not.toHaveBeenCalled()
  })

  it('отказывает до чтения ключа при пропущенных, повторных или неверных параметрах', async () => {
    const log = vi.spyOn(console, 'info').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const config = vi.fn(() => { throw new Error('Вызовов быть не должно') })
    const loadProvider = vi.fn(() => { throw new Error('Провайдер не нужен') })
    vi.doMock('dotenv', () => ({ config }))
    vi.doMock('../server/assistant/openai', loadProvider)
    vi.doMock('../scripts/eval/codex', loadProvider)
    const originalExitCode = process.exitCode
    try {
      for (const args of [
        [], ['--confirm-paid'], ['--chats-only'], ['--scenarios', ''], ['--confirm-paid', '--scenarios', '*'],
        ['--scenarios', 'create,create'], ['--scenarios', 'create,unknown'], ['--scenarios', '*'],
        [...confirmed, '--confirm-paid'], [...confirmed, '--scenarios', 'create'], [...confirmed, '--all'],
        ['--confirm-paid=false', '--scenarios', 'create'], ['--confirm-paid', '--scenarios', 'create,create'],
        ['--confirm-paid', '--scenarios', 'create,'], ['--confirm-paid', '--scenarios', 'create,unknown'],
      ]) {
        vi.resetModules()
        process.exitCode = 0
        await executeCli(args)
        expect(process.exitCode, args.join(' ')).toBe(1)
        expect(error).toHaveBeenLastCalledWith(expect.stringContaining('Eval не запущен'))
        expect(log).toHaveBeenLastCalledWith('Итого за eval — $0.00000000.')
      }
      expect(config).not.toHaveBeenCalled()
      expect(loadProvider).not.toHaveBeenCalled()
    } finally {
      process.exitCode = originalExitCode
      vi.doUnmock('dotenv')
      vi.doUnmock('../server/assistant/openai')
      vi.doUnmock('../scripts/eval/codex')
      log.mockRestore()
      error.mockRestore()
    }
  })

  it.each([true, false])('без --confirm-paid использует только подписку, включая отказ Codex (успех %s)', async (success) => {
    vi.resetModules()
    const config = vi.fn(() => ({ parsed: { OPENAI_API_KEY: 'test-only' } }))
    const loadPaid = vi.fn(() => { throw new Error('Вызовов быть не должно') })
    const provider = { start: vi.fn() }
    const runEvaluation = vi.fn().mockResolvedValue([{ passed: true, steps: ['passed'] }])
    const withCodexEval = vi.fn(async (_controller, run, report) => {
      if (!success) throw new Error('Текст отказа CLI с приватными данными')
      report({ input: 24, output: 9, durationMs: 508 })
      return run(provider)
    })
    vi.doMock('dotenv', () => ({ config }))
    vi.doMock('../server/assistant/openai', loadPaid)
    vi.doMock('../scripts/eval/codex', () => ({ withCodexEval, codexModel: 'test' }))
    vi.doMock('../scripts/eval/runner', () => ({ runEvaluation }))
    const log = vi.spyOn(console, 'info').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const originalExitCode = process.exitCode
    try {
      process.exitCode = 0
      await executeCli(['--scenarios', 'chat-expense'])
      expect(process.exitCode).toBe(success ? 0 : 1)
      expect(config).not.toHaveBeenCalled()
      expect(loadPaid).not.toHaveBeenCalled()
      expect(withCodexEval).toHaveBeenCalledTimes(1)
      expect(runEvaluation).toHaveBeenCalledTimes(Number(success))
      if (success) {
        expect(runEvaluation).toHaveBeenCalledWith(expect.objectContaining({
          provider, scenarios: [expect.objectContaining({ phrases: ['обед 450'] })],
        }))
        expect(log).toHaveBeenLastCalledWith(expect.stringContaining('input=24, output=9'))
      }
      expect(error.mock.calls.flat().join(' ')).not.toContain('приватными данными')
    } finally {
      process.exitCode = originalExitCode
      vi.doUnmock('dotenv')
      vi.doUnmock('../server/assistant/openai')
      vi.doUnmock('../scripts/eval/codex')
      vi.doUnmock('../scripts/eval/runner')
      log.mockRestore()
      error.mockRestore()
    }
  })

  it('суммирует цену без округления и явно отмечает обращения без статистики', () => {
    const known = [{ cost: '0.00000005' }, { cost: '0.03000000' }]
    expect(totalPrice(known)).toBe('$0.03000005')
    expect(totalPrice([...known, { cost: null }], 4)).toBe('известно $0.03000005, запросов без цены 2')
    expect(totalPrice([], 1)).toBe('цена неизвестна, запросов без цены 1')
  })

  it('проверяет изменения в отдельных базах и не зависит от текста ответа', async () => {
    const { runEvaluation } = await import('../scripts/eval/runner')
    const calls: string[] = []
    const provider: ModelProvider = {
      start({ data, history, beginRequest }) {
        const { sectionId } = JSON.parse(data)
        return {
          async step({ results }) {
            const finish = await beginRequest!({ model: 'gpt-6.1-terra', startedAt: new Date(results.length) })
            await finish({
              outcome: 'success', durationMs: 42,
              usage: { input: 100, cached: 20, written: 10, written30m: 8, written12h: 2, output: 7, reasoning: 2 },
            })
            if (results.length) return { reply: { kind: 'saved', text: 'Текст намеренно не объясняет результат.' }, calls: [] }
            calls.push(history.at(-1)?.content ?? '')
            return { calls: [{ id: 'apply', name: 'applyPlan', arguments: JSON.stringify({ commands: bookCommands(sectionId) }) }] }
          },
        }
      },
    }

    const other = { ...createBooks, name: 'Та же операция в другой временной базе' }
    const results = await runEvaluation({ provider, scenarios: [createBooks, other] })
    const request = {
      outcome: 'success', durationMs: 42, cost: '0.00012100',
      input: 100, cached: 20, written: 10, written30m: 8, written12h: 2, output: 7, reasoning: 2,
    }
    expect(results).toEqual([
      { name: createBooks.name, passed: true, steps: ['passed'], usage: [[request, request]] },
      { name: other.name, passed: true, steps: ['passed'], usage: [[request, request]] },
    ])
    expect(calls).toEqual([conversationalPhrases.create, conversationalPhrases.create])
  })

  it('помечает сценарий ошибочным, когда модель сообщила об успехе без изменений', async () => {
    const { runEvaluation } = await import('../scripts/eval/runner')
    const provider: ModelProvider = {
      start: () => ({ step: async () => ({ reply: { kind: 'saved', text: 'Готово, книга записана.' }, calls: [] }) }),
    }
    expect(await runEvaluation({ provider, scenarios: [createBooks] })).toEqual([
      { name: createBooks.name, passed: false, code: 'TURN_FAILED', reason: 'Ход 1 не завершён успешно', steps: ['failed'] },
    ])
  })

  it('передаёт отмену подставной модели и завершает сценарий', async () => {
    const { runEvaluation } = await import('../scripts/eval/runner')
    const controller = new AbortController()
    let cancelled = false
    const provider: ModelProvider = {
      start: () => ({
        step: ({ signal }) => new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            cancelled = true
            reject(signal.reason)
          }, { once: true })
          controller.abort()
        }),
      }),
    }
    const results = await runEvaluation({ provider, scenarios: [createBooks], signal: controller.signal })
    expect(cancelled).toBe(true)
    expect(results).toEqual([{
      name: createBooks.name, passed: false, code: 'ABORTED', reason: 'Запуск прерван', steps: ['failed'],
    }])
  })

  it('сохраняет оценки первых шагов после провала последующего шага', async () => {
    const { runEvaluation } = await import('../scripts/eval/runner')
    const provider: ModelProvider = {
      start: () => ({ step: async () => ({ reply: { kind: 'answer', text: 'Тест.' }, calls: [] }) }),
    }
    const scenario: EvaluationScenario = {
      name: 'Порядок шагов',
      phraseCount: 6,
      async run(_pool, ask, pass) {
        for (let turn = 1; turn <= 4; turn++) {
          await ask(`Тестовый шаг ${turn}`)
          pass?.()
        }
        await ask('Тестовый шаг 5')
        throw new Error('Вариант результата не совпал')
      },
    }
    const [result] = await runEvaluation({ provider, scenarios: [scenario] })
    expect(result).toMatchObject({
      passed: false, steps: ['passed', 'passed', 'passed', 'passed', 'failed', 'not-run'],
    })
  })

  it('отклоняет аналитический шаг после успешной записи в БД', async () => {
    const { runEvaluation } = await import('../scripts/eval/runner')
    const provider: ModelProvider = {
      start: () => ({
        async step({ results }) {
          if (results.length) return { reply: { kind: 'saved', text: 'Книга записана.' }, calls: [] }
          return { calls: [{ id: 'apply', name: 'applyPlan', arguments: JSON.stringify({
            commands: [{ op: 'createSection', name: 'Книги' }],
          }) }] }
        },
      }),
    }
    const readOnly: EvaluationScenario = {
      name: 'Аналитический вопрос',
      phraseCount: 1,
      async run(_pool, ask, pass) {
        await ask('Сколько книг?', { readOnly: true })
        pass?.()
      },
    }
    expect(await runEvaluation({ provider, scenarios: [readOnly] })).toEqual([
      {
        name: readOnly.name,
        passed: false,
        code: 'READ_ONLY_WRITE',
        steps: ['failed'],
        reason: 'Аналитический ход 1 записал изменения в БД',
      },
    ])
  })

  it('пропускает CLI без ключа в проектном .env и не загружает провайдер и раннер', async () => {
    vi.resetModules()
    const log = vi.spyOn(console, 'info').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const loadProvider = vi.fn(() => { throw new Error('Загружен адаптер модели') })
    const loadRunner = vi.fn(() => { throw new Error('Загружен раннер с подключением к базе') })
    vi.doMock('dotenv', () => ({ config: () => ({ parsed: {} }) }))
    vi.doMock('../server/assistant/openai', loadProvider)
    vi.doMock('../scripts/eval/runner', loadRunner)
    const originalExitCode = process.exitCode
    try {
      await executeCli(confirmed)
      expect(log).toHaveBeenCalledWith('Eval пропущен. В проектном .env отсутствует OPENAI_API_KEY.')
      expect(log).toHaveBeenLastCalledWith('Итого за eval — $0.00000000.')
      expect(error).not.toHaveBeenCalled()
      expect(loadProvider).not.toHaveBeenCalled()
      expect(loadRunner).not.toHaveBeenCalled()
      expect(process.exitCode).toBe(originalExitCode)
    } finally {
      process.exitCode = originalExitCode
      vi.doUnmock('dotenv')
      vi.doUnmock('../server/assistant/openai')
      vi.doUnmock('../scripts/eval/runner')
      log.mockRestore()
      error.mockRestore()
    }
  })

  it.each([
    ['gpt-6-luna', 'gpt-6-luna', 'none', 'low', 'none'],
    ['gpt-6.1-terra', 'gpt-6.1-terra', undefined, 'none', 'none'],
    ['gpt-6.2-sol', 'gpt-6.2-sol', 'low', 'none', 'low'],
    ['gpt-6.3-astra', 'gpt-6.3-astra', undefined, undefined, 'low'],
    [undefined, 'gpt-5.4-mini', undefined, undefined, 'low'],
  ])('публикует метрики для модели из процесса %s или проектного .env', async (override, model, effortOverride, fileEffort, effort) => {
    vi.resetModules()
    vi.stubEnv('OPENAI_MODEL', override)
    vi.stubEnv('OPENAI_REASONING_EFFORT', effortOverride)
    const log = vi.spyOn(console, 'info').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const apiKey = 'fixture-key'
    const proxyUrl = 'http://fixture-proxy:fixture-password@example.test:1234'
    const adapter = vi.fn((_options: {
      onRequest: () => void
      onUsage: (usage: { input: number, cached: number, written: number, output: number, reasoning: number }) => void
      onHttpError: (status: number) => void
    }) => ({}))
    vi.doMock('dotenv', () => ({ config: () => ({ parsed: {
      OPENAI_API_KEY: apiKey, OPENAI_MODEL: 'gpt-5.4-mini', OPENAI_REASONING_EFFORT: fileEffort, AI_PROXY_URL: proxyUrl,
    } }) }))
    vi.doMock('../server/assistant/openai', () => ({ openAIProvider: adapter }))
    vi.doMock('../scripts/eval/runner', () => ({
      async runEvaluation({ signal }: { signal: AbortSignal }) {
        const [options] = adapter.mock.calls[0]!
        options.onRequest()
        options.onUsage({ input: 100, cached: 20, written: 4, output: 10, reasoning: 3 })
        options.onRequest()
        options.onHttpError(503)
        expect(signal.aborted).toBe(false)
        options.onRequest()
        options.onUsage({ input: 50, cached: 0, written: 6, output: 7, reasoning: 2 })
        options.onRequest()
        options.onHttpError(429)
        expect(signal.aborted).toBe(true)
        return [
          {
            passed: false, code: 'TURN_FAILED', steps: ['passed', 'failed', 'not-run'],
            reason: 'Эту причину не следует выводить',
          },
        ]
      },
    }))
    const originalExitCode = process.exitCode
    try {
      await executeCli(confirmed)
      expect(adapter).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        model, apiKey, proxyUrl, effort,
      }))
      expect(log.mock.calls.map(([line]) => line)).toEqual([
        `Модель ${model}`,
        'Шаг 1/3 — пройден',
        'Шаг 2/3 — ошибка [TURN_FAILED]',
        'Шаг 3/3 — не выполнен',
        'Пройдено фраз 1/3, начато 2/3',
        expect.stringMatching(/^Время \d+\.\d с\. HTTP-запросов 4, ответов с usage 2\.$/),
        'Токены input=150, cached=20, written=10, output=17, reasoning=5',
        'Ошибки HTTP 429=1, 503=1',
        'Итого за eval — цена неизвестна, запросов без цены 4.',
      ])
      expect(error).not.toHaveBeenCalled()
      expect(process.exitCode).toBe(1)
    } finally {
      process.exitCode = originalExitCode
      vi.unstubAllEnvs()
      vi.doUnmock('dotenv')
      vi.doUnmock('../server/assistant/openai')
      vi.doUnmock('../scripts/eval/runner')
      log.mockRestore()
      error.mockRestore()
    }
  })

  it('не выводит значение OPENAI_MODEL, если оно не является идентификатором модели', async () => {
    vi.resetModules()
    vi.stubEnv('OPENAI_MODEL', 'https://fixture-data.example.test/')
    const log = vi.spyOn(console, 'info').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const loadProvider = vi.fn(() => { throw new Error('Загружен адаптер модели') })
    vi.doMock('dotenv', () => ({ config: () => ({ parsed: { OPENAI_API_KEY: 'fixture-key' } }) }))
    vi.doMock('../server/assistant/openai', loadProvider)
    const originalExitCode = process.exitCode
    try {
      await executeCli(confirmed)
      expect(log).toHaveBeenCalledExactlyOnceWith('Итого за eval — $0.00000000.')
      expect(error).toHaveBeenCalledExactlyOnceWith(
        'Eval не запущен. OPENAI_MODEL должен содержать идентификатор модели OpenAI.',
      )
      expect(loadProvider).not.toHaveBeenCalled()
      expect(process.exitCode).toBe(1)
    } finally {
      process.exitCode = originalExitCode
      vi.unstubAllEnvs()
      vi.doUnmock('dotenv')
      vi.doUnmock('../server/assistant/openai')
      log.mockRestore()
      error.mockRestore()
    }
  })
})
