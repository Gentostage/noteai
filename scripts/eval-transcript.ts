import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { EvaluationTranscript } from './eval-runner'
import { formatRequest, summarizeRequests, type RequestUsage } from './eval-usage'

const statusNames = { passed: 'пройден', failed: 'ошибка', 'not-run': 'не выполнен' }

function safeText(value: string) {
  return value
    .replace(/\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b/gi, '[идентификатор скрыт]')
    .replace(/\b(?:https?|socks5h?):\/\/\S+/gi, '[адрес скрыт]')
    .replace(/\b(?:OPENAI_API_KEY|AI_PROXY_URL)\s*[:=]\s*\S+/gi, '[секрет скрыт]')
    .replace(/\b(?:sk-|sess-|Bearer\s+)[a-z\d_-]+/gi, '[токен скрыт]')
}

export async function saveTranscript(
  directory: string,
  effort: 'none' | 'low',
  transcript: EvaluationTranscript,
  usage: readonly RequestUsage[][] = [],
) {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const contents = transcript.turns.map((turn, index) => {
    const time = turn.timeMs === undefined ? '' : `, ${(turn.timeMs / 1000).toFixed(1)} с`
    const calls = turn.modelSteps === undefined ? '' : `, обращений к модели ${turn.modelSteps}`
    const code = turn.code ? ` [${turn.code}]` : ''
    const requests = usage[index] ?? []
    return [
      `Шаг ${index + 1}/${transcript.turns.length}. ${turn.name} — ${statusNames[turn.status]}${code}${time}${calls}`,
      `Пользователь: ${turn.user}`,
      ...(turn.reply ? [`Ассистент: ${safeText(turn.reply)}`] : []),
      ...turn.checks.map(check => `Проверка: ${safeText(check)}`),
      ...(requests.length ? [`Usage шага из БД, ${summarizeRequests(requests)}`] : []),
      ...requests.map((request, index) => `Запрос ${index + 1}. ${formatRequest(request)}`),
    ].join('\n')
  }).join('\n\n')
  const name = `${effort}-${transcript.dialogue}.txt`
  await writeFile(join(directory, name), `${contents}\n`, { mode: 0o600 })
  return name
}
