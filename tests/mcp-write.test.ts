import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { connectAgent } from './mcp-http'
import { fakePush, phone } from './push-fixture'
import { withAdminHttp, type Client } from './users-http'

type Agent = Awaited<ReturnType<typeof connectAgent>>
type AgentResult = Awaited<ReturnType<Agent['call']>>

function value(result: AgentResult) {
  expect(result).toMatchObject({ status: 200, isError: false })
  return result.data
}

async function reject(agent: Agent, tool: string, args: unknown, code: string) {
  expect(await agent.call(tool, args), tool).toMatchObject({
    status: 200, isError: true, data: { code, message: expect.stringMatching(/\S/) },
  })
}

async function request(api: Client, route: string, input?: unknown) {
  const response = await api(route, input)
  expect(response.status, route).toBe(200)
  return response.json()
}

const section = (name: string) => ({ op: 'createSection', name, ref: 'section' })
const note = (title: string) => ({ op: 'create', area: 'notes', title, ref: 'note' })

async function openEvents(api: Client) {
  const response = await api('GET /events', undefined, {}, AbortSignal.timeout(10_000))
  expect(response.headers.get('content-type')).toContain('text/event-stream')
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  async function next() {
    while (!buffer.includes('\n\n')) {
      const { done, value } = await reader.read()
      if (done) throw new Error('Поток событий закрыт.')
      buffer += value
    }
    const boundary = buffer.indexOf('\n\n')
    const [event, data] = buffer.slice(0, boundary).split('\n')
    buffer = buffer.slice(boundary + 2)
    return { type: event!.slice(7), ...JSON.parse(data!.slice(6)) }
  }
  return { next, close: () => reader.cancel() }
}

it('возвращает квитанцию после потери ответа и отправляет SSE только при новой правке', () =>
  withAdminHttp(async admin => {
    const agent = await connectAgent(admin, 'write')
    const stream = await openEvents(agent.api)
    try {
      expect(await stream.next()).toEqual({ type: 'ready' })
      const title = 'Материалы для печати'
      const input = { commands: [section(title)], clientId: randomUUID() }
      const [lost, event] = await Promise.all([
        agent.request('tools/call', { name: 'applyPlan', arguments: input }),
        stream.next(),
      ])
      expect(lost.status).toBe(200)
      await lost.body!.cancel()
      expect(event).toEqual({ type: 'data_changed', change: { targets: ['catalog'] } })
      const { sections } = await request(agent.api, 'GET /catalog')
      const saved = sections.filter((item: { name: string }) => item.name === title)
      expect(saved).toHaveLength(1)

      const recovered = value(await agent.call('applyPlan', input))
      expect(recovered).toMatchObject({
        clientId: input.clientId, groupId: expect.stringMatching(/\S/), refs: { section: saved[0].id },
      })
      expect(value(await agent.call('applyPlan', input))).toEqual(recovered)

      const next = { commands: [note('Перечень эскизов')] }
      const created = value(await agent.call('changeEntries', next))
      expect(created).toMatchObject({ clientId: expect.stringMatching(/\S/) })
      // Следующая правка служит маркером в потоке с сохранением порядка событий.
      expect(await stream.next()).toEqual({ type: 'data_changed', change: { targets: ['notes'], entryIds: [created.refs.note] } })
      expect(value(await agent.call('changeEntries', { ...next, clientId: created.clientId }))).toEqual(created)
    }
    finally { await stream.close() }
  }))

it('изолирует clientId по ключу и разрешает отмену только для групп этого ключа', () =>
  withAdminHttp(async admin => {
    const first = await connectAgent(admin, 'write', 'Редактор')
    const second = await connectAgent(admin, 'write', 'Редактор')
    const clientId = randomUUID()
    const manual = await request(first.api, 'POST /plan', { clientId, commands: [section('Подборка вручную')] })
    const input = { clientId, commands: [section('Первый список')] }
    const a = value(await first.call('applyPlan', input))
    const b = value(await second.call('applyPlan', { clientId, commands: [section('Второй список')] }))
    expect(new Set([manual.groupId, a.groupId, b.groupId]).size).toBe(3)
    expect(value(await first.call('applyPlan', input))).toEqual(a)

    const undo = { groupId: a.groupId, clientId: randomUUID() }
    await reject(second, 'undo', undo, 'SCOPE_VIOLATION')
    await reject(first, 'undo', { groupId: manual.groupId }, 'SCOPE_VIOLATION')
    const undone = value(await first.call('undo', undo))
    expect(undone).toMatchObject({ clientId: undo.clientId, groupId: expect.stringMatching(/\S/) })
    expect(value(await first.call('undo', undo))).toEqual(undone)

    const { sections } = await request(first.api, 'GET /catalog')
    expect(sections).toContainEqual(expect.objectContaining({ id: b.refs.section, name: 'Второй список' }))
    expect(sections).toContainEqual(expect.objectContaining({ id: manual.refs.section, name: 'Подборка вручную' }))
    expect(sections).not.toContainEqual(expect.objectContaining({ id: a.refs.section }))
  }))

it('блокирует все инструменты записи у ключа чтения и старую квитанцию после понижения доступа', () =>
  withAdminHttp(async admin => {
    const writer = await connectAgent(admin, 'write', 'Редактор')
    const reader = await connectAgent(admin, 'read', 'Наблюдатель')
    const clientId = randomUUID()
    const input = { clientId, commands: [section('Альбом'),
      { op: 'createCollection', sectionId: '$section', name: 'Эскизы', ref: 'collection' }] }
    const { groupId, refs } = value(await writer.call('applyPlan', input))
    const query = { collectionId: refs.collection }
    const chart = { sectionId: refs.section, type: 'table', title: 'Список эскизов', query }
    const saved = await request(writer.api, 'POST /charts', { ...chart, clientId: randomUUID() })
    const chartId = saved.refs.chart
    const writes = {
      applyPlan: { commands: [section('Ещё один альбом')] },
      changeEntries: { commands: [note('Комментарий к эскизу')] },
      changeWidgets: { commands: [{
        op: 'create', sectionId: refs.section, title: 'Список', template: 'list', bindings: { data: { kind: 'query', query } },
      }] },
      saveNote: { title: 'Примечание', text: 'Хранить по дате' },
      saveChart: chart,
      removeChart: { chartId, expectedVersion: 1 },
      undo: { groupId },
    }
    for (const [tool, args] of Object.entries(writes)) await reject(reader, tool, { ...args, clientId }, 'READ_ONLY')
    expect((await writer.update({ access: 'read' })).status).toBe(200)
    await reject(writer, 'applyPlan', input, 'READ_ONLY')
    await reject(writer, 'undo', { groupId, clientId }, 'READ_ONLY')
    expect(value(await writer.call('describeCatalog', { sectionId: refs.section }))).toMatchObject({
      sections: [expect.objectContaining({ id: refs.section })],
    })
    expect((await admin.pool.query('select 1 from app.change_groups')).rowCount).toBe(2)
  }))

it('отклоняет параметры ответа чата и фото до применения правки', () =>
  withAdminHttp(async admin => {
    const agent = await connectAgent(admin, 'write')
    const reply = { text: 'Сохранил' }
    await reject(agent, 'applyPlan', { commands: [section('Галерея')], reply }, 'VALIDATION')
    await reject(agent, 'changeEntries', { commands: [note('Открытка')], reply }, 'VALIDATION')
    await reject(agent, 'changeEntries', { commands: [note('Открытка')], photos: true }, 'VALIDATION')
    await reject(agent, 'saveNote', { title: 'Направление', text: 'Хранить по дате', reply }, 'VALIDATION')
    expect((await admin.pool.query('select 1 from app.change_groups')).rowCount).toBe(0)
  }))

it('проверяет версии, удаляет вложенную запись вместе с папкой и отменяет удаление целиком', () =>
  withAdminHttp(async admin => {
    const agent = await connectAgent(admin, 'write')
    const { refs: { folder, note: id } } = value(await agent.call('changeEntries', { commands: [
      { op: 'create', area: 'notes', folder: true, ref: 'folder', title: 'Пробные листы' },
      { ...note('Разворот'), parentId: '$folder', body: 'Содержание' },
    ] }))
    await request(agent.api, 'POST /planner/entries', { clientId: randomUUID(), commands: [
      { op: 'update', id, expectedVersion: 1, body: 'Уточнённое содержание' },
    ] })
    const before = await request(agent.api, 'GET /planner/tree')
    await reject(agent, 'changeEntries', { commands: [
      note('Эта заметка не появится'), { op: 'update', id, expectedVersion: 1, title: 'Старый заголовок' },
    ] }, 'CONFLICT')
    expect(await request(agent.api, 'GET /planner/tree')).toEqual(before)
    const deleted = value(await agent.call('changeEntries', { commands: [{ op: 'delete', id: folder, expectedVersion: 1 }] }))
    expect((await request(agent.api, 'GET /planner/tree')).items).toEqual([])
    value(await agent.call('undo', { groupId: deleted.groupId }))
    expect((await request(agent.api, 'GET /planner/entries?id=' + id)).entry).toMatchObject({
      id, parentId: folder, title: 'Разворот', body: 'Уточнённое содержание',
    })
  }))

it('после правки агента проверяет напоминание на отдельном фоновом соединении', async () => {
  const device = phone()
  await withAdminHttp(async admin => {
    const agent = await connectAgent(admin, 'write')
    await request(agent.api, 'POST /push', device.input)
    await expect.poll(() => device.received.length).toBe(1)
    const title = 'Проверить тираж'
    const startAt = new Date(Date.now() + 500).toISOString()
    value(await agent.call('changeEntries', {
      commands: [{ op: 'create', area: 'planner', done: false, title, startAt, reminder: 'start' }],
    }))
    await expect.poll(() => device.received.at(-1)?.title, { timeout: 8000 }).toBe(title)
  }, fakePush(device))
})

it('завершает начатую транзакцию после отзыва ключа и отклоняет следующую правку', () =>
  withAdminHttp(async admin => {
    const agent = await connectAgent(admin, 'write')
    const { pool } = admin
    const lock = await pool.connect()
    const title = 'Начатая правка'
    let pending: ReturnType<Agent['call']> | undefined
    try {
      await lock.query('begin')
      await lock.query('select 1 from app.catalog_state for update')
      const { rows } = await lock.query<{ pid: number }>('select pg_backend_pid() as pid')
      pending = agent.call('applyPlan', { commands: [section(title)] })
      void pending.catch(() => undefined)
      await expect.poll(async () => (await pool.query(`
        select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'
          and query like '%catalog_state%' and $1 = any(pg_blocking_pids(pid))`, [rows[0]!.pid])).rowCount,
      { interval: 20, timeout: 1_500 }).toBe(1)
      expect((await agent.update({ revoke: true })).status).toBe(200)
    }
    finally {
      try { await lock.query('rollback') }
      finally { lock.release() }
    }
    const committed = value(await pending)
    expect((await agent.call('applyPlan', { commands: [section('После отзыва')] })).status).toBe(401)
    const { sections } = await request(agent.api, 'GET /catalog')
    expect(sections).toMatchObject([{ id: committed.refs.section, name: title }])
  }))

it('проверяет права ключа при назначении общего тега делу и при отмене', () =>
  withAdminHttp(async admin => {
    const owner = await connectAgent(admin, 'write')
    const other = await connectAgent(admin, 'write')
    const reader = await connectAgent(admin)
    const input = {
      clientId: randomUUID(),
      commands: [{ op: 'create', area: 'planner', title: 'Получить образец', done: false, addTags: ['Печать'], important: true }],
    }
    const saved = value(await owner.call('changeEntries', input))
    await reject(reader, 'changeEntries', input, 'READ_ONLY')
    const search = { area: 'planner', tag: 'печать' }
    expect(value(await reader.call('findEntries', search)).items).toMatchObject([{
      id: saved.entries[0].id, tags: ['Печать'], important: true,
    }])
    const undo = { groupId: saved.groupId }
    await reject(other, 'undo', undo, 'SCOPE_VIOLATION')
    value(await owner.call('undo', undo))
    expect(value(await reader.call('findEntries', search)).items).toEqual([])
    expect(await request(owner.api, 'GET /planner/tags')).toEqual([])
  }))

it('даёт агенту состав просроченных, оставляет отказ без изменений и защищает повтор и отмену пакета', () =>
  withAdminHttp(async admin => {
    const owner = await connectAgent(admin, 'write')
    const reader = await connectAgent(admin)
    const other = await connectAgent(admin, 'write')
    const startDate = '2021-08-02'
    const { refs } = value(await owner.call('changeEntries', { commands: [
      { op: 'create', title: 'Выставка', ref: 'parent', startDate },
      { op: 'create', title: 'Проверить стенд', ref: 'blocked', parentId: '$parent', done: false, startDate, addTags: ['План'] },
      { op: 'create', title: 'Уточнить адрес', ref: 'free', done: false, startDate, addTags: ['План'] },
    ] }))
    const search = { list: 'overdue', tag: 'план' }
    const before = value(await reader.call('findEntries', search))
    expect(before).toMatchObject({ count: 2, moveAll: { op: 'batch', action: 'move', overdue: { tag: 'план' } } })
    const blocked = await owner.call('changeEntries', { commands: [before.moveAll] })
    expect(blocked).toMatchObject({ isError: true, data: { code: 'VALIDATION', details: {
      blocked: [{ id: refs.blocked, title: 'Проверить стенд', reason: expect.stringContaining('Выставка') }], canMoveOthers: true,
    } } })
    expect(value(await reader.call('findEntries', search))).toEqual(before)
    const retry = { commands: [{ ...before.moveAll, except: [refs.blocked] }], clientId: randomUUID() }
    await reject(reader, 'changeEntries', retry, 'READ_ONLY')
    const moved = value(await owner.call('changeEntries', retry))
    expect(moved.entries).toEqual([{ id: refs.free, version: 2 }])
    expect(value(await owner.call('changeEntries', retry))).toEqual(moved)
    await reject(reader, 'changeEntries', retry, 'READ_ONLY')
    // У другого ключа собственное пространство clientId. Старая ревизия не должна выдать чужую квитанцию.
    await reject(other, 'changeEntries', retry, 'CONFLICT')
    await reject(other, 'undo', { groupId: moved.groupId }, 'SCOPE_VIOLATION')
    expect(value(await reader.call('findEntries', search)).count).toBe(1)
    value(await owner.call('undo', { groupId: moved.groupId }))
    expect(value(await reader.call('findEntries', search)).count).toBe(2)
  }))
