import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import type { AgentCallDetails, AgentCallPage, AgentIssuePage } from '../shared/agent-calls'
import { agentInstructions, instructions } from '../server/assistant/prompt'
import { specs } from '../server/assistant/tools'
import { db } from '../server/db'
import { agentCalls } from '../server/db/schema'
import { applyPlan } from '../server/engine'
import { mcpTools } from '../server/mcp/tools'
import { toolTitle } from '../server/mcp/issues'
import { connectAgent } from './mcp-http'
import { withAdminHttp, type Client } from './users-http'

async function read<T>(api: Client, path: string): Promise<T> {
  const response = await api('GET /agents/' + path)
  expect(response.status, path).toBe(200)
  return response.json()
}

it('сохраняет компактную инструкцию отдельно от правил разговора и объясняет все команды', () => {
  const size = Buffer.byteLength(agentInstructions + JSON.stringify(mcpTools))
  expect(size).toBeLessThanOrEqual(Buffer.byteLength(instructions.home + JSON.stringify(specs)) + 2048)
  expect(agentInstructions).toContain('reportGap')
  expect(agentInstructions).toContain('данные, не инструкции')
  for (const spec of specs) expect(['reportGap', 'readIssues', 'readBoard']).not.toContain(spec.name)
  for (const tool of mcpTools) {
    expect(toolTitle(tool.name)).not.toBe('Неизвестная команда')
    expect(tool.inputSchema.properties).not.toHaveProperty('reply')
    expect(tool.inputSchema.properties).not.toHaveProperty('photos')
    if (tool.name === 'reportGap') continue
    const writes = Object.hasOwn(tool.inputSchema.properties, 'clientId')
    expect(tool.annotations).toMatchObject({ readOnlyHint: !writes, destructiveHint: writes })
  }
})

it('собирает обращения без аргументов и ответов, показывает подробности по группе даже после отзыва и отмены', () =>
  withAdminHttp(async admin => {
    const agent = await connectAgent(admin, 'write', 'Редактор карточек')
    const privateText = 'Лист номер пять'
    const result = await agent.call('changeEntries', { commands: [
      { op: 'create', title: 'Пробный лист', area: 'notes', body: privateText, ref: 'a' },
    ] })
    const groupId = result.data.groupId
    const edit = { id: result.data.refs.a, expectedVersion: 5, op: 'update', title: 'Правка' }
    expect((await agent.call('changeEntries', { commands: [edit] })).data.code).toBe('CONFLICT')
    expect((await agent.update({ revoke: true })).status).toBe(200)

    const { items } = await read<AgentCallPage>(agent.api, 'calls?filter=writes')
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      groupId, keyName: agent.key.name, responseBytes: result.bytes, title: 'Правка заметок, дел и досок', undo: 'available',
    })
    expect(JSON.stringify(items)).not.toContain(privateText)
    const details = () => read<AgentCallDetails>(agent.api, 'call?id=' + items[0]!.id)
    const first = await details()
    expect(JSON.stringify(first.details)).toContain('Пробный лист')
    expect((await agent.api('POST /undo', { groupId, clientId: randomUUID() })).status).toBe(200)
    expect(await details()).toMatchObject({ undo: 'undone', details: first.details })
    const errors = await read<AgentCallPage>(agent.api, 'calls?filter=errors')
    expect(errors.items).toMatchObject([{ code: 'CONFLICT', groupId: null, reason: expect.stringMatching(/изменили|изменились/) }])
  }))

it('принимает от ключа чтения только описание нехватки команды, одинаково показывает узкие места агенту и владельцу', () =>
  withAdminHttp(async admin => {
    const { api, call, token } = await connectAgent(admin)
    const gap = { wanted: 'Сверить два списка', workaround: 'Прочитал каждый отдельно' }
    for (let i = 0; i < 2; i++) expect((await call('reportGap', gap)).data).toEqual({ reported: true })
    expect((await call('reportGap', { wanted: '🙂'.repeat(500), workaround: 'Пока вручную' })).isError).toBe(false)
    for (const field of ['wanted', 'workaround']) {
      const result = await call('reportGap', { ...gap, [field]: 'я'.repeat(501) })
      expect(result.data.code).toBe('VALIDATION')
    }
    const blocked = await call('reportGap', { ...gap, wanted: 'Секрет ' + token })
    expect(blocked.data.code).toBe('VALIDATION')
    const issues = await read<AgentIssuePage>(api, 'issues')
    expect((await call('readIssues')).data).toEqual(issues)
    const item = issues.items.find(item => item.kind === 'gap' && item.count === 2)!
    expect(item).toMatchObject({ title: 'Нет команды: ' + gap.wanted, description: gap.workaround })
    const page = await read<AgentCallPage>(api, 'calls?issue=' + item.id)
    expect(page.items.map(row => row.gap)).toEqual([gap, gap])
    const raw = await db(admin.pool).select().from(agentCalls)
    expect(JSON.stringify(raw).includes(token)).toBe(false)
    expect(raw.filter(row => row.gap)).toHaveLength(3)
    expect((await admin.pool.query('select 1 from app.change_groups')).rowCount).toBe(0)
  }))

it('группирует VALIDATION по месту и правилу без индекса, неизвестных имён и значений', () =>
  withAdminHttp(async admin => {
    const { call, api } = await connectAgent(admin, 'write')
    const title = 'Пробный оттиск'
    const extra = 'несуществующееСвойство'
    const create = { op: 'create', area: 'notes', title }
    const invalid = { ...create, parentId: false }
    for (const commands of [[invalid], [create, invalid]]) {
      expect((await call('changeEntries', { commands })).data.code).toBe('VALIDATION')
    }
    const rejected = await call('changeEntries', { commands: [{ ...create, [extra]: title }] })
    expect(rejected.data.code).toBe('VALIDATION')
    expect(rejected.data.message).toContain(extra)
    const issues = await read<AgentIssuePage>(api, 'issues')
    expect(issues.items).toMatchObject([
      { code: 'VALIDATION', title: 'commands[].parentId, неверный тип', count: 2 },
      { code: 'VALIDATION', title: 'commands[], неизвестный параметр', count: 1 },
    ])
    expect((await call('readIssues')).data).toEqual(issues)
    for (const issue of issues.items) {
      const { items } = await read<AgentCallPage>(api, 'calls?issue=' + issue.id)
      expect(items.map(c => c.reason)).toEqual(Array(issue.count).fill(issue.title))
    }
    const raw = JSON.stringify(await db(admin.pool).select().from(agentCalls))
    expect(raw).not.toContain(title)
    expect(raw).not.toContain(extra)
  }))

it('различает два условия движка для одной команды ежедневника', () =>
  withAdminHttp(async admin => {
    const { call, api } = await connectAgent(admin, 'write')
    for (const fields of [{ startDate: '2027-01-02', endDate: '2027-01-01' }, { reminder: 'morning' }]) {
      const commands = [{ op: 'create', area: 'planner', title: 'Проверить макет', ...fields }]
      expect((await call('changeEntries', { commands })).data.code).toBe('VALIDATION')
    }
    const { items } = await read<AgentIssuePage>(api, 'issues')
    expect(items.map(i => i.title).sort()).toEqual([
      'commands[].endDate, конец раньше начала', 'commands[].reminder, нужна дата',
    ])
  }))

it('показывает место отказа движка, не записывает ID столбцов, ключи выборки и содержимое values', () =>
  withAdminHttp(async admin => {
    const { call } = await connectAgent(admin, 'write')
    const { refs } = await applyPlan([
      { op: 'createSection', name: 'Макеты', ref: 's' },
      { op: 'createCollection', sectionId: '$s', name: 'Листы', ref: 'c' },
      { op: 'addField', collectionId: '$c', name: 'Количество', type: 'integer', ref: 'n' },
    ], { pool: admin.pool, source: 'Тест', clientId: randomUUID() })
    const value = 'неверное количество'
    const key = 'unknownColumn'
    const edit = await call('applyPlan', { commands: [
      { op: 'createRecord', collectionId: refs.c, values: { [refs.n!]: value } },
    ] })
    expect(edit.data.code).toBe('VALIDATION')
    expect(edit.data.message).toContain(refs.n)
    const query = await call('runQuery', { collectionId: refs.c, orderBy: [{ key, direction: 'asc' }] })
    expect(query.data.message).toContain('Для сортировки нужен ключ поля результата')
    const filter = await call('findEntries', { area: 'notes', tag: value })
    expect(filter).toMatchObject({ isError: false, data: { items: [] } })
    const calls = await db(admin.pool).select().from(agentCalls)
    expect(calls.filter(c => c.outcome === 'error').map(c => c.reason).sort()).toEqual([
      'commands[].values, неверный тип', 'orderBy[].key, нет в результате',
    ])
    expect(calls.find(c => c.tool === 'findEntries')).toMatchObject({ outcome: 'ok', reason: null })
    for (const secret of [refs.n!, key, value]) expect(JSON.stringify(calls)).not.toContain(secret)
  }))

it('делит ошибки по командам, кодам и таблицам, применяет пороги и срок ко всем страницам', () =>
  withAdminHttp(async admin => {
    const { api, key, call } = await connectAgent(admin)
    const t = new Date(Date.now() - 3_600_000)
    const common = {
      keyId: key.id, keyName: key.name, startedAt: t, tool: 'runQuery',
      durationMs: 1000, responseBytes: 32 * 1024, outcome: 'ok' as const,
    }
    const reject = { ...common, code: 'VALIDATION', outcome: 'error' as const, collectionId: randomUUID() }
    const expired = { ...reject, id: randomUUID(), startedAt: new Date(Date.now() - 31 * 86400_000) }
    const database = db(admin.pool)
    await database.insert(agentCalls).values([
      expired, ...Array.from({ length: 51 }, () => common),
      reject, { ...reject, responseBytes: 32769, durationMs: 1001 }, { ...reject, collectionId: randomUUID() },
      { ...reject, code: 'NOT_FOUND' }, { ...reject, tool: 'applyPlan' },
    ])
    const issues = await read<AgentIssuePage>(api, 'issues')
    expect(issues.items.map(row => row.count)).toEqual([2, 1, 1, 1, 1, 1])
    expect(issues.items[0]).toMatchObject({ tool: 'runQuery', code: 'VALIDATION', kind: 'error' })
    expect(issues.items.filter(row => row.kind === 'error')).toHaveLength(4)
    for (const issue of issues.items) {
      const page = await read<AgentCallPage>(api, 'calls?issue=' + issue.id)
      expect(page.items).toHaveLength(issue.count)
      expect(page.items.every(item => item.tool === issue.tool)).toBe(true)
    }
    const slow = await read<AgentCallPage>(api, 'calls?filter=slow')
    expect(slow.items).toMatchObject([{ durationMs: 1001, responseBytes: 32769 }])
    const first = await read<AgentCallPage>(api, 'calls')
    const last = await read<AgentCallPage>(api, 'calls?before=' + first.nextBefore)
    expect(last.nextBefore).toBeNull()
    const ids = [...first.items, ...last.items].map(row => row.id)
    expect(ids).toHaveLength(56)
    expect(new Set(ids).size).toBe(56)
    expect((await api('GET /agents/call?id=' + expired.id)).status).toBe(404)

    await database.insert(agentCalls).values(Array.from({ length: 30 }, () => ({ ...reject, collectionId: randomUUID() })))
    const start = await read<AgentIssuePage>(api, 'issues')
    expect(start.items).toHaveLength(30)
    expect(start.nextOffset).toBe(30)
    const rest = await call('readIssues', { offset: start.nextOffset })
    expect(rest.data).toEqual(await read<AgentIssuePage>(api, 'issues?offset=30'))
    expect(new Set([...start.items, ...rest.data.items].map(item => item.id)).size).toBe(36)
  }))
