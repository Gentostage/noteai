import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { db } from '../server/db'
import { exclusive } from '../server/db/maintenance'
import { agentCalls, changeGroups } from '../server/db/schema'
import { applyPlan } from '../server/engine'
import { purgeAgentCalls, recordAgentCall, type AgentCallInput } from '../server/mcp/calls'
import { capture, context, privateStore, replace } from './restore-fixture'
import { withTemporaryDatabase } from './temp-db'

const call = (overrides: Partial<AgentCallInput> = {}): AgentCallInput => ({
  keyId: randomUUID(), keyName: 'Чтение каталога', tool: 'describeCatalog', startedAt: new Date(),
  durationMs: 43, responseBytes: 123, outcome: 'ok', ...overrides,
})

it('сохраняет метаданные отказа и только согласованные поля отчёта о команде', () => withTemporaryDatabase(async (pool) => {
  const rejected = call({
    tool: 'runQuery', outcome: 'error', code: 'NOT_FOUND', reason: 'Таблица не найдена.', collectionId: randomUUID(),
  })
  await recordAgentCall(pool, rejected)
  const gap = { wanted: 'Сравнить списки', workaround: 'Прочитал каждый список отдельно' }
  const report = call({ tool: 'reportGap' })
  const externalGap = { ...gap, arguments: 'Лишнее поле' }
  await recordAgentCall(pool, { ...report, gap: externalGap })

  const stored = await db(pool).select().from(agentCalls)
  expect(stored).toHaveLength(2)
  expect(stored).toContainEqual({ ...rejected, id: expect.any(String), groupId: null, gap: null })
  expect(stored).toContainEqual({
    ...report, id: expect.any(String), code: null, reason: null, collectionId: null, groupId: null, gap,
  })
  await expect(recordAgentCall(pool, call({ groupId: randomUUID() }))).rejects.toMatchObject({
    cause: { code: '23503' },
  })
}))

it('удаляет обращения старше 30 дней и сохраняет авторство правок', () => withTemporaryDatabase(async (pool) => {
  const database = db(pool)
  const { groupId } = await applyPlan([{ op: 'createSection', name: 'Эскизы' }], context(pool))
  const now = Date.now()
  const daysAgo = (days: number) => new Date(now - days * 24 * 60 * 60 * 1000)
  const old = call({ keyName: 'Мастерская', tool: 'applyPlan', groupId, startedAt: daysAgo(31) })
  await database.update(changeGroups).set({ agentKeyId: old.keyId, agentName: old.keyName }).where(eq(changeGroups.id, groupId))
  await recordAgentCall(pool, old)
  const recent = call({ tool: 'runQuery', outcome: 'timeout', startedAt: daysAgo(29) })
  const current = call({ outcome: 'aborted' })
  await recordAgentCall(pool, recent)
  await recordAgentCall(pool, current)

  await exclusive(pool, () => purgeAgentCalls(pool))
  expect(await database.select({ id: agentCalls.id }).from(agentCalls)).toHaveLength(3)
  await purgeAgentCalls(pool)
  const remaining = await database.select({ keyId: agentCalls.keyId, outcome: agentCalls.outcome }).from(agentCalls)
  expect(remaining).toEqual(expect.arrayContaining([
    { keyId: recent.keyId, outcome: 'timeout' }, { keyId: current.keyId, outcome: 'aborted' },
  ]))
  expect(remaining).toHaveLength(2)
  expect(await database.select().from(changeGroups).where(eq(changeGroups.id, groupId)))
    .toMatchObject([{ agentKeyId: old.keyId, agentName: old.keyName }])
}))

describe('восстановление', () => {
  privateStore()

  it('очищает обращения с группой правок и без неё', () => withTemporaryDatabase(async (pool) => {
    const { groupId, refs } = await applyPlan([{ op: 'createSection', name: 'Эскизы', ref: 's' }], context(pool))
    await recordAgentCall(pool, call({ tool: 'applyPlan', groupId }))
    await recordAgentCall(pool, call())
    const snapshot = await capture(pool)
    await replace(pool, snapshot.bytes)

    expect(await db(pool).select().from(agentCalls)).toEqual([])
    expect(await db(pool).select().from(changeGroups)).toEqual([])
    expect((await capture(pool)).data.sections).toContainEqual(expect.objectContaining({ id: refs.s, name: 'Эскизы' }))
  }))
})
