import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { expect, it } from 'vitest'
import type { ChatEvent } from '../shared/chat'
import { createChat } from '../server/assistant/chat'
import { targetsForHistory } from '../server/assistant/chat-targets'
import { readResult } from '../server/assistant/openai-response'
import type { ModelInput, ModelTarget, ToolResult } from '../server/assistant/provider'
import { db } from '../server/db'
import { messages } from '../server/db/schema'
import { describeCatalog } from '../server/engine'
import { readHelpContent } from '../server/help/content'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const question = 'Можно ли перенести карточку на другую доску с экрана?'
const answer = 'Между досками перенесите её через чат.'
const article = readHelpContent().articles.find(({ slug }) => slug === 'boards')!
const help: ModelTarget = { kind: 'help', id: article.slug, open: false }
const roadmap: ModelTarget = { kind: 'roadmap', id: 'roadmap', open: false }
const call = (id: string) => ({ id, name: 'readHelp', arguments: JSON.stringify({ query: question }) })

it('провайдер принимает публичные цели и очищает неподдерживаемые ссылки', () => {
  const parsed = readResult([{
    type: 'message', id: 'msg_test', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', annotations: [], text: JSON.stringify({
      kind: 'answer', text: answer, targets: [
        { ...help, open: true }, { ...roadmap, open: true }, { ...help, id: '../notes' }, { ...roadmap, id: '2027-06' },
      ],
    }) }],
  }])
  expect(parsed.result.reply).toEqual({ kind: 'answer', text: answer, targets: [help, roadmap] })
})

it('в чате досок дважды читает справку, сохраняет проверенные ссылки и убирает результаты из следующих ходов', async () => {
  const inputs: ModelInput[] = []
  const output: ToolResult[] = []
  const events: ChatEvent[] = []
  const chat = createChat({ pool, timeZone: 'UTC', provider: { start(input) {
    inputs.push(input)
    const first = inputs.length === 1
    let step = 0
    return { async step({ results }) {
      output.push(...results)
      if (first && step++ < 3) return { calls: [call('help-' + step)] }
      return first ? { calls: [], reply: { kind: 'answer', text: answer, targets: [
        help, roadmap, { kind: 'help', id: 'unknown-article', open: false } satisfies ModelTarget,
      ] } } : { calls: [], reply: { kind: 'answer', text: 'Открывайте нужную карточку.' } }
    } }
  } } })
  chat.subscribe(event => events.push(event))
  try {
    const { boards } = await describeCatalog({ pool })
    const { id, chatId } = await chat.send({ text: question, clientId: randomUUID(), sectionId: boards!.id }, randomUUID())
    await chat.idle()
    expect(inputs[0]?.tools.map(tool => tool.name)).toContain('readHelp')
    expect(output.map(({ id }) => id)).toEqual(['help-1', 'help-2', 'help-3'])
    const first = JSON.parse(output[0]!.output)
    expect(first).toMatchObject({ sections: expect.arrayContaining([expect.objectContaining({ target: help })]), roadmap: { target: roadmap } })
    expect(output[1]?.output).toBe(output[0]?.output)
    expect(JSON.parse(output[2]!.output)).toMatchObject({ error: { code: 'VALIDATION' } })
    const [persisted] = await db(pool).select().from(messages).where(eq(messages.replyTo, id))
    const savedTargets = [{ kind: help.kind, id: help.id, label: article.title }, { kind: roadmap.kind, id: roadmap.id, label: 'Карта' }]
    expect(persisted).toMatchObject({ status: 'done', text: answer, steps: [
      { name: 'readHelp', ok: true, label: 'Проверил справку' },
      { name: 'readHelp', ok: true, label: 'Проверил справку' },
      { name: 'readHelp', ok: false, label: 'Не удалось прочитать справку' },
    ], targets: savedTargets })
    expect(persisted?.steps.every(step => !('result' in step))).toBe(true)
    expect((await chat.list({ chatId })).items.find(item => item.replyTo === id)?.targets).toEqual(savedTargets)
    const history = await targetsForHistory(pool, { chatId, sectionId: boards!.id }, [{ id, targets: [
      { kind: 'help', id: article.slug, label: 'Прежнее название' },
      { kind: 'help', id: 'old-article', label: 'Старая статья' },
      { kind: 'roadmap', id: 'other', label: 'Старая карта' },
    ] }], new Date())
    expect(history.get(id)).toEqual([
      { ...savedTargets[0], originalLabel: 'Прежнее название' },
      { kind: 'help', id: 'old-article', label: 'Старая статья', unavailable: true },
      { kind: 'roadmap', id: 'other', label: 'Старая карта', unavailable: true },
    ])
    expect(events.find(event => event.type === 'done')).not.toHaveProperty('target')
    const later = 'Спасибо за подсказку'
    await chat.send({ text: later, clientId: randomUUID(), sectionId: boards!.id, chatId })
    await chat.idle()
    expect(inputs[1]?.history).toEqual([
      { role: 'user', content: question }, { role: 'assistant', content: answer }, { role: 'user', content: later },
    ])
    expect(JSON.parse(inputs[1]!.data)).not.toHaveProperty('lastTargets')
    const permanent = JSON.stringify([inputs[1]?.instructions, inputs[1]?.tools, inputs[1]?.data])
    for (const section of first.sections) expect(permanent).not.toContain(section.text)
    for (const feature of first.roadmap.features) expect(permanent).not.toContain(feature.title)
  }
  finally {
    await chat.close()
  }
})

it('публичная цель никогда не открывается сама, даже если модель просит открыть только её', async () => {
  const events: ChatEvent[] = []
  const chat = createChat({ pool, timeZone: 'UTC', provider: { start() {
    return { async step() { return { calls: [], reply: { kind: 'answer', text: 'Планы доступны на карте.', targets: [{ ...roadmap, open: true }] } } } }
  } } })
  chat.subscribe(event => events.push(event))
  try {
    const { id, chatId } = await chat.send({ text: 'Открой карту', clientId: randomUUID() }, randomUUID())
    await chat.idle()
    expect(events.find(event => event.type === 'done')).toMatchObject({ status: 'done' })
    expect(events.find(event => event.type === 'done')).not.toHaveProperty('target')
    expect((await chat.list({ chatId })).items.find(item => item.replyTo === id)?.targets).toEqual([
      { kind: 'roadmap', id: 'roadmap', label: 'Карта' },
    ])
  }
  finally {
    await chat.close()
  }
})
