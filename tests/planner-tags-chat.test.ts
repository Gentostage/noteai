import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { createChat } from '../server/assistant/chat'
import type { ModelInput } from '../server/assistant/provider'
import { applyPlan, changeEntries, readEntry } from '../server/engine'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const context = () => ({ pool, clientId: randomUUID(), source: 'Тест чата с тегами' })
const call = (name: string, args: unknown) => ({ calls: [{ id: randomUUID(), name, arguments: JSON.stringify(args) }] })

it('чат раздела добавляет важное дело с новым тегом и находит его по имени тега', async () => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Стенд', ref: 'own' },
    { op: 'createSection', name: 'Свет', ref: 'foreign' },
  ], context())
  const sectionId = refs.own!
  await changeEntries([{ op: 'create', title: 'Проверить подсветку', labelSectionId: refs.foreign, addTags: ['Проводка'] }], context())
  const task = { title: 'Подготовить стенд', done: false, important: true }
  const outputs: unknown[] = []
  const inputs: ModelInput[] = []
  let taskId = ''
  const chat = createChat({ pool, timeZone: 'UTC', provider: { start(input) {
    inputs.push(input)
    return { async step({ results }) {
      const output = results[0] && JSON.parse(results[0].output)
      if (output) outputs.push(output)
      switch (outputs.length) {
        case 0: return call('changeEntries', { commands: [{ op: 'create', ref: 'task', addTags: ['Монтаж'], ...task }] })
        case 1:
          taskId = output?.refs?.task ?? ''
          return call('findEntries', { tag: 'монтаж' })
        case 2: return call('readEntry', { id: taskId })
        default: return { calls: [], reply: { kind: 'saved', text: 'Добавил важное дело «Подготовить стенд» с тегом «Монтаж».' } }
      }
    } }
  } } })
  try {
    const request = await chat.send({ clientId: randomUUID(), sectionId, text: 'Добавь важное дело «Подготовить стенд» с тегом «Монтаж»' })
    await chat.idle()
    const page = await chat.list({ chatId: request.chatId })
    expect(page.items.find(row => row.replyTo === request.id)).toMatchObject({ status: 'done', undo: 'available' })
    expect(inputs[0]!.tools.find(tool => tool.name === 'findEntries')?.parameters).toHaveProperty('properties.tag')
    expect(inputs[0]!.tools.map(tool => tool.name)).not.toContain('readBoard')
    expect(inputs[0]!.data).not.toContain('Проводка')
    const expected = { id: taskId, ...task, tags: ['Монтаж'], labelSectionId: sectionId }
    expect(outputs).toMatchObject([
      { refs: { task: expect.any(String) } },
      { items: [expected], more: false },
      { entry: expected },
    ])
    expect((await readEntry(taskId, context())).entry).toMatchObject({ ...expected, version: 1 })
  }
  finally { await chat.close() }
})

it('чат раздела переносит все свои просроченные дела с тегом, не раскрывая чужих названий даже при отказе', async () => {
  const { refs: labels } = await applyPlan([
    { op: 'createSection', name: 'Пробный тираж', ref: 'own' },
    { op: 'createSection', name: 'Трафареты', ref: 'foreign' },
  ], context())
  const sectionId = labels.own!
  const startDate = '2021-08-03'
  const { refs } = await changeEntries([
    { op: 'create', title: 'Показ работ', ref: 'parent', labelSectionId: sectionId, startDate },
    { op: 'create', title: 'Бумага', ref: 'blocked', parentId: '$parent', done: false, startDate, addTags: ['Тираж'] },
    { op: 'create', title: 'Проверить поля', ref: 'own', labelSectionId: sectionId, done: false, startDate, addTags: ['Тираж'] },
    { op: 'create', title: 'Сверить контур', ref: 'other', labelSectionId: labels.foreign, done: false, startDate, addTags: ['Тираж'] },
  ], context())
  const outputs: string[] = []
  const chat = createChat({ pool, timeZone: 'Europe/Moscow', provider: { start(input) {
    expect(JSON.stringify(input.tools)).toContain('"overdue"')
    expect(JSON.stringify(input.tools)).toContain('"batch"')
    return { async step({ results }) {
      if (results[0]) outputs.push(results[0].output)
      if (!outputs.length) return call('findEntries', { list: 'overdue', tag: 'Тираж' })
      const { moveAll } = JSON.parse(outputs[0]!)
      if (outputs.length === 1) return call('changeEntries', { commands: [moveAll] })
      if (outputs.length === 2) {
        const { blocked } = JSON.parse(outputs[1]!).error.details
        return call('changeEntries', { commands: [{ ...moveAll, except: [blocked[0].id] }] })
      }
      return { calls: [], reply: { kind: 'saved', text: 'Перенёс «Проверить поля». Дело «Бумага» осталось в сроке показа.' } }
    } }
  } } })
  try {
    const request = await chat.send({ clientId: randomUUID(), sectionId, text: 'Перенеси просроченное с тегом «Тираж» на сегодня, кроме того, что не помещается.' })
    await chat.idle()
    expect(outputs.map(s => JSON.parse(s))).toMatchObject([
      { count: 2, moveAll: { op: 'batch', action: 'move' } },
      { error: { code: 'VALIDATION', details: { blocked: [{ id: refs.blocked }], canMoveOthers: true } } },
      { entries: [{ id: refs.own, version: 2 }] },
    ])
    expect(outputs.join('')).not.toContain('Сверить контур')
    expect(outputs.join('')).not.toContain(refs.other!)
    expect((await readEntry(refs.other!, context())).entry).toMatchObject({ version: 1, startDate })
    const page = await chat.list({ chatId: request.chatId })
    expect(page.items.find(row => row.replyTo === request.id)).toMatchObject({ status: 'done', undo: 'available' })
  }
  finally { await chat.close() }
})
