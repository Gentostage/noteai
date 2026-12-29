import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { expect, it } from 'vitest'
import { ModelError, type ModelProvider } from '../server/assistant/provider'
import { runTurn } from '../server/assistant/turn'
import { db } from '../server/db'
import { chats, messages } from '../server/db/schema'
import { applyPlan, runQuery } from '../server/engine'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const clock = { pool, timeZone: 'Europe/Moscow', now: new Date('2031-07-14T08:18:00Z') }
const tool = (id: string, name: string, args: object) => ({
  calls: [{ id, name, arguments: JSON.stringify(args) }],
})
const plan = (id: string, ...commands: unknown[]) => tool(id, 'applyPlan', { commands })

it('после отказа в отметке с действием закрывает величину одной записью с разбивкой', async () => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Комплектация', ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Заказы', ref: 'orders' },
    { op: 'createCollection', sectionId: '$section', name: 'Отгрузки', ref: 'shipments' },
    { op: 'addField', collectionId: '$orders', name: 'Осталось', type: 'integer', ref: 'remaining' },
    { op: 'addField', collectionId: '$shipments', name: 'Отгружено', type: 'integer', ref: 'total' },
    { op: 'addField', collectionId: '$shipments', name: 'Время', type: 'datetime', ref: 'sentAt' },
    { op: 'addField', collectionId: '$shipments', name: 'Заказ', type: 'link', targetCollectionId: '$orders', ref: 'orderLink' },
    { op: 'createRecord', collectionId: '$orders', ref: 'order', values: { $remaining: 48 } },
    {
      op: 'trackValue', fieldId: '$remaining', sourceCollectionId: '$shipments', linkFieldId: '$orderLink',
      dateFieldId: '$sentAt', valueFieldId: '$total', operation: 'subtract', ref: 'tracking',
      parts: { names: ['Образцы', 'В заказ'] },
    },
  ], { ...clock, clientId: randomUUID(), source: 'Настройка комплектации' })

  const chatId = randomUUID()
  const scope = { chatId, sectionId: refs.section! }
  const text = 'Отгрузили 53 детали и закрыли заказ.'
  const message = { id: randomUUID(), text, clientId: randomUUID() }
  await db(pool).insert(chats).values({ id: chatId, sectionId: scope.sectionId, title: 'Комплектация' })
  await db(pool).insert(messages).values({ ...message, chatId, role: 'user' })

  const mark = {
    op: 'markValue', fieldId: refs.remaining, recordId: refs.order, value: 0, at: '2031-07-14T08:15:00Z',
  }
  const shipment = (samples: number, forOrder: number) => ({
    op: 'createRecord', collectionId: refs.shipments,
    values: {
      [refs.orderLink!]: refs.order, [refs.sentAt!]: '2031-07-14T08:16:00Z', [refs.total!]: 53,
      [refs.trackingFirst!]: samples, [refs.trackingSecond!]: forOrder,
    },
  })
  const answer = { kind: 'saved' as const, text: 'Записал отгрузку. По заказу осталось 0 деталей.' }
  const provider: ModelProvider = { start: () => ({ async step({ results }) {
    if (!results.length) return plan('first', mark, shipment(0, 53))
    expect(results).toHaveLength(1)
    const { id, output } = results[0]!
    const result = JSON.parse(output)
    if (id === 'first') {
      expect(result).toMatchObject({ error: { code: 'VALIDATION', message: expect.any(String) } })
      for (const word of ['отметк', 'действи', 'част']) expect(result.error.message.toLowerCase()).toContain(word)
      return plan('retry', shipment(5, 48))
    }
    expect(id).toBe('retry')
    expect(result).toMatchObject({ groupId: expect.any(String) })
    return { calls: [], reply: answer }
  } }) }

  await expect(runTurn({
    ...clock, provider, message, scope, history: [{ role: 'user', content: text }], currency: 'RUB',
    signal: AbortSignal.timeout(10_000), onStep: async () => {},
  })).resolves.toMatchObject(answer)

  const { rows } = await runQuery({ collectionId: refs.shipments, select: [
    { key: 'total', field: { fieldId: refs.total } },
    { key: 'samples', field: { fieldId: refs.trackingFirst } },
    { key: 'forOrder', field: { fieldId: refs.trackingSecond } },
  ] }, clock)
  expect(rows).toEqual([expect.objectContaining({ total: 53, samples: 5, forOrder: 48 })])
  const order = await runQuery({ collectionId: refs.orders, recordIds: [refs.order], select: [
    { key: 'remaining', field: { fieldId: refs.remaining } },
  ] }, clock)
  expect(order.rows[0]?.remaining).toBe(0)
})

it('при повторе хода с исходным временем читает новую отметку после ранее записанного действия', async () => {
  const originalTime = new Date('2024-05-21T11:10:00Z')
  const context = { pool, timeZone: 'UTC' }
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Мастерская', ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Катушки', ref: 'spools' },
    { op: 'createCollection', sectionId: '$section', name: 'Расход', ref: 'uses' },
    { op: 'addField', collectionId: '$spools', type: 'integer', name: 'Остаток', ref: 'remaining' },
    { op: 'addField', collectionId: '$uses', type: 'integer', name: 'Граммы', ref: 'grams' },
    { op: 'addField', collectionId: '$uses', type: 'date', name: 'День', ref: 'day' },
    { op: 'addField', collectionId: '$uses', type: 'link', targetCollectionId: '$spools', name: 'Катушка', ref: 'spoolLink' },
    { op: 'createRecord', collectionId: '$spools', ref: 'spool', values: { $remaining: 80 } },
    {
      op: 'trackValue', fieldId: '$remaining', sourceCollectionId: '$uses', linkFieldId: '$spoolLink',
      dateFieldId: '$day', valueFieldId: '$grams', operation: 'subtract', ref: 'tracking',
    },
    { op: 'markValue', fieldId: '$remaining', recordId: '$spool', value: 80, at: '2024-05-20T11:10:00Z' },
  ], { ...context, clientId: randomUUID(), source: 'Настройка мастерской' })

  const chatId = randomUUID()
  const scope = { chatId, sectionId: refs.section! }
  const text = 'Израсходовал 17 граммов, осталось 53.'
  const original = { id: randomUUID(), text, clientId: randomUUID() }
  const retry = { id: randomUUID(), text, clientId: 'retry:' + original.id }
  await db(pool).insert(chats).values({ id: chatId, sectionId: scope.sectionId, title: 'Мастерская' })
  await db(pool).insert(messages).values({ ...original, chatId, role: 'user', createdAt: originalTime })
  const send = (message: Parameters<typeof runTurn>[0]['message'], provider: ModelProvider) => runTurn({
    ...context, originalTime, provider, message, scope, history: [{ role: 'user', content: text }], currency: 'RUB',
    signal: AbortSignal.timeout(10_000), onStep: async () => {},
  })
  const consume = plan('consume', {
    op: 'createRecord', collectionId: refs.uses, ref: 'use',
    values: { [refs.spoolLink!]: refs.spool, [refs.day!]: '2024-05-21', [refs.grams!]: 17 },
  })
  await expect(send(original, { start: () => ({ async step({ results }) {
    if (!results.length) return consume
    expect(JSON.parse(results[0]!.output)).toMatchObject({ groupId: expect.any(String) })
    throw new ModelError('Модель прервала ответ.')
  } }) })).rejects.toThrow('Модель прервала ответ.')
  await db(pool).update(messages).set({ status: 'error' }).where(eq(messages.id, original.id))
  await db(pool).insert(messages).values({ ...retry, chatId, role: 'user' })

  const read = {
    collectionId: refs.spools, recordIds: [refs.spool], select: [
      { key: 'remaining', field: { fieldId: refs.remaining } },
      { key: 'markedAt', field: { fieldId: refs.trackingAt } },
    ],
  }
  const answer = { kind: 'saved' as const, text: 'Уточнил остаток. Сейчас 53 грамма.' }
  await expect(send(retry, { start({ data }) {
    expect(JSON.parse(data).alreadyApplied).toMatchObject([{ refs: { use: expect.any(String) } }])
    return { async step({ results }) {
      if (!results.length) return consume
      const { id, output } = results[0]!
      const result = JSON.parse(output)
      if (id === 'consume') {
        expect(result).toMatchObject({ alreadyApplied: true })
        return plan('mark', { op: 'markValue', fieldId: refs.remaining, recordId: refs.spool, value: 53 })
      }
      if (id === 'mark') {
        expect(result).toMatchObject({ groupId: expect.any(String) })
        return tool('read', 'runQuery', read)
      }
      expect(id).toBe('read')
      expect(result.rows).toMatchObject([{ remaining: 53, markedAt: expect.any(String) }])
      expect(Date.parse(result.rows[0].markedAt)).toBeGreaterThan(originalTime.getTime())
      return { calls: [], reply: answer }
    } }
  } })).resolves.toMatchObject(answer)

  expect((await runQuery({ collectionId: refs.uses }, context)).rows).toHaveLength(1)
  expect((await runQuery(read, context)).rows[0]?.remaining).toBe(53)
})
