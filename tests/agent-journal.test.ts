import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { expect, it } from 'vitest'
import type { JournalPage, MessagePage } from '../shared/chat'
import type { HomePage } from '../shared/home'
import { db } from '../server/db'
import { agentCalls } from '../server/db/schema'
import { purgeAgentCalls } from '../server/mcp/calls'
import { connectAgent } from './mcp-http'
import { withAdminHttp, type Client } from './users-http'

type Agent = Awaited<ReturnType<typeof connectAgent>>

async function read<T>(api: Client, route: string) {
  const response = await api(route)
  expect(response.status).toBe(200)
  return await response.json() as T
}

async function change(agent: Agent, tool: string, input: unknown) {
  const reply = await agent.call(tool, input)
  expect(reply).toMatchObject({ status: 200, isError: false, data: {
    groupId: expect.any(String), clientId: expect.any(String),
  } })
  return reply.data as { groupId: string, clientId: string, refs: Record<string, string> }
}

it('показывает группы агента с изменениями структуры, связи и графика', () => withAdminHttp(async admin => {
  const name = 'Мастерская переплёта'
  const agent = await connectAgent(admin, 'write', name)
  const chat = () => read<MessagePage>(agent.api, 'GET /messages')
  const before = await chat()
  const command = {
    clientId: randomUUID(),
    commands: [
      { op: 'createSection', name: 'Пробный тираж', ref: 'section' },
      { op: 'createCollection', sectionId: '$section', name: 'Заказы', ref: 'orders' },
      { op: 'addField', collectionId: '$orders', name: 'Издание', type: 'text', ref: 'title' },
      { op: 'createRecord', collectionId: '$orders', values: { $title: 'Альбом' }, ref: 'album' },
      { op: 'createCollection', sectionId: '$section', name: 'Материалы', ref: 'materials' },
      { op: 'addField', collectionId: '$materials', name: 'Название', type: 'text', ref: 'material' },
      { op: 'createRecord', collectionId: '$materials', values: { $material: 'Лён' }, ref: 'linen' },
    ],
  }
  const setup = await change(agent, 'applyPlan', command)
  const replay = await change(agent, 'applyPlan', command)
  expect(replay.groupId).toBe(setup.groupId)
  expect(replay.clientId).toBe(command.clientId)
  const { section, orders, materials, album, linen } = setup.refs
  const relation = await change(agent, 'applyPlan', { commands: [{
    op: 'createRelation', sourceCollectionId: orders, targetCollectionId: materials, name: 'Обложка', ref: 'binding',
  }] })
  const link = await change(agent, 'applyPlan', { commands: [{
    op: 'linkRecords', relationId: relation.refs.binding, sourceId: album, targetId: linen,
  }] })
  const chart = await change(agent, 'saveChart', {
    sectionId: section, title: 'Число заказов', type: 'number',
    query: { collectionId: orders, aggregates: [{ key: 'total', op: 'count' }] },
  })
  const manual = await agent.api('POST /plan', { clientId: randomUUID(), source: 'agent:applyPlan', commands: [{
    op: 'createRecord', collectionId: orders, values: { [setup.refs.title!]: 'Блокнот' },
  }] })
  expect(manual.status).toBe(200)
  const { groupId: manualGroupId } = await manual.json()

  const page = await read<JournalPage>(agent.api, 'GET /journal')
  const authored = page.items.filter(row => row.agentName === name)
  expect(authored.map(row => row.messageId)).toEqual([chart.groupId, link.groupId, relation.groupId, setup.groupId])
  expect(authored.every(row => row.manualGroupId === row.messageId && row.sectionName === 'Пробный тираж')).toBe(true)
  expect(authored.map(row => row.text)).toEqual(['Число заказов', 'Обложка', 'Обложка', 'Пробный тираж'])
  expect(authored[0]!.outcome.details).toEqual([{ label: 'Добавил график «Число заказов»', value: 'Число' }])
  expect(authored[1]!.outcome.details).toEqual([{ label: 'Добавил связь «Обложка»', value: 'Альбом ↔ Лён' }])
  expect(authored[2]!.outcome.details).toEqual([{ label: 'Добавил тип связи «Обложка»' }])
  expect(authored[3]!.outcome.details).toContainEqual({ label: 'Добавил столбец «Издание» в «Заказы»' })
  expect(page.items.find(row => row.messageId === manualGroupId)).toMatchObject({ text: 'Заказы', manualGroupId })
  expect(page.items.find(row => row.messageId === manualGroupId)).not.toHaveProperty('agentName')
  for (const row of authored) {
    expect(row.outcome).not.toHaveProperty('usage')
    expect(page.days[row.day]).toEqual({ cost: null, unknown: false })
  }
  expect(page.month.total).toEqual({ cost: null, unknown: false })
  expect((await chat()).items).toEqual(before.items)
}))

it('сохраняет автора настройки Главной после отзыва ключа, очистки обращений и ручной отмены', () =>
  withAdminHttp(async admin => {
    const name = 'Настройка обзоров'
    const agent = await connectAgent(admin, 'write', name)
    const setup = await agent.api('POST /plan', { clientId: randomUUID(), commands: [
      { op: 'createSection', name: 'Эскизы', ref: 'section' },
      { op: 'createCollection', sectionId: '$section', name: 'Образцы', ref: 'samples' },
      { op: 'addField', collectionId: '$samples', type: 'integer', name: 'Размер' },
    ] })
    expect(setup.status).toBe(200)
    const { refs: { section: sectionId } } = await setup.json()
    const widgets = await agent.call('describeWidgets', { sectionId })
    expect(widgets.isError).toBe(false)
    const { id: widgetId, version: expectedVersion, title } = widgets.data.widgets[0]
    expect(expectedVersion).toBe(0)
    const widgetOnHome = async () => (await read<HomePage>(agent.api, 'GET /home')).sections
      .find(section => section.id === sectionId)?.items.find(item => item.id === widgetId)
    const originalWidget = await widgetOnHome()
    expect(originalWidget).toMatchObject({ version: 0 })
    const { groupId } = await change(agent, 'changeWidgets', { commands: [{
      op: 'resizeHome', sectionId, widgetId, expectedVersion, size: 'full',
    }] })
    expect(await widgetOnHome()).toMatchObject({ homeSize: 'full' })
    const journal = () => read<JournalPage>(agent.api, 'GET /journal')
    const active = (await journal()).items.find(row => row.messageId === groupId)
    expect(active).toMatchObject({
      agentName: name, text: 'Настройка Главной', manualGroupId: groupId,
      outcome: { label: 'Изменён 1 виджет', details: [{ label: `Ширина «${title}» на Главной`, value: 'Автоматически → Во всю ширину' }] },
    })

    expect((await agent.update({ revoke: true })).status).toBe(200)
    const database = db(admin.pool)
    await database.update(agentCalls).set({ startedAt: new Date('2000-01-01T00:00:00Z') }).where(eq(agentCalls.keyId, agent.key.id))
    await purgeAgentCalls(admin.pool)
    expect(await database.select().from(agentCalls).where(eq(agentCalls.keyId, agent.key.id))).toHaveLength(0)
    expect((await journal()).items.find(row => row.messageId === groupId)).toEqual(active)

    const undone = await agent.api('POST /undo', { clientId: randomUUID(), groupId })
    expect(undone.status).toBe(200)
    expect(await widgetOnHome()).toEqual(originalWidget)
    const { groupId: undoGroupId } = await undone.json()
    const page = await journal()
    const original = page.items.find(row => row.messageId === groupId)
    expect(original).toMatchObject({ agentName: name, text: 'Настройка Главной', outcome: { label: 'Отменено' } })
    expect(original?.outcome.details).toEqual(active?.outcome.details)
    expect(original).not.toHaveProperty('manualGroupId')
    expect(page.items.some(row => row.messageId === undoGroupId)).toBe(false)
  }))
