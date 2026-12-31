import { fileURLToPath } from 'node:url'
import { config } from 'dotenv'
import { ModelError, type ModelProvider } from '../../server/assistant/provider'
import { availableScenarios, evalSelection } from './cases'
import { formatRequest, summarizeRequests, totalPrice, type RequestUsage } from './usage'

const terminalStatuses = new Set([400, 401, 403, 404, 429])
const modelIdFormat = /^(?:gpt-\d[a-z0-9]*|o\d[a-z0-9]*|chatgpt-4o)(?:[.-][a-z0-9]+)*$/
const stepLabel = { passed: 'пройден', failed: 'ошибка', 'not-run': 'не выполнен' }

let requests = 0
let allUsage: RequestUsage[] = []

let usageResponses = 0
const tokens = { input: 0, cached: 0, written: 0, output: 0, reasoning: 0 }
const errors = new Map<number, number>()
let subscription = false

async function paidProvider(controller: AbortController) {
  const { parsed, error } = config({ path: fileURLToPath(new URL('../../.env', import.meta.url)), quiet: true })
  if (error && (!('code' in error) || error.code !== 'ENOENT')) {
    throw new Error('Не удалось загрузить конфигурацию проекта')
  }
  const apiKey = parsed?.OPENAI_API_KEY?.trim()
  if (!apiKey) {
    console.info('Eval пропущен. В проектном .env отсутствует OPENAI_API_KEY.')
    return
  }

  const model = process.env.OPENAI_MODEL?.trim() || parsed?.OPENAI_MODEL?.trim() || 'gpt-6.1-terra'
  if (model.length > 100 || !modelIdFormat.test(model)) {
    console.error('Eval не запущен. OPENAI_MODEL должен содержать идентификатор модели OpenAI.')
    process.exitCode = 1
    return
  }
  const effort = process.env.OPENAI_REASONING_EFFORT?.trim() || parsed?.OPENAI_REASONING_EFFORT?.trim() || 'low'
  if (effort !== 'none' && effort !== 'low') {
    console.error('Eval не запущен. OPENAI_REASONING_EFFORT должен быть none или low.')
    process.exitCode = 1
    return
  }

  const { openAIProvider } = await import('../../server/assistant/openai')
  const provider = openAIProvider({
    apiKey,
    model,
    effort,
    proxyUrl: parsed?.AI_PROXY_URL,
    onRequest() {
      requests++
    },
    onUsage(usage) {
      usageResponses++
      tokens.input += usage.input
      tokens.cached += usage.cached
      tokens.written += usage.written
      tokens.output += usage.output
      tokens.reasoning += usage.reasoning
    },
    onHttpError(status) {
      if (!Number.isInteger(status) || status < 100 || status > 599) return
      errors.set(status, (errors.get(status) ?? 0) + 1)
      if (terminalStatuses.has(status)) controller.abort()
    },
  })
  console.info(`Модель ${model}`)
  return { provider, effort } as const
}

async function main() {
  const args = process.argv.slice(2)
  if (args.length === 1 && args[0] === '--list') {
    for (const [id, scenario] of availableScenarios) {
      const count = 'dialogue' in scenario ? scenario.phrases.length : scenario.phraseCount
      console.info(`${id} — ${scenario.name}. Фраз ${count}.`)
    }
    return
  }
  if (args.length === 1 && args[0] === '--prompt-size') {
    const { instructions } = await import('../../server/assistant/prompt')
    const { areaSpecs } = await import('../../server/assistant/tools')
    for (const area of ['home', 'section', 'planner', 'notes', 'boards'] as const) {
      const size = Buffer.byteLength(instructions[area]) + Buffer.byteLength(JSON.stringify(areaSpecs[area]))
      console.info(`${area}: инструкции и схемы инструментов занимают ${size} байт UTF-8.`)
    }
    return
  }

  const selection = evalSelection(args)
  if (!selection) {
    console.error('Eval не запущен. Нужен --scenarios со списком существующих сценариев через запятую без повторов. Список доступен через --list.')
    process.exitCode = 1
    return
  }
  subscription = !selection.paid
  const controller = new AbortController()
  const cancel = () => controller.abort()
  process.once('SIGINT', cancel)
  process.once('SIGTERM', cancel)
  try {
    const paid = selection.paid ? await paidProvider(controller) : undefined
    if (selection.paid && !paid) return
    const { runEvaluation } = await import('./runner')
    const run = (provider: ModelProvider) => runEvaluation({
      provider, signal: controller.signal, scenarios: selection.scenarios,
      // Шаг подписки вмещает две попытки CLI с лимитом 400 секунд каждая.
      ...(subscription && { requestTimeoutMs: 810_000, turnTimeoutMs: 1_200_000, timeoutMs: 3_600_000 }),
    })
    const started = performance.now()
    const results = paid ? await run(paid.provider) : await runSubscription()
    async function runSubscription() {
      const { codexModel, withCodexEval } = await import('./codex')
      console.info(`Codex по подписке, ${codexModel}, low`)
      return withCodexEval(controller, run, ({ input, output, durationMs }) => {
        usageResponses++
        tokens.input += input
        tokens.output += output
        console.info(`Codex ${usageResponses}. ${durationMs} мс, input=${input}, output=${output}`)
      })
    }
    allUsage = results.flatMap(result => result.usage?.flat() ?? [])
    const duration = ((performance.now() - started) / 1000).toFixed(1)
    const steps = results.flatMap((result) => {
      const missed = result.steps.findIndex(status => status !== 'passed')
      const diagnostic = missed >= 0 ? missed : result.steps.length - 1
      return result.steps.map((status, index) => ({
        name: result.transcript?.turns[index]?.name ?? result.name,
        turn: result.transcript?.turns[index],
        status, code: result.transcript?.turns[index]?.code
          ?? (!result.passed && index === diagnostic ? result.code : undefined),
        suite: result.suite,
        usage: result.usage?.[index] ?? [],
      }))
    })
    for (const [index, { status, code, turn, name, usage }] of steps.entries()) {
      const stepName = name ? `. ${name}` : ''
      const suffix = code ? ` [${code}]` : ''
      const time = turn?.timeMs === undefined ? '' : `, ${(turn.timeMs / 1000).toFixed(1)} с`
      const calls = turn?.modelSteps === undefined ? '' : `, обращений к модели ${turn.modelSteps}`
      console.info(`Шаг ${index + 1}/${steps.length}${stepName} — ${stepLabel[status]}${suffix}${time}${calls}`)
      if (usage.length) {
        console.info(`  Usage шага из БД, ${summarizeRequests(usage)}`)
        for (const [requestIndex, request] of usage.entries()) {
          console.info(`  Запрос ${requestIndex + 1}. ${formatRequest(request)}`)
        }
      }
    }
    const passed = steps.filter(step => step.status === 'passed').length
    const attempted = steps.filter(step => step.status !== 'not-run').length
    const httpStatuses = [...errors].sort(([first], [second]) => first - second)
      .map(([status, count]) => `${status}=${count}`).join(', ')
    console.info(`Пройдено фраз ${passed}/${steps.length}, начато ${attempted}/${steps.length}`)
    if (subscription) {
      console.info(`Время ${duration} с. Временные файлы удалены. Новых сессий, истории и памяти от проверки нет.`)
    } else {
      console.info(`Время ${duration} с. HTTP-запросов ${requests}, ответов с usage ${usageResponses}.`)
      console.info(`Токены input=${tokens.input}, cached=${tokens.cached}, written=${tokens.written}, output=${tokens.output}, reasoning=${tokens.reasoning}`)
    }
    for (const [label, selected] of [
      ['Отдельные проверки', steps.filter(step => !step.suite)],
      ['Новые сценарии чатов', steps.filter(step => step.suite === 'chats')],
      ['Виджеты', steps.filter(step => step.suite === 'widgets')],
    ] as const) {
      const usage = selected.flatMap(step => step.usage)
      if (usage.length) {
        const passed = selected.filter(step => step.status === 'passed').length
        console.info(`${label}. Пройдено ${passed}/${selected.length} фраз, ${summarizeRequests(usage)}`)
      }
    }
    if (allUsage.length) console.info(`Общий usage из БД, ${summarizeRequests(allUsage)}`)
    if (!subscription) console.info(`Ошибки HTTP ${httpStatuses || '0'}`)
    const transcripts = results.flatMap(result => result.transcript ? [{ transcript: result.transcript, usage: result.usage }] : [])
    if (transcripts.length) {
      try {
        const { saveTranscript } = await import('./transcript')
        const relative = subscription ? '.data/eval/codex' : '.data/eval'
        const directory = fileURLToPath(new URL(`../../${relative}/`, import.meta.url))
        const files = await Promise.all(transcripts.map(({ transcript, usage }) => saveTranscript(directory, paid?.effort ?? 'low', transcript, usage)))
        for (const name of files) console.info(`Протокол ${relative}/${name}`)
      } catch {
        console.error('Не удалось сохранить протоколы eval.')
        process.exitCode = 1
      }
    }
    if (results.some(result => !result.passed) || controller.signal.aborted) process.exitCode = 1
  } finally {
    process.off('SIGINT', cancel)
    process.off('SIGTERM', cancel)
  }
}

try {
  await main()
} catch (error) {
  console.error(error instanceof ModelError ? error.message : 'Eval не запущен. Проверьте конфигурацию проекта.')
  process.exitCode = 1
} finally {
  if (subscription) {
    const usage = usageResponses
      ? `Ответов с usage ${usageResponses}, input=${tokens.input}, output=${tokens.output}`
      : 'Нет полученной статистики токенов'
    console.info(`Итого Codex по подписке. ${usage}. Платный API не использован.`)
  } else {
    console.info(`Итого за eval — ${totalPrice(allUsage, requests)}.`)
  }
}
