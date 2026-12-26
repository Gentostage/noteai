import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { afterEach, expect, it } from 'vitest'
import { createChat, type Chat, type ChatEvent } from '../server/assistant/chat'
import type { ModelInput, ModelProvider } from '../server/assistant/provider'
import { db } from '../server/db'
import { changeGroups, messages } from '../server/db/schema'
import { applyPlan, runQuery } from '../server/engine'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const timeZone = 'Europe/Moscow'
let chat: Chat
function connect(provider: ModelProvider, requestTimeoutMs?: number) {
  chat = createChat({ pool, provider, timeZone, requestTimeoutMs })
}
afterEach(async () => { await chat?.close() })

const call = (commands: unknown[]) => ({ id: randomUUID(), name: 'applyPlan', arguments: JSON.stringify({ commands }) })
const reply = async (id: string) => {
  await chat.idle()
  return (await db(pool).select().from(messages).where(eq(messages.replyTo, id)))[0]!
}

it.each(['integer', 'decimal', 'money'] as const)('не удваивает итог %s при повторе записи в новом плане того же хода', async (type) => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Показания ' + type, ref: 's' },
    { op: 'createCollection', name: 'Замеры', sectionId: '$s', ref: 't' },
    { op: 'addField', collectionId: '$t', name: 'Значение', type, ref: 'n' },
  ], { pool, clientId: randomUUID(), source: 'Таблица замеров' })
  const add = (n: string) => {
    const value = type === 'integer' ? Number(n) : type === 'decimal' ? n : { amount: n, currency: 'RUB' }
    return { op: 'createRecord', collectionId: refs.t, values: { [refs.n!]: value } }
  }
  const outcomes: unknown[] = []
  connect({ start: () => ({ async step({ results }) {
    if (!results.length) return { calls: [call([add('12.00')])] }
    outcomes.push(JSON.parse(results[0]!.output))
    if (outcomes.length === 1) return { calls: [call([add('12'), add('8')])] }
    if (outcomes.length === 2 && JSON.parse(results[0]!.output).error) return { calls: [call([add('8')])] }
    return { reply: { kind: 'saved', text: 'Сохранил два замера.' }, calls: [] }
  } }) })
  const receipt = await chat.send({ text: 'Внеси замеры 12 и 8', sectionId: refs.s, clientId: randomUUID() })
  expect(await reply(receipt.id)).toMatchObject({ status: 'done' })
  const { rows } = await runQuery({ collectionId: refs.t, aggregates: [
    { key: 'total', op: 'sum', field: { fieldId: refs.n } }, { key: 'count', op: 'count' },
  ] }, { pool })
  const total = rows[0]?.total
  expect(Number(total && typeof total === 'object' && 'amount' in total ? total.amount : total)).toBe(20)
  expect(Number(rows[0]?.count)).toBe(2)
  expect(outcomes[1]).toMatchObject({ error: { code: 'CONFLICT' } })
})

it('различает текстовые коды, валюты и намеренные повторы внутри одного плана', async () => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Позиции', ref: 's' },
    { op: 'createCollection', name: 'Заказы', sectionId: '$s', ref: 't' },
    { op: 'addField', collectionId: '$t', name: 'Код', type: 'text', ref: 'code' },
    { op: 'addField', collectionId: '$t', name: 'Сумма', type: 'money', ref: 'n' },
  ], { pool, clientId: randomUUID(), source: 'Таблица заказов' })
  const add = (code: string, currency: string) => ({
    op: 'createRecord', collectionId: refs.t, values: { [refs.code!]: code, [refs.n!]: { amount: '12', currency } },
  })
  let step = 0
  connect({ start: () => ({ async step() {
    if (++step === 1) return { calls: [call([add('12', 'RUB'), add('12', 'RUB')])] }
    if (step === 2) return { calls: [call([add('12.00', 'RUB'), add('12', 'USD')])] }
    return { reply: { kind: 'saved', text: 'Внесены четыре записи.' }, calls: [] }
  } }) })
  const receipt = await chat.send({ text: 'Добавь четыре заказа', sectionId: refs.s, clientId: randomUUID() })
  expect(await reply(receipt.id)).toMatchObject({ status: 'done' })
  expect((await runQuery({ collectionId: refs.t }, { pool })).rows).toHaveLength(4)
})

it('продолжает после перезапуска, защищая первую запись от повтора плана и от объединения с другим', async () => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Смена', ref: 's' },
    { op: 'createCollection', name: 'Работы', sectionId: '$s', ref: 'tasks' },
    { op: 'addField', collectionId: '$tasks', type: 'text', name: 'Название', ref: 'name' },
  ], { pool, clientId: randomUUID(), source: 'Таблица работ' })
  const record = (name: string) => ({ op: 'createRecord', collectionId: refs.tasks, values: { [refs.name!]: name } })
  const first = { ...record('Нарезка'), ref: 'first' }
  const second = record('Упаковка')
  const text = 'Добавь нарезку и упаковку'
  const suspended = Promise.withResolvers<undefined>()
  connect({ start: () => ({ async step({ results }) {
    if (!results.length) return { calls: [call([first])] }
    suspended.resolve(undefined)
    return new Promise(() => {})
  } }) })
  const original = await chat.send({ text, sectionId: refs.s, clientId: randomUUID() })
  await suspended.promise
  await chat.close()
  const inputs: ModelInput[] = []
  const observations: unknown[] = []
  connect({ start(input) {
    inputs.push(input)
    return { async step({ results }) {
      if (!results.length) return { calls: [call([first])] }
      observations.push(JSON.parse(results[0]!.output))
      if (observations.length === 1) return { calls: [call([record('Нарезка'), second])] }
      if (observations.length === 2) return { calls: [call([second])] }
      return { reply: { kind: 'saved', text: 'Упаковку тоже добавил.' }, calls: [] }
    } }
  } })
  await chat.start()
  const interrupted = await reply(original.id)
  expect(interrupted.status).toBe('error')
  expect(interrupted.text).toContain('Уже применено')
  const retry = { text, clientId: 'retry:' + original.id, chatId: original.chatId }
  await expect(chat.send({ ...retry, text: 'Другая запись' })).rejects.toMatchObject({ code: 'CONFLICT' })
  await expect(chat.send({ ...retry, chatId: randomUUID() })).rejects.toMatchObject({ code: 'CONFLICT' })
  const [a, b] = await Promise.all([chat.send(retry), chat.send(retry)])
  expect(a.id).toBe(b.id)
  expect(await reply(a.id)).toMatchObject({ status: 'done', resultKind: 'saved' })
  expect(inputs).toHaveLength(1)
  const [done] = JSON.parse(inputs[0]!.data).alreadyApplied
  expect(observations).toMatchObject([
    { alreadyApplied: true, groupId: done.groupId, refs: done.refs },
    { error: { code: 'CONFLICT', message: expect.stringContaining('уже добавлена') } },
    { groupId: expect.any(String) },
  ])
  const { rows } = await runQuery({ collectionId: refs.tasks, select: [{ key: 'name', field: { fieldId: refs.name } }] }, { pool })
  expect(rows).toMatchObject([{ name: 'Упаковка' }, { id: done.refs.first, name: 'Нарезка' }])
  for (const id of [original.id, a.id]) {
    expect(await db(pool).select().from(changeGroups).where(eq(changeGroups.messageId, id))).toHaveLength(1)
  }
})

it('прерывает зависший запрос независимо от общего времени хода и пропускает следующий ход', async () => {
  const seen: AbortSignal[] = []
  connect({ start: () => ({ async step({ signal }) {
    seen.push(signal)
    if (seen.length === 1) return new Promise(() => {})
    return { calls: [], reply: { kind: 'answer', text: 'На связи' } }
  } }) }, 50)
  const one = await chat.send({ text: 'Раз', clientId: randomUUID() })
  const two = await chat.send({ text: 'Два', chatId: one.chatId, clientId: randomUUID() })
  expect(await reply(one.id)).toMatchObject({ status: 'error', text: expect.stringContaining('ожидания ответа модели') })
  expect(seen[0]?.aborted).toBe(true)
  expect(await reply(two.id)).toMatchObject({ status: 'done', text: 'На связи' })
})

it('сохраняет запас на команду после длинной серии чтений и показывает шаги через SSE', async () => {
  const events: ChatEvent[] = []
  const budgets: number[] = []
  connect({ start: () => ({ async step({ maxOutputTokens }) {
    budgets.push(maxOutputTokens)
    if (budgets.length <= 11) return { calls: Array.from({ length: 4 }, () =>
      ({ name: 'describeCatalog', id: randomUUID(), arguments: '{}' })) }
    if (budgets.length === 12) return { calls: [call([{ op: 'createSection', name: 'После чтения' }])] }
    return { reply: { kind: 'saved', text: 'Раздел создан.' }, calls: [] }
  } }) })
  chat.subscribe(event => events.push(event))
  const message = await chat.send({ clientId: randomUUID(), text: 'Добавь раздел после проверки' })
  expect(await reply(message.id)).toMatchObject({ status: 'done' })
  expect(budgets).toHaveLength(13)
  expect(Math.min(...budgets)).toBeGreaterThanOrEqual(12000)
  const steps = events.filter(e => e.type === 'step')
  expect(steps).toHaveLength(45)
  expect(steps.at(-1)).toMatchObject({ step: { ok: true, label: expect.stringContaining('После чтения') } })
})
