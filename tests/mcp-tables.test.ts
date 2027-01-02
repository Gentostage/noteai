import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { createAgentKey } from '../server/accounts/agent-keys'
import { digest } from '../server/accounts/auth'
import { applyPlan, describeCatalog } from '../server/engine'
import { mcpClient } from './mcp-http'
import { withAccounts } from './users-fixture'
import { createGuest, testSession, withHttp } from './users-http'

async function seed(agent: ReturnType<typeof mcpClient>, name: string) {
  const result = await agent.call('applyPlan', { commands: [
    { op: 'createSection', name, ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Эскизы', ref: 'table' },
    { op: 'addField', collectionId: '$table', name: 'Название', type: 'text', ref: 'title' },
    { op: 'addField', collectionId: '$table', name: 'Формат', type: 'choice', ref: 'format' },
    { op: 'addOption', fieldId: '$format', name: 'Квадрат', ref: 'square' },
  ] })
  expect(result).toMatchObject({ status: 200, isError: false })
  return result.data.refs as Record<'section' | 'table' | 'title' | 'format' | 'square', string>
}

it('через HTTP MCP меняет свои столбцы и цвета, защищает чужие ID и экранные настройки', () =>
  withAccounts(async (registry) => {
    const owner = await registry.setAdminPassword(randomUUID())
    const guest = await createGuest(registry, 'Студия')
    const guestSession = await testSession(registry, guest)
    const settings = { name: 'Редактор', access: 'write' }
    const writer = await createAgentKey(registry.pool, { user: owner, tokenHash: null, expiresAt: null }, settings)
    const foreign = await createAgentKey(registry.pool, { user: guest, tokenHash: digest(guestSession), expiresAt: null }, settings)
    await withHttp(registry, async (origin, _, instances) => {
      const agent = mcpClient(origin, writer.token)
      const guestAgent = mcpClient(origin, foreign.token)
      const own = await seed(agent, 'Альбом')
      const other = await seed(guestAgent, 'Коллажи')
      const { pool } = instances.get(owner.id)!
      const saved = {
        op: 'saveTableFilter', collectionId: own.table, name: 'Квадраты', groupBy: own.format,
        filter: [{ op: 'in', field: { fieldId: own.format }, values: [own.square] }],
      }
      await applyPlan([
        { op: 'setColumns', collectionId: own.table, expectedVersion: 1, columns: [{ fieldId: own.format, width: 220 }] },
        saved,
      ], { pool, clientId: randomUUID(), source: 'Тест MCP' })
      const { tableFilters: [view] = [] } = await describeCatalog({ pool })
      expect(view).toMatchObject({ name: saved.name, version: 1 })

      const listing = await agent.request('tools/list')
      expect(listing.status).toBe(200)
      const { result } = await listing.json()
      const advertised = JSON.stringify(result.tools.find((tool: { name: string }) => tool.name === 'applyPlan')?.inputSchema)
      expect(advertised).toContain('setColumns')
      expect(advertised).toContain('setOptionColor')
      expect(advertised).not.toMatch(/saveTableFilter|archiveTableFilter|convertField/)

      const edit = { op: 'setColumns', collectionId: own.table, expectedVersion: 2, columns: [{ fieldId: own.format, hidden: true }] }
      const color = { op: 'setOptionColor', optionId: own.square, expectedVersion: 1, color: 'purple' }
      expect(await agent.call('applyPlan', { commands: [edit, color] })).toMatchObject({ status: 200, isError: false })
      const checks = [
        { command: { op: 'convertField', sectionId: own.section, collectionId: own.table,
          fieldId: own.format, expectedVersion: 1, revision: '0'.repeat(64), type: 'text' }, code: 'VALIDATION' },
        { command: { ...edit, expectedVersion: 3, columns: [{ fieldId: other.format }] }, code: 'VALIDATION' },
        { command: { ...color, optionId: other.square }, code: 'NOT_FOUND' },
        { command: { ...edit, expectedVersion: 3, columns: [{ fieldId: own.format, width: 300 }] }, code: 'SCOPE_VIOLATION' },
        { command: { ...saved, filter: [{ ...saved.filter[0], field: { fieldId: other.format }, values: [other.square] }] }, code: 'SCOPE_VIOLATION' },
        { command: { op: 'archiveTableFilter', filterId: view!.id, expectedVersion: 1 }, code: 'SCOPE_VIOLATION' },
      ]
      for (const { command, code } of checks) {
        expect(await agent.call('applyPlan', { commands: [command] }), command.op)
          .toMatchObject({ status: 200, isError: true, data: { code } })
      }

      const { data: scoped } = await agent.call('describeCatalog', { sectionId: own.section })
      expect(scoped.collections.find((table: { id: string }) => table.id === own.table)).toMatchObject({
        version: 3, columns: [{ fieldId: own.title }, { fieldId: own.format, hidden: true }],
      })
      expect(scoped.collections[0].columns[1]).not.toHaveProperty('width')
      expect(scoped.options).toContainEqual(expect.objectContaining({ id: own.square, color: 'purple', version: 2 }))
      expect(scoped).not.toHaveProperty('tableFilters')
      const manual = await describeCatalog({ pool })
      expect(manual.collections.find(table => table.id === own.table)?.columns)
        .toContainEqual({ fieldId: own.format, hidden: true, width: 220 })
      expect(manual.tableFilters).toEqual([view])
      const { data: guestCatalog } = await guestAgent.call('describeCatalog', { sectionId: other.section })
      expect(guestCatalog.options).toContainEqual(expect.objectContaining({ id: other.square, color: 'orange', version: 1 }))
    })
  }))
