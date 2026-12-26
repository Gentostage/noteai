import { randomUUID } from 'node:crypto'
import { afterEach, expect, it } from 'vitest'
import { createChat, type Chat, type ChatEvent } from '../server/assistant/chat'
import type { ModelInput, ModelProvider } from '../server/assistant/provider'
import { applyPlan, calculate, describeCatalog, listRules, saveChart, undoMessage } from '../server/engine'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
let chat: Chat
const context = () => ({ pool, clientId: randomUUID(), source: 'Тест поведения' })
const answer = { calls: [], reply: { kind: 'answer' as const, text: 'Сделано' } }
const saved = { calls: [], reply: { kind: 'saved' as const, text: 'Сделано' } }
const send = async (text: string, sectionId?: string) => {
  const receipt = await chat.send({ clientId: randomUUID(), text, sectionId })
  await chat.idle()
  return receipt
}
const call = (name: string, args: unknown) => ({
  calls: [{ id: randomUUID(), name, arguments: JSON.stringify(args) }], text: '',
})

function connect(provider: ModelProvider) {
  chat = createChat({ pool, provider, timeZone: 'Europe/Moscow', currency: 'EUR' })
}
afterEach(async () => { await chat?.close() })

it('выполняет арифметику десятичных строк точно в PostgreSQL', async () => {
  const calc = (op: string, left: unknown, right: string) => calculate({ op, left, right }, { pool })
  expect(await calc('add', '99999999999999999999.99', '0.01')).toEqual({ value: '100000000000000000000' })
  expect(await calc('subtract', '219000', '237600')).toEqual({ value: '-18600' })
  expect(await calc('multiply', '1.234567890123456789', '1000')).toEqual({ value: '1234.567890123456789' })
  expect(await calc('divide', '1', '8')).toEqual({ value: '0.125' })
  expect(await calculate({ op: 'divide', left: '1', right: '8', scale: 2 }, { pool })).toEqual({ value: '0.13' })
  expect(await calculate({ op: 'divide', left: '756.04', right: '1200', scale: 2 }, { pool })).toEqual({ value: '0.63' })
  await expect(calculate({ op: 'divide', left: '1', right: '3', scale: -1 }, { pool })).rejects.toMatchObject({ code: 'VALIDATION' })
  await expect(calc('divide', '1', '-0.00')).rejects.toMatchObject({ code: 'VALIDATION' })
  await expect(calc('add', 1, '1')).rejects.toMatchObject({ code: 'VALIDATION' })
  await expect(calc('other', '1', '1')).rejects.toMatchObject({ code: 'VALIDATION' })
})

it('передаёт каталог, графики, валюту и активные правила сразу, журналирует запоминание и удаление', async () => {
  const { refs, schemaVersion } = await applyPlan([
    { op: 'createSection', name: 'Чтение', ref: 's' },
    { op: 'createCollection', name: 'Книги', ref: 'c', sectionId: '$s' },
  ], context())
  await saveChart({
    type: 'number', title: 'Прочитано', sectionId: refs.s,
    query: { collectionId: refs.c, aggregates: [{ key: 'total', op: 'count' }] },
  }, context())
  const preference = 'Указываю продолжительность чтения в часах'
  const inputs: ModelInput[] = []
  connect({
    start(input) {
      inputs.push(input)
      return {
        async step({ results }) {
          if (results.length) return saved
          switch (input.history.at(-1)?.content) {
            case 'запомни': return call('saveNote', { title: 'Время чтения', text: preference, enabled: true })
            case 'забудь': return call('saveNote', { id: ruleId, expectedVersion: 1, remove: true })
            default: return answer
          }
        },
      }
    },
  })
  await send('запомни')
  const [rule] = await listRules({ pool })
  expect(rule?.text).toBe(preference)
  const ruleId = rule!.ruleId
  const removed = await send('забудь')
  expect(await listRules({ pool })).toEqual([])
  await send('проверка')
  expect(new Set(inputs.map(input => input.instructions)).size).toBe(1)
  expect(inputs[0]!.instructions).not.toContain('Книги')
  expect(inputs[0]!.data).toContain('EUR')
  expect(inputs[0]!.data).toContain('Книги')
  expect(inputs[0]!.data).toContain('Прочитано')
  expect(inputs[1]!.data).toContain(preference)
  expect(inputs[1]!.data).toContain(ruleId)
  expect(inputs[2]!.data).not.toContain(preference)
  await undoMessage(removed.id, context())
  expect(await listRules({ pool })).toEqual([{ ...rule, version: 3 }])
  expect((await describeCatalog({ pool })).schemaVersion).toBe(schemaVersion)
  const { items } = await chat.list()
  expect(items.find(m => m.replyTo === removed.id)?.undo).toBe('undone')
})

it('сохраняет историю прерванного хода с зафиксированными изменениями для просьбы повторить', async () => {
  const inputs: ModelInput[] = []
  connect({
    start(input) {
      inputs.push(input)
      return {
        async step({ results }) {
          if (input.history.at(-1)!.content === 'повтори') return answer
          if (!results.length) return call('applyPlan', { commands: [{ op: 'createSection', name: 'Языки' }] })
          throw new Error('Внутренняя ошибка')
        },
      }
    },
  })
  await send('создай языки')
  await send('повтори')
  expect(inputs[1]?.history.slice(-3)).toMatchObject([
    { role: 'user', content: 'создай языки' },
    { role: 'assistant', content: expect.stringContaining('Уже применено') },
    { role: 'user', content: 'повтори' },
  ])
  expect(inputs[1]?.history.at(-2)?.content).toContain('Языки')
})

it('отдаёт ленту порциями целых ходов без внутренних данных и сохраняет их в БД для eval', async () => {
  let total = ''
  connect({
    start: () => ({
      async step({ results }) {
        if (!results.length) return call('calculate', { op: 'add', left: '12.3', right: '45.6' })
        total = JSON.parse(results[0]!.output).value
        return answer
      },
    }),
  })
  const updates: ChatEvent[] = []
  chat.subscribe(update => updates.push(update))
  const receipts = [await send('раз'), await send('два'), await send('три')]
  const page = await chat.list({ limit: '2' })
  expect(page.items.map(row => row.text)).toEqual(['два', 'Сделано', 'три', 'Сделано'])
  expect(page.items[1]?.steps).toEqual([{ ok: true, label: 'Выполнил расчёт' }])
  expect(page.nextBefore).toBe(receipts[1]!.position)
  const older = await chat.list({ limit: '1', before: String(page.nextBefore) })
  expect(older.items.map(row => row.text)).toEqual(['раз', 'Сделано'])
  expect((await chat.list({ before: 1 })).nextBefore).toBeNull()
  expect(total).toBe('57.9')
  for (const data of [updates, page]) {
    expect(JSON.stringify(data)).not.toContain('57.9')
    expect(JSON.stringify(data)).not.toContain('calculate')
  }
  const { rows } = await pool.query('select steps from app.messages where reply_to = $1', [receipts[1]!.id])
  expect(rows[0].steps[0].result).toEqual({ value: '57.9' })
  await expect(chat.list({ limit: 51 })).rejects.toMatchObject({ code: 'VALIDATION' })
})

it('в шагах и под ответом показывает подпись варианта названия записи без UUID', async () => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Пробежки', ref: 's' },
    { op: 'createCollection', name: 'Трассы', sectionId: '$s', ref: 'c' },
    { op: 'addField', collectionId: '$c', name: 'Грунт', type: 'choice', ref: 'f' },
    { op: 'addOption', fieldId: '$f', name: 'Асфальт', ref: 'asphalt' },
    { op: 'setTitleField', collectionId: '$c', fieldId: '$f' },
  ], context())
  connect({
    start: () => ({
      async step({ results }) {
        if (results.length) return saved
        return call('applyPlan', { commands: [{
          op: 'createRecord', collectionId: refs.c, values: { [refs.f!]: refs.asphalt },
        }] })
      },
    }),
  })
  const receipt = await send('сегодня асфальт', refs.s)
  const reply = (await chat.list({ chatId: receipt.chatId })).items.find(m => m.replyTo === receipt.id)!
  const label = 'Добавил запись «Асфальт» в «Трассы»'
  expect(reply.changes).toEqual([label])
  expect(reply.steps).toEqual([{ ok: true, label }])
})
