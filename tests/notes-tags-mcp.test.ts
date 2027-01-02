import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { connectAgent } from './mcp-http'
import { withAdminHttp } from './users-http'

it('агент читает и копирует тегированные заметки, удаляет общий тег с тремя счётчиками и отменяет только свою правку', () =>
  withAdminHttp(async (admin) => {
    const writer = await connectAgent(admin, 'write', 'Пишущий')
    const other = await connectAgent(admin, 'write', 'Другой')
    const reader = await connectAgent(admin, 'read', 'Читающий')
    const write = (...commands: unknown[]) => writer.call('changeEntries', { commands })
    const prepared = await write(
      { op: 'create', area: 'boards', folder: true, title: 'Пробный проект', ref: 'board' },
      { op: 'create', parentId: '$board', folder: true, title: 'Листы', ref: 'column' },
      { op: 'create', parentId: '$column', title: 'Проверить поля', addTags: ['Форма'] },
      { op: 'create', title: 'Подготовить лист', done: true, addTags: ['Форма'] },
      { op: 'create', area: 'notes', title: 'Размеры листа', ref: 'note', addTags: ['Форма'] },
    )
    expect(prepared.isError).toBe(false)
    const { refs } = prepared.data
    const find = () => reader.call('findEntries', { area: 'notes', tag: 'форма' })
    const readBoard = () => reader.call('readBoard', { id: refs.board })
    expect((await find()).data).toMatchObject({ items: [{ id: refs.note, tags: ['Форма'], version: 1 }] })
    expect((await reader.call('readEntry', { id: refs.note })).data).toMatchObject({ entry: { id: refs.note, tags: ['Форма'] } })
    const copy = { op: 'copy', id: refs.note, ref: 'copy' }
    expect((await reader.call('changeEntries', { commands: [copy] })).data.code).toBe('READ_ONLY')
    expect((await write(copy)).data.code).toBe('VALIDATION')
    expect((await write({ ...copy, expectedVersion: 3 })).data.code).toBe('CONFLICT')
    expect((await write({ op: 'setTemplate', id: refs.note, expectedVersion: 1, template: true })).data.code).toBe('VALIDATION')
    const request = { commands: [{ ...copy, expectedVersion: 1 }], clientId: randomUUID() }
    const first = await writer.call('changeEntries', request)
    expect(first.isError).toBe(false)
    expect((await writer.call('changeEntries', request)).data).toEqual(first.data)
    expect((await reader.call('readEntry', { id: first.data.refs.copy })).data).toMatchObject({
      entry: { title: 'Размеры листа, копия', tags: ['Форма'], version: 1 },
    })
    expect((await readBoard()).data.tags).toMatchObject([{ cardCount: 1, taskCount: 1, noteCount: 2 }])
    expect((await other.call('undo', { groupId: first.data.groupId })).data.code).toBe('SCOPE_VIOLATION')
    expect((await writer.call('undo', { groupId: first.data.groupId })).isError).toBe(false)
    const [tag] = (await readBoard()).data.tags
    expect(tag).toMatchObject({ cardCount: 1, taskCount: 1, noteCount: 1 })
    const remove = { op: 'deleteTag', id: tag.id, expectedVersion: tag.version, expectedCardCount: 1, expectedTaskCount: 1 }
    expect((await write(remove)).data.code).toBe('CONFLICT')
    expect((await write({ ...remove, expectedNoteCount: 2 })).data.code).toBe('CONFLICT')
    const removed = await write({ ...remove, expectedNoteCount: 1 })
    expect(removed.isError).toBe(false)
    expect((await find()).data.items).toEqual([])
    expect((await writer.call('undo', { groupId: removed.data.groupId })).isError).toBe(false)
    expect((await find()).data.items).toMatchObject([{ id: refs.note, tags: ['Форма'], version: 1 }])
  }))
