import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { createChat, type Chat } from '../server/assistant/chat'
import { instructions, photoInstructions } from '../server/assistant/prompt'
import type { ModelInput } from '../server/assistant/provider'
import { areaSpecs } from '../server/assistant/tools'
import { applyPlan, describeCatalog } from '../server/engine'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const inputs: ModelInput[] = []
let chat: Chat
beforeAll(() => {
  chat = createChat({ pool, timeZone: 'Europe/Moscow', provider: { start(input) {
    inputs.push(input)
    return { step: async () => ({ calls: [], reply: { kind: 'answer', text: 'Понятно.' } }) }
  } } })
})
afterAll(async () => { await chat.close() })

it('каждый чат получает инструкцию и инструменты своей области', async () => {
  const { refs } = await applyPlan([{ op: 'createSection', name: 'Сад', ref: 's' }], { pool, clientId: randomUUID(), source: 'Тест' })
  const { planner, notes } = await describeCatalog({ pool })
  const areas = [['home', null], ['section', refs.s!], ['planner', planner!.id], ['notes', notes!.id]] as const
  for (const [area, sectionId] of areas) {
    await chat.send({ clientId: randomUUID(), text: 'Проверка', sectionId })
    await chat.idle()
    const input = inputs.at(-1)!
    expect(input.instructions).toBe(instructions[area])
    expect(input.tools).toEqual(areaSpecs[area])
  }
  expect(new Set(inputs.map(input => input.instructions)).size).toBe(4)
})

it('запреты и возможности одной области не попадают в другую', () => {
  const all = (area: keyof typeof instructions) => instructions[area] + photoInstructions[area]
  expect(all('home')).toContain('запрещены даже по настоянию')
  for (const area of ['section', 'planner', 'notes'] as const) {
    expect(all(area)).not.toMatch(/запрещены даже по настоянию|confirmProposal|moveHome|setSectionHome/)
  }
  expect(all('section')).toContain('сразу пиши в его таблицы через applyPlan')
  for (const area of ['planner', 'notes'] as const) expect(all(area)).not.toMatch(/applyPlan|runQuery|setEvent/)
  expect(all('planner')).toMatch(/quick:true.*reminder:start/s)
  expect(all('planner')).not.toContain('folder:true')
  expect(all('notes')).toContain('folder:true')
  expect(all('notes')).not.toMatch(/quick:true|reminder|startAt/)
})

it('инструкция называет только доступные в этой области инструменты', () => {
  const names = areaSpecs.home.map(tool => tool.name)
  for (const area of ['home', 'section', 'planner', 'notes'] as const) {
    const allowed = new Set(areaSpecs[area].map(tool => tool.name))
    for (const name of names) {
      if (!allowed.has(name)) expect(instructions[area] + photoInstructions[area]).not.toMatch(new RegExp(`\\b${name}\\b`))
    }
  }
})
