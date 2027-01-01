import { setTimeout as delay } from 'node:timers/promises'
import { expect, it, vi } from 'vitest'
import { agentTools } from '../server/assistant/tools'
import { db } from '../server/db'
import { agentCalls } from '../server/db/schema'
import * as limits from '../server/mcp/limits'
import { connectAgent } from './mcp-http'
import { withAdminHttp, type AdminHttp } from './users-http'

it('выполняет шесть параллельных чтений одного ключа и записывает все обращения', () =>
  withAdminHttp(async admin => {
    const { call } = await connectAgent(admin)
    const results = await Promise.all(Array.from({ length: 6 }, () => call('describeCatalog')))
    expect(results.map(r => [r.status, r.isError])).toEqual(Array(6).fill([200, false]))
    expect(await db(admin.pool).select().from(agentCalls)).toHaveLength(6)
  }))

it.each(['UNAUTHORIZED', 'READ_ONLY'])('учитывает смену прав при ожидании соединения — %s', code =>
  withAdminHttp(async admin => {
    const agent = await connectAgent(admin, 'write')
    const clients = await Promise.all(Array.from({ length: 4 }, () => admin.pool.connect()))
    const pending = agent.call('changeEntries', { commands: [{ op: 'create', area: 'notes', title: 'Проба' }] })
    try {
      await expect.poll(() => admin.pool.waitingCount).toBe(1)
      const update = await agent.update(code === 'UNAUTHORIZED' ? { revoke: true } : { access: 'read' })
      expect(update.status).toBe(200)
    }
    finally {
      for (const client of clients) client.release()
      await pending
    }
    expect((await pending).data.code).toBe(code)
    expect((await admin.pool.query('select 1 from app.change_groups')).rowCount).toBe(0)
    expect(await db(admin.pool).select().from(agentCalls)).toMatchObject([{ code, durationMs: 0 }])
  }))

// Оба места на аккаунте заняты настоящими вызовами с соединениями PostgreSQL.
// Задержка до запроса к каталогу не затрагивает его собственный lock_timeout.
type BusyTools = {
  call: Awaited<ReturnType<typeof connectAgent>>['call']
  admitted: (n: number) => Promise<void>
  resume: () => Promise<void>
}

async function withBusyTools(run: (admin: AdminHttp, tools: BusyTools) => Promise<void>) {
  const tool = agentTools.find(t => t.spec.name === 'describeCatalog')!
  const invoke = tool.invoke
  const gate = Promise.withResolvers<undefined>()
  const paused = vi.spyOn(tool, 'invoke').mockImplementation(async (args, ctx) => {
    await gate.promise
    return invoke(args, ctx)
  })
  const admit = vi.fn(limits.agentLimits())
  const slots = vi.spyOn(limits, 'agentLimits').mockReturnValue(admit)
  try {
    await withAdminHttp(async admin => {
      const { call } = await connectAgent(admin)
      const active = Promise.all([call('describeCatalog'), call('describeCatalog')])
      const admitted = async (n: number) => {
        await expect.poll(() => admit.mock.calls.length).toBe(n)
        await expect.poll(() => paused.mock.calls.length).toBe(2)
      }
      const resume = async () => {
        gate.resolve(undefined)
        expect((await active).every(r => r.status === 200 && !r.isError)).toBe(true)
      }
      try {
        await admitted(2)
        await run(admin, { call, admitted, resume })
      }
      finally {
        gate.resolve(undefined)
        await active
      }
    })
  }
  finally {
    paused.mockRestore()
    slots.mockRestore()
  }
}

it('отказывает только одиннадцатому и пишет отказ при занятых местах, не занимая соединения чата', () =>
  withBusyTools(async (admin, { call, admitted, resume }) => {
    const waiting = Promise.all(Array.from({ length: 8 }, () => call('findEntries', { area: 'notes' })))
    await admitted(10)
    // У чата уже есть блокировка. Два оставшихся подключения обычного пула нужны приложению.
    const clients = await Promise.all([admin.pool.connect(), admin.pool.connect()])
    try {
      const refused = await call('readHelp', { query: 'Заметки' })
      expect(refused).toMatchObject({ status: 429, data: { code: 'RATE_LIMITED' } })
      const rows = await clients[0].query('select code from app.agent_calls')
      expect(rows.rows).toEqual([{ code: 'RATE_LIMITED' }])
      await delay(1050)
    }
    finally {
      for (const client of clients) client.release()
      await resume()
      await waiting
    }
    expect((await waiting).every(r => r.status === 200 && !r.isError)).toBe(true)
    const calls = await db(admin.pool).select().from(agentCalls)
    expect(calls).toHaveLength(11)
    expect(calls.filter(c => c.durationMs > 1000).map(c => c.tool)).toEqual(['describeCatalog', 'describeCatalog'])
  }))

it('учитывает разрешение правок, пока вызов ждёт очереди', () =>
  withBusyTools(async (admin, { admitted, resume }) => {
    const agent = await connectAgent(admin)
    const pending = agent.call('changeEntries', { commands: [{ op: 'create', area: 'notes', title: 'Проба' }] })
    await admitted(3)
    expect((await agent.update({ access: 'write' })).status).toBe(200)
    await resume()
    expect((await pending).isError).toBe(false)
    expect((await admin.pool.query('select 1 from app.change_groups')).rowCount).toBe(1)
  }))

it('прерывает ожидание по времени и обрыву, перед выполнением проверяет отзыв ключа', () =>
  withBusyTools(async (admin, { admitted, resume }) => {
    const other = await connectAgent(admin, 'write')
    const timeout = new AbortController()
    const timer = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(timeout.signal)
    try {
      const pending = other.call('findEntries')
      await admitted(3)
      expect(timer).toHaveBeenCalledWith(30_000)
      timeout.abort(new DOMException('Время истекло', 'TimeoutError'))
      expect((await pending).data.code).toBe('TIMEOUT')
    }
    finally { timer.mockRestore() }
    const disconnect = new AbortController()
    const aborted = other.call('listCharts', {}, disconnect.signal).catch(() => undefined)
    await admitted(4)
    disconnect.abort()
    await aborted
    await expect.poll(async () => (await db(admin.pool).select().from(agentCalls)).length).toBe(2)
    const queued = other.call('changeEntries', { commands: [{ op: 'create', area: 'notes', title: 'Проба' }] })
    await admitted(5)
    expect((await other.update({ revoke: true })).status).toBe(200)
    await resume()
    expect((await queued).data.code).toBe('UNAUTHORIZED')
    expect((await admin.pool.query('select 1 from app.change_groups')).rowCount).toBe(0)
    const calls = await db(admin.pool).select().from(agentCalls)
    expect(calls).toHaveLength(5)
    expect(calls.map(c => c.code)).toEqual(expect.arrayContaining(['TIMEOUT', 'ABORTED', 'UNAUTHORIZED']))
    expect(calls.filter(c => c.outcome === 'aborted' || c.outcome === 'timeout').every(c => c.durationMs === 0)).toBe(true)
  }))
