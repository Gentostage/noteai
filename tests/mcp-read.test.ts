import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { z } from 'zod'
import { db } from '../server/db'
import { exclusive } from '../server/db/maintenance'
import { agentCalls } from '../server/db/schema'
import { applyPlan, changeEntries, changeNote } from '../server/engine'
import { asAgent, type AgentScope } from '../server/engine/agent-access'
import { agentLimits } from '../server/mcp/limits'
import { connectAgent, mcpHeaders } from './mcp-http'
import { withAdminHttp } from './users-http'

it('отделяет вход MCP от сессии, проверяет Origin, размер и отзыв ключа на том же клиенте', () =>
  withAdminHttp(async admin => {
    const { origin, cookie, pool } = admin
    const agent = await connectAgent(admin)
    const url = origin + '/mcp'
    for (const method of ['GET', 'DELETE']) expect((await fetch(url, { method })).status).toBe(405)
    expect((await fetch(url, { method: 'POST', headers: { cookie, ...mcpHeaders }, body: '{}' })).status).toBe(401)
    const headers = { ...mcpHeaders, Authorization: 'Bearer ' + agent.token }
    expect((await fetch(url + '?key=проба', { method: 'POST', headers, body: '{}' })).status).toBe(400)
    expect((await fetch(url, { method: 'POST', headers: { ...headers, Origin: 'https://other.invalid' }, body: '{}' })).status).toBe(403)
    expect((await fetch(url, { method: 'POST', headers, body: ' '.repeat(1024 * 1024 + 1) })).status).toBe(413)
    const list = await agent.request('tools/list')
    expect(list.status).toBe(200)
    expect(list.headers.get('mcp-session-id')).toBeNull()
    expect(list.headers.get('cache-control')).toContain('no-store')
    const { result } = await list.json()
    const tools = result.tools.map((tool: { name: string }) => tool.name)
    expect(tools).toEqual(expect.arrayContaining(['readEntry', 'runQuery', 'describeCatalog', 'describeWidgets', 'searchNotes']))
    const search = result.tools.find((tool: { name: string }) => tool.name === 'findEntries')
    const filter = z.fromJSONSchema(search.inputSchema)
    expect(filter.safeParse({ area: 'boards', parentId: 'Выставка' }).success).toBe(false)
    expect(filter.safeParse({ labelSectionId: 'Выставка' }).success).toBe(false)
    expect(filter.safeParse({ area: 'boards', parentId: randomUUID(), labelSectionId: null }).success).toBe(true)
    expect(filter.safeParse({ area: 'boards', query: 'Выставка' }).success).toBe(true)
    expect(filter.safeParse({ list: 'titles', query: 'Проба', offset: 1 }).success).toBe(true)
    expect(search.description).toMatch(/list=titles[^.]*только query и offset[^.]*area запрещён/)
    expect(search.description).toContain('area=boards и query')
    for (const name of ['viewPhotos', 'suggestRule', 'confirmProposal', 'readMessages', 'export', 'restore', 'sql']) {
      expect(tools).not.toContain(name)
    }
    await exclusive(pool, async block => {
      block()
      expect((await agent.request('tools/list')).status).toBe(503)
    })
    expect((await agent.update({ revoke: true })).ok).toBe(true)
    expect((await agent.request('tools/list')).status).toBe(401)
  }))

it('читает через общие инструменты. Журнал хранит метрики и обезличенный отказ', () =>
  withAdminHttp(async admin => {
    const { pool } = admin
    const agent = await connectAgent(admin)
    const mark = 'Лист с узором'
    const context = () => ({ pool, source: 'Тест', clientId: randomUUID() })
    const { refs } = await changeEntries([
      { op: 'create', area: 'boards', title: 'Проба', folder: true, ref: 'board' },
      { op: 'create', parentId: '$board', title: 'Начало', folder: true, ref: 'column' },
      { op: 'create', parentId: '$column', title: mark, body: '![[схема.png]]', ref: 'card' },
    ], context())
    const note = await changeNote({ title: 'Цвет', text: mark, enabled: true, sectionId: null }, context())
    const { refs: tables } = await applyPlan([
      { op: 'createSection', name: 'Проба', ref: 's' },
      { op: 'createCollection', sectionId: '$s', name: 'Эскизы', ref: 'c' },
      { op: 'addField', collectionId: '$c', type: 'text', name: 'Имя', ref: 'f' },
      { op: 'createRecord', collectionId: '$c', values: { $f: mark } },
    ], context())
    expect((await agent.call('findEntries', { area: 'boards', query: mark })).data.items[0].id).toBe(refs.card)
    expect((await agent.call('readEntry', { id: refs.card })).data.entry.body).toBe('![[схема.png]]')
    expect((await agent.call('readNote', { id: note.id })).data.text).toBe(mark)
    expect((await agent.call('describeCatalog', { sectionId: tables.s })).data.collections[0].id).toBe(tables.c)
    const query = await agent.call('runQuery', { collectionId: tables.c, select: [{ key: 'name', field: { fieldId: tables.f } }] })
    expect(query.data.rows[0].name).toBe(mark)
    expect((await agent.call('runQuery', { collectionId: tables.c, [mark]: true })).data.code).toBe('VALIDATION')
    expect((await agent.call('sql')).isError).toBe(true)
    const calls = await db(pool).select().from(agentCalls)
    expect(calls).toHaveLength(7)
    expect(calls).toContainEqual(expect.objectContaining({
      keyId: agent.key.id, tool: 'runQuery', outcome: 'ok', collectionId: tables.c, responseBytes: query.bytes,
    }))
    expect(calls).toContainEqual(expect.objectContaining({ code: 'VALIDATION', outcome: 'error', tool: 'runQuery' }))
    expect(calls).toContainEqual(expect.objectContaining({ code: 'UNKNOWN_TOOL', outcome: 'error' }))
    expect(JSON.stringify(calls).includes(mark)).toBe(false)
    expect(JSON.stringify(calls).includes(agent.token)).toBe(false)
    expect((await pool.query('select 1 from app.model_requests')).rowCount).toBe(0)
  }))

it('не даёт пропущенной области и команде чтения выполнить правку', () =>
  withAdminHttp(async admin => {
    const { pool } = admin
    const { key } = await connectAgent(admin, 'write')
    const call = { pool, signal: new AbortController().signal, scope: { key, kind: 'agent', sectionId: null } satisfies AgentScope }
    const ctx = { pool, source: 'agent', clientId: randomUUID() }
    const plan = [{ op: 'createSection', name: 'Раздел' }]
    await expect(asAgent({ ...call, write: true }, () => applyPlan(plan, ctx))).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
    await expect(asAgent({ ...call, write: false }, () => applyPlan(plan, { ...ctx, scope: call.scope })))
      .rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
    expect((await pool.query('select 1 from app.change_groups')).rowCount).toBe(0)
  }))

it('ограничивает выполняемые и ожидающие вызовы ключа и число вызовов за скользящую минуту', () => {
  const acquire = agentLimits()
  const first = Array.from({ length: 10 }, (_, i) => acquire('a', 100 + i))
  expect(first.every(slot => slot.release)).toBe(true)
  expect(acquire('a', 120)).toMatchObject({ wait: 1 })
  for (const slot of first) slot.release!()
  for (let i = 11; i < 120; i++) acquire('a', 120).release!()
  expect(acquire('a', 130)).toMatchObject({ wait: 60 })
  expect(acquire('b', 130).release).toBeDefined()
  expect(acquire('a', 60100).release).toBeDefined()
})

it('учитывает обрыв и превышение времени, пока чтение ждёт каталог', () =>
  withAdminHttp(async admin => {
    const { pool } = admin
    const { call } = await connectAgent(admin)
    const tx = await pool.connect()
    const waitForRead = () => expect.poll(async () => (await pool.query(`
      select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'
        and query like '%catalog_state%'`)).rowCount).toBe(1)
    const timeout = new AbortController()
    const override = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(timeout.signal)
    try {
      await tx.query('begin')
      await tx.query('select * from app.catalog_state for update')
      const pending = call('describeCatalog')
      await waitForRead()
      timeout.abort(new DOMException('Время истекло', 'TimeoutError'))
      expect((await pending).data.code).toBe('TIMEOUT')
      await tx.query('rollback')
      override.mockRestore()
      const abort = new AbortController()
      await tx.query('begin')
      await tx.query('select * from app.catalog_state for update')
      const next = call('describeCatalog', {}, abort.signal).catch(() => undefined)
      await waitForRead()
      abort.abort()
      await next
      await tx.query('rollback')
      await expect.poll(async () => (await db(pool).select().from(agentCalls)).map(row => row.outcome).sort()).toEqual(['aborted', 'timeout'])
    }
    finally {
      override.mockRestore()
      await tx.query('rollback')
      tx.release()
    }
  }))
