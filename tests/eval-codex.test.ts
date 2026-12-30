import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ModelInput, ModelStep } from '../server/assistant/provider'
import { withCodexEval } from '../scripts/eval/codex'
import { runEvaluation } from '../scripts/eval/runner'
import { chatExpenseScenario } from '../scripts/eval/widget-expense'

// В PATH только наша заглушка. Даже ошибка в флагах не должна запустить установленный CLI.
let home: string
const input: ModelInput = {
  instructions: 'Постоянные инструкции проверки',
  history: [{ role: 'user', content: 'Проверка' }],
  data: '{"catalog":{}}',
  tools: [{ name: 'applyPlan', description: 'План', parameters: { type: 'object' } }],
}

function request(): ModelStep {
  return { signal: new AbortController().signal, results: [], onText: vi.fn(), maxOutputTokens: 4096 }
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'noteai-cli-fixture-'))
  await mkdir(join(home, '.codex'))
  await mkdir(join(home, 'temp'))
  vi.stubEnv('HOME', home)
  vi.stubEnv('TMPDIR', join(home, 'temp'))
  vi.stubEnv('PATH', home)
  for (const key of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'AI_PROXY_URL', 'OPENAI_BASE_URL', 'CODEX_THREAD_ID']) {
    vi.stubEnv(key, 'excluded')
  }
})

afterEach(async () => {
  vi.unstubAllEnvs()
  const remnants = await readdir(join(home, 'temp'))
  await rm(home, { recursive: true, force: true })
  expect(remnants).toEqual([])
})

async function fakeCodex(mode = 'expense') {
  await writeFile(join(home, 'codex'), `#!${process.execPath}
const fs = require('node:fs')
const { join } = require('node:path')
const mode = ${JSON.stringify(mode)}
const args = process.argv.slice(2)
const option = key => args[args.indexOf(key) + 1]
const home = process.env.HOME
if (Object.values(process.env).includes('excluded')) process.exit(2)
if (args.join(' ') === 'login status') {
  console.error(mode === 'api' ? 'Logged in using an API key' : 'Logged in using ChatGPT')
  process.exit(0)
}
const message = JSON.parse(fs.readFileSync(0, 'utf8'))
const schema = JSON.parse(fs.readFileSync(option('--output-schema'), 'utf8'))
const prompt = JSON.parse(args.find(arg => arg.startsWith('model_instructions_file=')).split('=')[1])
const sqlite = JSON.parse(args.find(arg => arg.startsWith('sqlite_home=')).split('=')[1])
const snapshot = {
  cwd: process.cwd(), empty: !fs.readdirSync('.').length, args, message, sqlite,
  instructions: fs.readFileSync(prompt, 'utf8'), schema,
}
fs.appendFileSync(join(home, 'invocations'), JSON.stringify(snapshot) + '\\n')
const emit = event => fs.writeSync(1, JSON.stringify(event) + '\\n')
const attempts = fs.readFileSync(join(home, 'invocations'), 'utf8').trim().split('\\n').length
const disconnect = () => {
  emit({ type: 'turn.failed', error: { message: 'stream disconnected before completion: connection reset by peer' } })
  process.exit(1)
}
const id = require('node:crypto').randomUUID()
emit({ type: 'thread.started', thread_id: id })
if (mode === 'diagnostic' || args.includes('code_mode_host')) emit({ type: 'item.completed', item: { type: 'error' } })
emit({ type: 'turn.started' })
emit({ type: 'item.completed', item: { type: 'reasoning' } })
if (mode === 'reconnected') emit({ type: 'error', message: 'Reconnecting... 1/5 (stream disconnected before completion)' })
if (mode === 'quota' || mode === 'quota-network') {
  if (mode === 'quota-network') console.error('stream disconnected before completion')
  emit({ type: 'turn.failed', error: { message: 'Usage limit, do not log details.' } })
  process.exit(1)
}
if ((mode === 'stall-once' && attempts === 1) || mode === 'partial-stall') {
  if (mode === 'partial-stall') emit({ type: 'item.updated', item: { type: 'agent_message', text: 'Часть ответа' } })
  setInterval(() => {}, 500)
  return
}
if (mode === 'hanging') {
  emit({ type: 'error', message: 'stream disconnected before completion' })
  setInterval(() => {}, 500)
  return
}
if (mode === 'tool-once' && attempts === 2) {
  emit({ type: 'item.completed', item: { type: 'agent_message', text: 'Черновой текст' } })
  emit({ type: 'item.started', item: { type: 'command_execution' } })
}
if (mode === 'tool' || mode === 'tool-network') emit({ type: 'item.started', item: { type: 'command_execution' } })
if (mode === 'disconnect-always' || mode === 'tool-network' || mode === 'disconnect-once' && attempts === 2) disconnect()
if (mode === 'partial-disconnect') {
  emit({ type: 'item.updated', item: { type: 'agent_message', text: 'Часть ответа' } })
  disconnect()
}
if (mode === 'non-network') {
  fs.writeSync(2, 'stream disconnected before completion\\n')
  emit({ type: 'turn.failed', error: { message: 'Unexpected tool arguments.' } })
  process.exit(1)
}
if (mode === 'http-network') {
  emit({ type: 'turn.failed', error: { message: 'stream disconnected before completion: HTTP 403 Forbidden' } })
  process.exit(1)
}
if (mode === 'persist') fs.writeFileSync(join(home, '.codex/history.jsonl'), JSON.stringify({session_id: id}))
const reply = { kind: 'saved', text: 'Тест.', transitions: [], targets: [] }
let result = { calls: [], reply }
if (mode === 'invalid-args' && !message.steps.length) {
  result = { calls: [{ name: 'applyPlan', arguments: '{"commands":[' }], reply: null }
}
if (!message.steps.length && ['expense', 'both', 'toolstep', 'tool-once', 'disconnect-once', 'stall-once'].includes(mode)) {
  const commands = []
  if (mode === 'expense') {
    const {catalog, directories} = message.data
    const collectionId = catalog.collections.find(c => c.name === 'Операции').id
    const field = name => catalog.fields.find(f => f.collectionId === collectionId && f.name === name).id
    const ref = label => Object.values(directories).flat().find(row => row.label === label).id
    commands.push({ op: 'createRecord', collectionId, values: {
      [field('Счёт')]: ref('Основная карта'), [field('Категория')]: ref('Обед'),
      [field('Дата')]: new Intl.DateTimeFormat('sv-SE', { timeZone: message.data.timeZone }).format(new Date()),
      [field('Сумма')]: { amount: '-450', currency: 'RUB' },
    } })
  }
  result = { calls: [{ name: 'applyPlan', arguments: JSON.stringify({commands}) }], reply: mode === 'both' ? reply : null }
}
emit({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(result) } })
if (mode === 'completed-disconnect') disconnect()
emit({ type: 'turn.completed', usage: { input_tokens: 101, output_tokens: 16 } })
`, { mode: 0o700 })
}

async function invocations() {
  const file = await readFile(join(home, 'invocations'), 'utf8')
  return file.trim().split('\n').map(line => JSON.parse(line))
}

it('выполняет шаги в разных пустых каталогах, а запись и проверку журнала проводит обычный сервер', async () => {
  await fakeCodex()
  const report = vi.fn()
  const results = await withCodexEval(new AbortController(),
    provider => runEvaluation({ provider, scenarios: [chatExpenseScenario] }), report)
  expect(results[0]).toMatchObject({ passed: true, steps: ['passed'] })
  expect(results[0]?.usage).toBeUndefined()
  expect(report).toHaveBeenCalledTimes(2)
  expect(report).toHaveBeenCalledWith({ input: 101, output: 16, durationMs: expect.any(Number) })
  const [first, second] = await invocations()
  expect(first.cwd).not.toBe(second.cwd)
  expect(first.empty && second.empty).toBe(true)
  expect(first.args).toEqual(expect.arrayContaining([
    'exec', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check',
    'read-only', '--no-subagents', '--no-read-memories', '--output-schema', '--json', 'forced_login_method="chatgpt"',
  ]))
  expect(first.instructions).toContain('Ты личный помощник NoteAI')
  expect(first.instructions).toContain('"name":"applyPlan"')
  expect(first.instructions).not.toContain('обед 450')
  expect(first.schema.required).toEqual(['calls', 'reply'])
  expect(first.message.history.at(-1)).toEqual({ role: 'user', content: 'обед 450' })
  expect(first.message.steps).toEqual([])
  const [step] = second.message.steps
  expect(step.calls[0]).toMatchObject({ name: 'applyPlan', arguments: expect.any(String) })
  expect(step.results[0].id).toBe(step.calls[0].id)
  expect(step.results[0].output).not.toContain('"error"')
})

it('не исполняет оборванный JSON и передаёт ошибку парсера сервера модели', async () => {
  await fakeCodex('invalid-args')
  const result = await withCodexEval(new AbortController(),
    provider => runEvaluation({ provider, scenarios: [chatExpenseScenario] }), vi.fn())
  expect(result[0]?.passed).toBe(false)
  const [, next] = await invocations()
  expect(next.message.steps[0].results).toHaveLength(1)
  expect(JSON.parse(next.message.steps[0].results[0].output)).toMatchObject({ error: { code: 'VALIDATION' } })
})

it('передаёт отклонённую команду и замечание сервера при исправлении хода', async () => {
  await fakeCodex('toolstep')
  await withCodexEval(new AbortController(), async (provider) => {
    const session = provider.start(input)
    const { calls } = await session.step(request())
    const results = [{ id: calls[0]!.id, output: '{"error":"INVALID"}' }]
    await session.step({ ...request(), results, feedback: 'Исправь команду' })
    expect((await invocations())[1].message.steps).toEqual([{ calls, results, feedback: 'Исправь команду' }])
  }, vi.fn())
})

it('после обрыва до ответа один раз повторяет тот же шаг в новом пустом каталоге', async () => {
  await fakeCodex('disconnect-once')
  const report = vi.fn()
  const controller = new AbortController()
  await withCodexEval(controller, async (provider) => {
    const session = provider.start(input)
    const { calls } = await session.step(request())
    const results = [{ id: calls[0]!.id, output: '{"groupId":"сохранено"}' }]
    const step = { ...request(), results }
    await expect(session.step(step)).resolves.toMatchObject({ calls: [], reply: { kind: 'saved' } })
    expect(step.onText).toHaveBeenCalledOnce()
  }, report)
  expect(controller.signal.aborted).toBe(false)
  expect(report).toHaveBeenCalledTimes(2)
  const attempts = await invocations()
  expect(attempts).toHaveLength(3)
  expect(attempts[1].message).toEqual(attempts[2].message)
  expect(attempts[2].message.steps[0].results).toEqual([{ id: expect.any(String), output: '{"groupId":"сохранено"}' }])
  expect(new Set(attempts.map(({ cwd }) => cwd)).size).toBe(3)
  expect(new Set(attempts.map(({ sqlite }) => sqlite)).size).toBe(3)
  expect(attempts.every(({ empty }) => empty)).toBe(true)
})

it('отбрасывает шаг со встроенным инструментом и повторяет только его один раз в чистом каталоге', async () => {
  await fakeCodex('tool-once')
  const report = vi.fn()
  const controller = new AbortController()
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    await withCodexEval(controller, async (provider) => {
      const session = provider.start(input)
      const { calls } = await session.step(request())
      const step = { ...request(), results: [{ id: calls[0]!.id, output: '{"groupId":"сохранено"}' }] }
      await expect(session.step(step)).resolves.toMatchObject({ calls: [], reply: { kind: 'saved' } })
      expect(step.onText).toHaveBeenCalledOnce()
      expect(step.onText).toHaveBeenCalledWith('Тест.')
    }, report)
    expect(warning).toHaveBeenCalledOnce()
  }
  finally { warning.mockRestore() }
  expect(controller.signal.aborted).toBe(false)
  expect(report).toHaveBeenCalledTimes(3)
  const attempts = await invocations()
  expect(attempts).toHaveLength(3)
  expect(attempts[1].message).toEqual(attempts[2].message)
  expect(attempts[1].cwd).not.toEqual(attempts[2].cwd)
  expect(attempts[2].message.steps).toHaveLength(1)
})

it('останавливается после второго обрыва и не считает попытку ответом', async () => {
  await fakeCodex('disconnect-always')
  const report = vi.fn()
  await expect(withCodexEval(new AbortController(), provider => provider.start(input).step(request()), report))
    .rejects.toThrow('Проверка остановлена')
  expect(await invocations()).toHaveLength(2)
  expect(report).not.toHaveBeenCalled()
})

it('принимает ответ после восстановления связи самим CLI без внешнего повтора', async () => {
  await fakeCodex('reconnected')
  const report = vi.fn()
  await expect(withCodexEval(new AbortController(), provider => provider.start(input).step(request()), report))
    .resolves.toMatchObject({ calls: [], reply: { kind: 'saved' } })
  expect(await invocations()).toHaveLength(1)
  expect(report).toHaveBeenCalledOnce()
})

it.each([
  ['api', 'входом через ChatGPT'],
  ['quota', 'Достигнут лимит подписки'],
  ['quota-network', 'Достигнут лимит подписки'],
  ['tool', 'встроенный инструмент'],
  ['tool-network', 'встроенный инструмент'],
  ['completed-disconnect', 'Проверка остановлена'],
  ['partial-disconnect', 'Проверка остановлена'],
  ['non-network', 'Проверка остановлена'],
  ['http-network', 'Проверка остановлена'],
  ['diagnostic', 'служебной ошибке'],
  ['both', 'Недействительный ответ'],
  ['persist', 'сохранил данные Codex'],
])('отклоняет прогон %s и не раскрывает диагностику CLI', async (mode, expected) => {
  await fakeCodex(mode)
  const controller = new AbortController()
  await expect(withCodexEval(controller, async (provider) => {
    await provider.start(input).step(request())
  }, vi.fn())).rejects.toThrow(expected)
  if (mode === 'api') expect(await readdir(home)).not.toContain('invocations')
  else expect(await invocations()).toHaveLength(mode === 'tool' ? 2 : 1)
})

it('останавливает следующие сценарии после отказа подписки, даже если сервер обработал ошибку хода', async () => {
  await fakeCodex('quota')
  const controller = new AbortController()
  await expect(withCodexEval(controller, provider => runEvaluation({
    provider, scenarios: [chatExpenseScenario, chatExpenseScenario], signal: controller.signal,
  }), vi.fn())).rejects.toThrow('Достигнут лимит подписки')
  expect(await invocations()).toHaveLength(1)
})

it('повторяет тайм-аут после начала запроса без единого фрагмента ответа', async () => {
  await fakeCodex('stall-once')
  const report = vi.fn()
  await withCodexEval(new AbortController(), async (provider) => {
    const { calls } = await provider.start(input).step(request())
    expect(calls).toHaveLength(1)
  }, report, 800)
  const attempts = await invocations()
  expect(attempts).toHaveLength(2)
  expect(attempts[0].message).toEqual(attempts[1].message)
  expect(report).toHaveBeenCalledOnce()
})

it('не повторяет тайм-аут после получения части ответа', async () => {
  await fakeCodex('partial-stall')
  await expect(withCodexEval(new AbortController(), async (provider) => {
    await provider.start(input).step(request())
  }, vi.fn(), 800)).rejects.toThrow('Превышено время ожидания')
  expect(await invocations()).toHaveLength(1)
})

it('прерывает зависший процесс при отмене прогона и очищает временные файлы', async () => {
  await fakeCodex('hanging')
  const controller = new AbortController()
  await expect(withCodexEval(controller, async (provider) => {
    const pending = provider.start(input).step(request())
    await vi.waitFor(async () => expect(await invocations()).toHaveLength(1))
    controller.abort()
    return pending
  }, vi.fn())).rejects.toThrow('Проверка остановлена')
  expect(await invocations()).toHaveLength(1)
})
