import { appendFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { startCodexAudit } from '../scripts/eval/codex-audit'

const threadId = '019cbac8-fa1a-7aa0-a331-8a5c70a9d82a'
const otherId = '019cbac9-50e1-79ba-9fc9-a11f4353830d'
const dataSaved = 'Эфемерный прогон сохранил данные Codex.'
const auditFailed = 'Не удалось проверить, сохранил ли эфемерный прогон данные Codex.'

let home: string

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'noteai-codex-audit-'))
})

afterEach(async () => {
  await rm(home, { recursive: true, force: true })
})

async function write(path: string, text: string) {
  const file = join(home, path)
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, text)
}

it('допускает параллельные записи другой сессии и проверяет только новые строки истории', async () => {
  await write('history.jsonl', 'строка, появившаяся до аудита\n')
  await write('memories/old.md', `thread_id: ${threadId}`)
  await write('memories/ongoing.md', 'старый вариант')
  const finish = await startCodexAudit(home)

  await write(`sessions/2026/12/26/rollout-${otherId}.jsonl`, '{}\n')
  await appendFile(join(home, 'history.jsonl'), JSON.stringify({ session_id: otherId, text: threadId }) + '\n')
  await write('memories/ongoing.md', `thread_id: ${otherId}`)
  await write(`memories/rollout-summaries/${otherId}.md`, 'другая сессия')

  await expect(finish([threadId])).resolves.toBeUndefined()
})

it('находит файл прогона во вложенном каталоге сессий', async () => {
  const finish = await startCodexAudit(home)
  await write(`sessions/2026/12/26/rollout-${threadId}.jsonl`, '')

  await expect(finish([otherId, threadId])).rejects.toThrow(dataSaved)
})

it.each(['session_id', 'thread_id'])('находит идентификатор в добавленной строке истории (%s)', async (key) => {
  await write('history.jsonl', JSON.stringify({ session_id: otherId, text: 'до прогона' }) + '\n')
  const finish = await startCodexAudit(home)
  await appendFile(join(home, 'history.jsonl'), JSON.stringify({ [key]: threadId, text: 'после прогона' }) + '\n')

  await expect(finish([threadId])).rejects.toThrow(dataSaved)
})

it('находит идентификатор в имени нового файла памяти', async () => {
  const finish = await startCodexAudit(home)
  await write(`memories/rollout-summaries/${threadId}.md`, 'файл прогона')

  await expect(finish([threadId])).rejects.toThrow(dataSaved)
})

it('находит идентификатор в обновлённом файле памяти', async () => {
  await write('memories/summary.md', 'предыдущая сводка')
  const finish = await startCodexAudit(home)
  await write('memories/summary.md', `thread_id: ${threadId}`)

  await expect(finish([threadId])).rejects.toThrow(dataSaved)
})

it('возвращает безопасную ошибку, если история усечена', async () => {
  await write('history.jsonl', `{"session_id":"${otherId}"}\n`)
  const finish = await startCodexAudit(home)
  await write('history.jsonl', '')

  await expect(finish([threadId])).rejects.toThrow(auditFailed)
})

it('возвращает безопасную ошибку при символической ссылке', async () => {
  await mkdir(join(home, 'sessions'))
  await write('other/private-data.jsonl', 'тестовые данные')
  const finish = await startCodexAudit(home)
  await symlink(join(home, 'other'), join(home, 'sessions', 'linked'), 'dir')

  await expect(finish([threadId])).rejects.toThrow(auditFailed)
})
