import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { expect, it } from 'vitest'
import { callTool, isWriteTool, specs } from '../server/assistant/tools'

const context = {
  pool: {} as Pool, clientId: 'recipe', source: 'Прочитай механику отметок', now: new Date(),
  scope: { chatId: randomUUID(), sectionId: randomUUID() },
}

it('отдаёт механику отметок без тематического рецепта', async () => {
  const { result, changed } = await callTool({
    id: 'recipe', name: 'readRecipe', arguments: JSON.stringify({ mechanics: 'tracking' }),
  }, context)
  const { guide } = result as { guide: string }
  expect(changed).toBe(false)
  expect(result).not.toHaveProperty('recipe')
  expect(guide).toContain("op:'trackValue'")
  expect(guide).toContain("op:'markValue'")
  expect(guide).toContain("op:'asTransfer'")
})

it('различает запись и чтение по конфигурации инструментов', () => {
  expect(isWriteTool('applyPlan')).toBe(true)
  expect(isWriteTool('undo')).toBe(true)
  expect(isWriteTool('readRecipe')).toBe(false)
  expect(isWriteTool('runQuery')).toBe(false)
})

it('показывает новые команды модели и проверяет полную схему отметки', async () => {
  const applyPlan = JSON.stringify(specs.find(({ name }) => name === 'applyPlan')?.parameters)
  for (const op of ['trackValue', 'markValue', 'asTransfer', 'excludeFromTotals']) {
    expect(applyPlan).toContain(`"${op}"`)
  }
  await expect(callTool({
    id: 'mark', name: 'applyPlan', arguments: JSON.stringify({
      commands: [{ op: 'markValue', fieldId: randomUUID(), recordId: randomUUID(), value: '12', at: 'сегодня' }],
    }),
  }, context)).rejects.toMatchObject({ code: 'VALIDATION' })
})
