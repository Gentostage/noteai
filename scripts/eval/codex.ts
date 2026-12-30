import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { cleanReplyTargets, ModelError, replySchema, type ModelInput, type ModelProvider, type ModelStep } from '../../server/assistant/provider'
import { startCodexAudit } from './codex-audit'

export const codexModel = 'gpt-6.1-terra'
type CodexUsage = { input: number, output: number, durationMs: number }
const disabled = [
  'apps', 'plugins', 'remote_plugin', 'hooks', 'memories', 'external_agent_memory_import',
  'multi_agent', 'multi_agent_v2', 'goals', 'shell_tool', 'shell_snapshot', 'unified_exec',
  'incremental_exec_tools', 'code_mode', 'image_generation', 'view_image',
  'browser_use', 'computer_use', 'in_app_browser', 'tool_suggest', 'sleep_tool',
  'skill_mcp_dependency_install', 'guardian_approval', 'model_catalog_lookup',
  'model_catalog_in_context', 'unbounded_connection_retries',
]
const bridge = `Выполни один шаг диалога NoteAI. Встроенные инструменты Codex запрещены.
В сообщении history содержит переписку и последнюю фразу пользователя, data — данные NoteAI, steps — твои прошлые шаги с результатами сервера и замечаниями feedback. Учитывай уже исполненные команды.
Верни только JSON. Чтобы вызвать инструменты NoteAI, заполни calls и передай reply=null. В каждом вызове arguments — строка JSON с объектом аргументов. Дождись результатов сервера перед подтверждением записи. Для ответа пользователю верни calls=[] и заполни reply, включая transitions и targets.
Инструменты NoteAI:`

function stepSchema(input: ModelInput) {
  return z.strictObject({
    calls: z.array(z.strictObject({ name: z.enum(input.tools.map(tool => tool.name)), arguments: z.string() })),
    reply: replySchema.required().nullable(),
  })
}

// CLI наследует сетевые настройки ОС. Ключей, AI_PROXY_URL и ID родительского чата в списке нет.
function invoke(args: string[], cwd: string, root: string, signal: AbortSignal, message = '', timeout = 90_000) {
  signal.throwIfAborted()
  return new Promise<{ ok: boolean, stopped: boolean, timedOut: boolean, stdout: string, stderr: string }>((resolve) => {
    const child = execFile('codex', args, {
      cwd, signal, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024, timeout, killSignal: 'SIGKILL',
      env: {
        PATH: process.env.PATH, HOME: homedir(), LANG: 'C.UTF-8', TMPDIR: root,
        CODEX_HOME: join(homedir(), '.codex'), CODEX_SQLITE_HOME: root,
        HTTPS_PROXY: process.env.HTTPS_PROXY, HTTP_PROXY: process.env.HTTP_PROXY, NO_PROXY: process.env.NO_PROXY,
      },
    }, (error, stdout, stderr) => resolve({
      ok: !error, stopped: Boolean(error && (error.killed || error.signal || typeof error.code === 'string')), stdout, stderr,
      // Собственный таймер execFile завершает процесс SIGKILL без кода выхода.
      timedOut: Boolean(!signal.aborted && error?.killed && error.signal === 'SIGKILL' && error.code == null),
    }))
    // При раннем отказе CLI может закрыть stdin до завершения записи.
    child.stdin?.on('error', () => {}).end(message)
  })
}

const invalid = 'Недействительный ответ codex exec. Проверка остановлена.'
const failed = 'Ошибка codex exec. Проверка остановлена без перехода на API.'
const exhausted = 'Достигнут лимит подписки ChatGPT. Проверка остановлена без перехода на API.'
const disconnected = /stream disconnected before completion|\bconnection (?:reset|closed|aborted|dropped|lost)\b|broken pipe|socket hang up|\bE(?:CONNRESET|CONNABORTED|PIPE)\b/iu
const reconnecting = /^reconnecting(?:\.{3}|…)\s+\d+\/\d+/iu
const httpFailure = /(?:http(?: status)?|status(?: code)?)[:=\s]+[45]\d{2}\b/iu

class CodexDisconnected extends ModelError {}
class CodexUsedTool extends ModelError {}

function readEvents(result: Awaited<ReturnType<typeof invoke>>, threads: string[], report: (input: number, output: number) => void) {
  let text: string | undefined
  let answerReceived = false
  let multipleAnswers = false
  let usage: { input: number, output: number } | undefined
  let started = false
  let error = !result.ok
  const diagnostics: string[] = []
  let tool = false
  let startupError = false
  for (const line of result.stdout.split('\n')) {
    if (!line.trim()) continue
    const event = JSON.parse(line)
    switch (event.type) {
      case 'thread.started':
        if (started || !z.uuid().safeParse(event.thread_id).success || threads.includes(event.thread_id)) throw new ModelError(invalid)
        started = true
        threads.push(event.thread_id)
        break
      case 'turn.started':
        break
      case 'item.started':
      case 'item.updated':
      case 'item.completed':
        if (event.item?.type === 'reasoning') break
        if (event.item?.type === 'error') {
          startupError = true
          break
        }
        if (event.item?.type !== 'agent_message') {
          tool = true
          break
        }
        if (typeof event.item.text === 'string' && event.item.text.length) answerReceived = true
        if (event.type === 'item.completed') {
          if (text !== undefined) multipleAnswers = true
          if (typeof event.item.text !== 'string') throw new ModelError(invalid)
          text = event.item.text
        }
        break
      case 'turn.completed': {
        if (usage) throw new ModelError(invalid)
        const tokens = z.object({ input_tokens: z.int().nonnegative(), output_tokens: z.int().nonnegative() }).parse(event.usage)
        usage = { input: tokens.input_tokens, output: tokens.output_tokens }
        report(usage.input, usage.output)
        break
      }
      case 'error':
      case 'turn.failed': {
        const message = event.error?.message ?? event.message
        if (event.type === 'error' && typeof message === 'string' && reconnecting.test(message)) break
        error = true
        if (typeof message === 'string' && message.trim()) diagnostics.push(message)
        break
      }
      default:
        throw new ModelError(invalid)
    }
  }
  const usedTool = 'Codex вызвал встроенный инструмент. Прогон недействителен.'
  if (error) {
    const messages = [...diagnostics, result.stderr].join('\n')
    if (/usage.limit|rate.limit|quota|out of credits|лимит подписки|too many requests|(?:http|status)\s+429\b/i.test(messages)) {
      throw new ModelError(exhausted)
    }
    if (tool) throw new ModelError(usedTool)
    const noAnswer = !startupError && !answerReceived && text === undefined && !usage
      && !httpFailure.test(messages) && diagnostics.every(message => disconnected.test(message))
    if (result.timedOut) {
      const timeout = 'Превышено время ожидания codex exec. Проверка остановлена без перехода на API.'
      if (started && noAnswer) throw new CodexDisconnected(timeout)
      throw new ModelError(timeout)
    }
    if (noAnswer && !result.stopped && disconnected.test(messages)) throw new CodexDisconnected(failed)
    throw new ModelError(failed)
  }
  if (startupError) throw new ModelError('Codex сообщил о служебной ошибке. Проверьте версию и параметры CLI.')
  if (tool && started && usage) throw new CodexUsedTool(usedTool)
  if (!started || !text || !usage || multipleAnswers) {
    throw new ModelError(multipleAnswers
      ? 'Недействительный ответ codex exec. В одном шаге несколько ответов.'
      : 'Недействительный ответ codex exec. Отсутствует начало, ответ или статистика.')
  }
  return { text, usage }
}

type StepResult = Awaited<ReturnType<ReturnType<ModelProvider['start']>['step']>>
type PreviousStep = StepResult & Pick<ModelStep, 'results' | 'feedback'>

function instructions(input: ModelInput) {
  return [input.instructions, bridge, JSON.stringify(input.tools)].join('\n\n')
}

async function runStep(
  root: string, input: ModelInput, steps: PreviousStep[], request: ModelStep,
  threads: string[], report: (usage: CodexUsage) => void, execTimeoutMs: number,
) {
  const started = performance.now()
  const directory = await mkdtemp(join(root, 'step-'))
  const work = join(directory, 'work')
  const prompt = join(directory, 'instructions.txt')
  const schemaFile = join(directory, 'schema.json')
  const schema = stepSchema(input)
  await Promise.all([
    mkdir(work),
    writeFile(prompt, instructions(input), { mode: 0o600 }),
    writeFile(schemaFile, JSON.stringify(z.toJSONSchema(schema)), { mode: 0o600 }),
  ])
  const options = [
    'forced_login_method="chatgpt"', 'history.persistence="none"', 'memories.generate_memories=false', 'approval_policy="never"',
    'project_doc_max_bytes=0', 'include_permissions_instructions=false', 'include_apps_instructions=false',
    'include_environment_context=false', 'skills.include_instructions=false', 'personality="none"',
    'model_instructions_file=' + JSON.stringify(prompt), 'log_dir=' + JSON.stringify(directory),
    'sqlite_home=' + JSON.stringify(directory),
  ]
  const args = [
    'exec', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check',
    '-C', work, '-s', 'read-only', '-m', codexModel, '--effort', 'low', '--web-search', 'disabled',
    '--no-subagents', '--no-read-memories', ...disabled.flatMap(key => ['--disable', key]),
    ...options.flatMap(option => ['-c', option]), '--output-schema', schemaFile, '--json', '-',
  ]
  const message = JSON.stringify({ history: input.history, data: JSON.parse(input.data), steps })
  const result = await invoke(args, work, directory, request.signal, message, execTimeoutMs)
  request.signal.throwIfAborted()
  const { text, usage } = readEvents(result, threads, (input, output) => {
    report({ input, output, durationMs: Math.round(performance.now() - started) })
  })
  if (usage.output > request.maxOutputTokens) throw new ModelError('Codex превысил лимит ответа NoteAI.')
  const parsed = z.string().transform((value) => {
    try {
      const step: unknown = JSON.parse(value)
      return typeof step === 'object' && step !== null && 'reply' in step
        ? { ...step, reply: cleanReplyTargets(step.reply) }
        : step
    }
    catch { return null }
  }).pipe(schema).safeParse(text)
  if (!parsed.success) throw new ModelError('Недействительный ответ codex exec. JSON не соответствует схеме шага.')
  const { calls, reply } = parsed.data
  if (Boolean(calls.length) === Boolean(reply)) throw new ModelError('Недействительный ответ codex exec. Нужен ровно один результат — вызовы либо ответ.')
  if (reply) {
    request.onText(reply.text)
    return { calls: [], reply }
  }
  // Как в Responses API, строку аргументов проверяет callTool. Ошибка JSON
  // возвращается модели в общем лимите исправлений, не исполняя команду.
  return { calls: calls.map(call => ({ ...call, id: randomUUID() })) }
}

export async function withCodexEval<T>(
  controller: AbortController, run: (provider: ModelProvider) => Promise<T>, report: (usage: CodexUsage) => void,
  execTimeoutMs = 400_000,
) {
  const verify = await startCodexAudit(join(homedir(), '.codex'))
  const threads: string[] = []
  const root = await mkdtemp(join(tmpdir(), 'noteai-eval-'))
  let pending: Promise<StepResult> | undefined
  let failure: ModelError | undefined
  try {
    const login = await invoke(['login', 'status'], root, root, controller.signal)
    if (!login.ok || !/Logged in (?:using|with) ChatGPT\b/i.test(login.stderr + login.stdout)) {
      throw new ModelError('Для eval нужен установленный Codex CLI со входом через ChatGPT. Платный API не использован.')
    }
    const result = await run({
      start(input) {
        const steps: PreviousStep[] = []
        let previous: StepResult | undefined
        return {
          async step(request) {
            controller.signal.throwIfAborted()
            if (previous) steps.push({ ...previous, results: request.results, feedback: request.feedback })
            const signal = AbortSignal.any([request.signal, controller.signal])
            try {
              const attempt = () => runStep(root, input, steps, { ...request, signal }, threads, report, execTimeoutMs)
              pending = attempt().catch((error) => {
                if (!(error instanceof CodexDisconnected || error instanceof CodexUsedTool)) throw error
                signal.throwIfAborted()
                if (error instanceof CodexUsedTool) {
                  console.warn('Codex вызвал встроенный инструмент. Ответ отброшен, повторяю этот шаг один раз.')
                }
                else console.warn('Codex не вернул ответ до обрыва связи или тайм-аута. Повторяю этот шаг один раз.')
                return attempt()
              })
              previous = await pending
              return previous
            } catch (error) {
              failure = signal.aborted ? new ModelError('Вызов codex exec прерван. Проверка остановлена.')
                : error instanceof ModelError ? error : new ModelError(invalid)
              controller.abort()
              throw failure
            }
          },
        }
      },
    })
    if (failure) throw failure
    return result
  } finally {
    await pending?.catch(() => {})
    try {
      await verify(threads).catch((error: Error) => { throw new ModelError(error.message) })
    } finally {
      await rm(root, { force: true, recursive: true })
    }
  }
}
