import { randomUUID } from 'node:crypto'
import { mkdir, truncate, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { filesDirectory } from '../server/files/storage'
import { connectAgent } from './mcp-http'
import { withAccounts } from './users-fixture'
import { createGuest, testSession, withAdminHttp, withHttp, type AdminHttp } from './users-http'

async function commands(admin: AdminHttp) {
  const agent = await connectAgent(admin, 'write')
  return async (name: string, args: unknown) => {
    const result = await agent.call(name, args)
    expect(result, name).toMatchObject({ status: 200, isError: false })
    return result.data
  }
}

it('считает записи и читает то же число в обзоре через общие команды', () =>
  withAdminHttp(async admin => {
    const call = await commands(admin)
    const { refs } = await call('applyPlan', { commands: [
      { op: 'createSection', name: 'Формы', ref: 's' },
      { op: 'createCollection', sectionId: '$s', name: 'Проба', ref: 'c' },
      { op: 'addField', collectionId: '$c', name: 'Высота', type: 'decimal', unit: 'см', ref: 'h' },
      { op: 'createRecord', collectionId: '$c', ref: 'record', values: { $h: '1.7' } },
      { op: 'createRecord', collectionId: '$c', values: { $h: '2.1' } },
    ] })
    const query = { collectionId: refs.c, aggregates: [{ key: 'total', op: 'sum', field: { fieldId: refs.h } }] }
    const writer = await connectAgent(admin, 'write')
    const remove = { op: 'deleteRecord', collectionId: refs.c, recordId: refs.record }
    expect((await writer.call('applyPlan', { commands: [remove] })).data.code).toBe('VALIDATION')
    expect((await writer.call('applyPlan', { commands: [{ ...remove, expectedVersion: 5 }] })).data.code).toBe('CONFLICT')
    const reader = await connectAgent(admin)
    expect((await reader.call('runQuery', query)).data.rows).toEqual([{ total: '3.8' }])
    const sectionId = refs.s
    await call('changeWidgets', { commands: [{
      op: 'create', template: 'number', title: 'Итого', sectionId, bindings: { value: { kind: 'query', query, key: 'total' } },
    }] })
    const { widgets } = (await reader.call('describeWidgets', { sectionId, values: true })).data
    expect(widgets).toContainEqual(expect.objectContaining({
      title: 'Итого', values: { value: { type: 'decimal', value: '3.8', unit: 'см' } },
    }))
  }))

it('возвращает квитанцию дополнения памяти даже после удаления записи', () =>
  withAdminHttp(async admin => {
    const call = await commands(admin)
    const note = await call('saveNote', { title: 'Размер', text: 'Образец' })
    const edit = { id: note.id, expectedVersion: note.version, append: 'По высоте', clientId: randomUUID() }
    const saved = await call('saveNote', edit)
    expect((await call('readNote', { id: note.id })).text).toBe('Образец\nПо высоте')
    await call('saveNote', { id: note.id, expectedVersion: saved.version, remove: true })
    expect(await call('saveNote', edit)).toEqual(saved)
    expect((await call('searchNotes', {})).items).toHaveLength(0)
  }))

it('даёт агенту версии для правок тегов, переноса, сортировки и архива колонки', () =>
  withAdminHttp(async admin => {
    const call = await commands(admin)
    const change = (...commands: unknown[]) => call('changeEntries', { commands })
    const { refs } = await change(
      { op: 'create', area: 'boards', title: 'Эскизы', ref: 'a', folder: true },
      { op: 'create', parentId: '$a', title: 'Выбор', ref: 'one', folder: true },
      { op: 'create', parentId: '$one', title: 'Альбом', ref: 'card', addTags: ['Край'] },
      { op: 'create', area: 'boards', title: 'Отбор', ref: 'b', folder: true },
      { op: 'create', parentId: '$b', title: 'Печать', ref: 'two', folder: true },
      { op: 'create', parentId: '$two', title: 'Бумага' },
    )
    const board = () => call('readBoard', { id: refs.b })
    const { tags: [tag] } = await board()
    expect(tag).toMatchObject({ version: 1, cardCount: 1, name: 'Край' })
    await change(
      { op: 'updateTag', id: tag.id, expectedVersion: tag.version, name: 'Размер' },
      { op: 'moveToBoard', id: refs.card, boardId: refs.b, expectedVersion: 1 },
    )
    const { columns: [column], tags: [updated] } = await board()
    expect(column).toMatchObject({ id: refs.two, cardCount: 2, shelvedCount: 0 })
    expect(updated).toMatchObject({ name: 'Размер', version: 2 })
    await change(
      { op: 'deleteTag', id: updated.id, expectedVersion: updated.version, expectedCardCount: updated.cardCount, expectedTaskCount: updated.taskCount },
      { op: 'sortColumn', by: 'title', id: column.id, expectedVersion: column.version },
    )
    const { columns: [active] } = await board()
    await change({ op: 'shelveColumn', id: active.id, expectedVersion: active.version, expectedCardCount: active.cardCount })
    const archived = await board()
    expect(archived).toMatchObject({ tags: [], columns: [{ cardCount: 0, shelvedCount: 2 }] })
    const writer = await connectAgent(admin, 'write')
    const remove = (args: object) => writer.call('changeEntries', { commands: [{ op: 'delete', id: refs.two, ...args }] })
    const expectedVersion = archived.columns[0].version
    expect((await remove({ expectedCardCount: 2 })).data.code).toBe('VALIDATION')
    expect((await remove({ expectedVersion })).data.code).toBe('VALIDATION')
    expect((await remove({ expectedVersion, expectedCardCount: 0 })).data.code).toBe('CONFLICT')
    await change({ op: 'create', parentId: refs.two, title: 'Второй образец' })
    expect((await remove({ expectedVersion, expectedCardCount: 2 })).data.code).toBe('CONFLICT')
    expect((await remove({ expectedVersion, expectedCardCount: 3 })).isError).toBe(false)
  }))

it('при сбое журнала обращений сохраняет правку и возможность её повторить', () =>
  withAdminHttp(async admin => {
    const call = await commands(admin)
    const edit = { commands: [{ op: 'createSection', name: 'Буклеты' }], clientId: randomUUID() }
    const lock = await admin.pool.connect()
    await lock.query('begin')
    await lock.query('lock app.agent_calls in access exclusive mode')
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    let result
    try {
      result = await call('applyPlan', edit)
      expect(log).toHaveBeenCalledWith(expect.stringContaining('журнал обращений агента'))
      expect(JSON.stringify(log.mock.calls)).not.toContain('Буклеты')
    }
    finally {
      log.mockRestore()
      await lock.query('rollback')
      lock.release()
    }
    expect(await call('applyPlan', edit)).toEqual(result)
    expect((await call('describeCatalog', {})).sections).toHaveLength(1)
    expect((await admin.pool.query('select group_id from app.agent_calls where tool = $1', ['applyPlan'])).rows)
      .toEqual([{ group_id: result.groupId }])
  }))

it('повторяет результат пустого плана, не перезаписывая новую настройку', () =>
  withAdminHttp(async admin => {
    const agent = await connectAgent(admin, 'write')
    const { data: { refs: { s: sectionId } } } = await agent.call('applyPlan', { commands: [
      { op: 'createSection', name: 'Инструменты', ref: 's' },
    ] })
    const command = { op: 'setSectionHome', sectionId, expectedVersion: 1, hidden: false }
    const input = { commands: [command], clientId: randomUUID() }
    const noop = await agent.call('applyPlan', input)
    expect(noop).toMatchObject({ isError: false, data: { groupId: '' } })
    const manual = await agent.api('POST /plan', { clientId: randomUUID(), commands: [{ ...command, hidden: true }] })
    expect(manual.status).toBe(200)
    expect((await agent.call('applyPlan', input)).data).toEqual(noop.data)
    expect((await agent.call('describeCatalog')).data.sections).toMatchObject([{ id: sectionId, hiddenOnHome: true }])
  }))

it('при отмене создания раздела защищает добавленную другим ключом память', () =>
  withAdminHttp(async admin => {
    const agent = await connectAgent(admin, 'write')
    const other = await connectAgent(admin, 'write')
    const { data: { refs: { s: id }, groupId: newGroup } } = await agent.call('applyPlan', { commands: [
      { op: 'createSection', name: 'Палитра', ref: 's' },
      { op: 'rememberRule', sectionId: '$s', title: 'Номер', text: 'По каталогу' },
    ] })
    expect(newGroup).toBeTruthy()
    const memory = await other.call('saveNote', { sectionId: id, title: 'Размер', text: 'По высоте' })
    expect(memory.isError).toBe(false)
    expect((await agent.call('undo', { groupId: newGroup })).data.code).toBe('CONFLICT')
    expect((await agent.api('POST /undo', { groupId: newGroup, clientId: randomUUID() })).status).toBe(409)
    expect((await other.call('readNote', { id: memory.data.id })).data.text).toBe('По высоте')
  }))

it('при исчерпании квоты разрешает только повтор подтверждённой правки', () =>
  withAccounts(async registry => {
    await registry.setAdminPassword(randomUUID())
    const user = await createGuest(registry, 'Студия')
    const cookie = await testSession(registry, user)
    await withHttp(registry, async (origin, _, instances) => {
      const agent = await connectAgent({ origin, cookie }, 'write')
      const input = { commands: [{ op: 'createSection', name: 'Бумага' }], clientId: randomUUID() }
      const result = await agent.call('applyPlan', input)
      expect(result.isError).toBe(false)
      const dir = filesDirectory(instances.get(user.id)!.pool)
      await mkdir(dir, { recursive: true })
      const file = join(dir, randomUUID())
      await writeFile(file, '')
      await truncate(file, 64 * 1024 * 1024)
      await registry.pool.query('update accounts set quota_mb=1 where id=$1', [user.id])
      expect((await agent.call('applyPlan', input)).data).toEqual(result.data)
      expect((await agent.call('applyPlan', { commands: [{ op: 'createSection', name: 'Картон' }] })).data.code).toBe('QUOTA')
    })
  }))

it('при остановке ждёт принятую правку и запись обращения, новые вызовы не начинает', () =>
  withAccounts(async registry => {
    const owner = await registry.setAdminPassword(randomUUID())
    const cookie = await testSession(registry, owner)
    await withHttp(registry, async (origin, api, instances) => {
      const agent = await connectAgent({ origin, cookie }, 'write')
      expect((await agent.call('describeCatalog')).status).toBe(200)
      const { pool } = instances.get(owner.id)!
      const lock = await pool.connect()
      try {
        await lock.query('begin')
        await lock.query('select 1 from app.catalog_state for update')
        const pending = agent.call('applyPlan', { commands: [{ op: 'createSection', name: 'Стенд' }] })
        await expect.poll(async () => (await lock.query(`
          select 1 from pg_stat_activity where datname = current_database()
          and pg_backend_pid() = any(pg_blocking_pids(pid))`)).rowCount, { interval: 20, timeout: 1500 }).toBe(1)
        api.beginShutdown()
        expect((await agent.call('describeCatalog')).status).toBe(503)
        await lock.query('rollback')
        const result = await pending
        expect(result.isError).toBe(false)
        expect((await lock.query('select key_id from app.agent_calls where group_id = $1', [result.data.groupId])).rows)
          .toEqual([{ key_id: agent.key.id }])
      }
      finally {
        await lock.query('rollback')
        lock.release()
      }
    })
  }))
