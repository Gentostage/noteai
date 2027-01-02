import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { buffer } from 'node:stream/consumers'
import { eq, sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import { afterEach, expect, it, vi } from 'vitest'
import { db } from '../server/db'
import {
  changeGroups, chats, credentials, entries, entryLinks, files, messageFiles, messages, modelRequests, photoPlans, rules, sessions, sidebarGroups, transcriptions,
} from '../server/db/schema'
import { applyPlan, changeEntries, changeWidgets, readReminders, respondToReminders, runQuery } from '../server/engine'
import { prepareExport } from '../server/export'
import { Staging } from '../server/export/staging'
import { saveFile } from '../server/files'
import { localFiles } from '../server/files/storage'
import { recordAgentCall } from '../server/mcp/calls'
import { unpack } from './export-archive'
import { withTemporaryDatabase } from './temp-db'

const timeZone = 'Asia/Tokyo'
const context = (pool: Pool) => ({ pool, timeZone, source: 'Служебное название правки', clientId: randomUUID() })
const settings = (pool: Pool) => ({ pool, timeZone, currency: 'CAD' })

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

async function capture(pool: Pool) {
  const zip = await prepareExport(settings(pool), new AbortController().signal)
  try {
    const bytes = await buffer(zip.stream)
    const files = unpack(bytes)
    const json = files.get('noteai.json')!.toString()
    return { files, json, data: JSON.parse(json), bytes }
  }
  finally { await zip.dispose() }
}

it('на пустой базе выдаёт читаемый архив и учитывает каждую системную таблицу', () => withTemporaryDatabase(async (pool) => {
  const { files, data } = await capture(pool)
  expect([...files.keys()].sort()).toEqual([
    'Заметки/', 'Ежедневник/', 'Доски/', 'Таблицы/', 'Файлы/', 'Ежедневник/Быстрые заметки.md', 'noteai.json',
  ].sort())
  expect(data).toMatchObject({
    formatVersion: 8, timeZone, currency: 'CAD', entries: [], collections: [], fields: [], records: [], edges: [], tags: [], tableFilters: [],
    messages: [], goals: [], widgets: [], files: [], missingFiles: [],
  })
  expect(new Date(data.exportedAt).toISOString()).toBe(data.exportedAt)
  expect(data.sections).toEqual(expect.arrayContaining([
    expect.objectContaining({ builtin: 'notes', path: 'Заметки/' }),
    expect.objectContaining({ builtin: 'planner', path: 'Ежедневник/' }),
    expect.objectContaining({ builtin: 'boards', path: 'Доски/' }),
  ]))
  const included = {
    catalog_state: 'schemaVersion', sidebar_groups: 'sidebarGroups', sections: 'sections', collections: 'collections',
    fields: 'fields', options: 'options', tags: 'tags', relations: 'relations', goals: 'goals', goal_targets: 'goalTargets',
    table_filters: 'tableFilters',
    widgets: 'widgets', widget_templates: 'widgetTemplates', notes: 'memory', entries: 'entries', entry_links: 'entryLinks',
    entry_reminders: 'reminders',
    message_files: 'messageFiles', photo_plans: 'photoPlans',
    files: 'files', chats: 'chats', messages: 'messages', rule_suggestions: 'ruleSuggestions', proposal_deliveries: 'forwardedMessages',
  }
  const excluded = [
    'credentials', 'sessions', 'model_requests', 'transcriptions', 'restorations', // доступ, тарификация и локальные копии
    'journal', 'change_groups', 'note_edit_requests', 'legacy_note_folders', // история, квитанции и совместимость отмены
    'agent_calls', // служебный журнал обращений
  ]
  const { rows } = await pool.query<{ tablename: string }>("select tablename from pg_tables where schemaname = 'app'")
  expect(rows.map(r => r.tablename).sort()).toEqual([...Object.keys(included), ...excluded].sort())
  expect(Object.keys(data).sort()).toEqual([
    ...Object.values(included), 'formatVersion', 'timeZone', 'currency', 'exportedAt', 'records', 'computed', 'edges', 'missingFiles', 'dismissedOverviews',
  ].sort())
}))

it('выгружает настройку и ответы только на действующие сроки, без удалённых записей и старых отсрочек', () => withTemporaryDatabase(async (pool) => {
  const at = { ...context(pool), now: new Date('2031-02-10T07:00Z') }
  const { refs } = await changeEntries(['Сбор', 'Выезд', 'Встреча', 'Показ'].map((title, i) => ({
    op: 'create', title, ref: 'a' + i, startAt: '2031-02-10T07:30Z', reminder: '1h',
  })), { ...at, now: new Date('2031-02-10T06:00Z') })
  const { items } = await readReminders(at)
  const keys = (id: string) => items.find(entry => entry.id === id)!.clientId
  await respondToReminders({ action: '1h', clientIds: [keys(refs.a0!), keys(refs.a1!), keys(refs.a2!)] }, at)
  await respondToReminders({ action: 'dismiss', clientIds: [keys(refs.a3!)] }, at)
  await changeEntries([{ op: 'delete', id: refs.a1 }, { op: 'update', id: refs.a2, reminder: 'off' }], context(pool))
  const { files, data } = await capture(pool)
  expect(data.entries.map((entry: { reminder: string }) => entry.reminder)).toEqual(['1h', 'off', '1h'])
  expect(Date.parse(data.entries[0].reminderSetAt)).toBe(Date.parse('2031-02-10T06:00Z'))
  expect(data.reminders).toHaveLength(2)
  expect(data.reminders).toContainEqual({ entryId: refs.a0, handledAt: expect.any(String), snoozedUntil: expect.any(String) })
  expect(data.reminders).toContainEqual({ entryId: refs.a3, handledAt: expect.any(String), snoozedUntil: null })
  expect(files.get('Ежедневник/Сбор.md')?.toString()).toContain('reminder: "1h"')
}))

it('сохраняет заметки дословно, дерево и пути по ID, шапки и архив быстрых записей. Учитывает отсутствующее вложение', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'export-test-files-'))
  vi.stubEnv('NOTEAI_FILES_DIR', dir)
  try {
    await withTemporaryDatabase(async (pool) => {
      const storage = localFiles()
      const content = Buffer.from([0, 3, 10, 128, 224, 255])
      const put = (name: string) => saveFile(pool, storage, randomUUID(), name, Readable.from([content]), new AbortController().signal)
      const file = await put('Образец.bin')
      const lost = await put('Нету.txt')
      await storage.remove(lost.id)
      const folder = randomUUID()
      const inner = randomUUID()
      const note = randomUUID()
      const task = randomUUID()
      const long = randomUUID()
      const child = randomUUID()
      const archived = randomUUID()
      const gone = randomUUID()
      const body = '\uFEFF---\r\nсвойство: 7\r\n---\r\n\r\n[[Встреча|текст]]  \r\n![[Образец.bin]]\n 🖌 '
      const database = db(pool)
      await database.insert(entries).values([
        { area: 'notes', folder: true, id: folder, title: 'CON' },
        { area: 'notes', folder: true, id: inner, parentId: folder, title: 'Серия.' },
        { area: 'notes', folder: true, title: 'Пусто' },
        { area: 'notes', id: note, title: 'Лист?', parentId: inner, body },
        { area: 'notes', title: 'лист*', parentId: inner, body: 'Второй' },
        { area: 'notes', title: 'А'.repeat(300), id: long, body: 'ю'.repeat(100000) },
        { id: task, title: 'Встреча', startAt: '2028-07-12T19:20:00Z', done: false, body: '---\nтип: план\n---\nТекст' },
        { id: child, parentId: task, title: 'Темы', startDate: '2028-07-13', done: true, doneAt: '2028-07-13T04:00:00Z' },
        { title: 'Быстрые заметки', body: 'Отдельный материал' },
        { body: 'Первая\nВторая', checkedLines: [1], expiresAt: sql`now() + interval '1 day'` },
        { id: archived, body: 'Только из архива', expiresAt: sql`now() - interval '1 day'` },
        { body: 'Уже истекло', expiresAt: sql`now() - interval '33 days'` },
        { id: gone, title: 'Скрытый текст', archived: true },
      ])
      await database.insert(entryLinks).values([
        { sourceId: note, targetId: task, at: body.indexOf('[[') },
        { sourceId: gone, targetId: task, at: 1 },
      ])
      const { files, data, json } = await capture(pool)
      const byId = (id: string) => data.entries.find((r: { id: string }) => r.id === id)
      const path = 'Заметки/_CON/Серия/Лист_.md'
      expect(byId(note)).toMatchObject({ body, parentId: inner, path })
      expect(files.get(path)).toEqual(Buffer.from(body))
      expect(files.get('Заметки/_CON/Серия/лист_ (2).md')?.toString()).toBe('Второй')
      expect(files.has(byId(inner).path)).toBe(true)
      expect(files.has('Заметки/Пусто/')).toBe(true)
      expect(files.get(byId(long).path)?.toString()).toBe('ю'.repeat(100000))
      expect(byId(long).title).toHaveLength(300)
      expect(byId(long).path.length).toBeLessThan(260)
      expect(data.entryLinks).toEqual([{ sourceId: note, targetId: task, at: body.indexOf('[['), headingAt: null }])
      expect(files.get('Ежедневник/Встреча.md')?.toString()).toBe(
        '---\nstartAt: "2028-07-13T04:20:00+09:00"\ndone: false\nтип: план\n---\nТекст')
      expect(files.get('Ежедневник/Встреча/Темы.md')?.toString()).toContain('done: true')
      expect(byId(child).path).toBe('Ежедневник/Встреча/Темы.md')
      expect(files.get('Ежедневник/Быстрые заметки.md')?.toString()).toBe('- [ ] Первая\n- [x] Вторая')
      expect(files.get('Ежедневник/Быстрые заметки (2).md')?.toString()).toBe('Отдельный материал')
      expect(byId(archived)).toMatchObject({ path: null, body: 'Только из архива' })
      expect(json).not.toContain('Уже истекло')
      expect(json).not.toContain(gone)
      expect(json).not.toContain('Скрытый текст')
      expect(data.files).toContainEqual(expect.objectContaining({
        id: file.id, name: file.name, size: content.length, sha256: createHash('sha256').update(content).digest('hex'),
        path: 'Файлы/Образец.bin',
      }))
      expect(files.get('Файлы/Образец.bin')).toEqual(content)
      expect(files.has('Файлы/Нету.txt')).toBe(false)
      expect(data.missingFiles).toEqual([{ id: lost.id, name: 'Нету.txt' }])
      expect(data.files).toContainEqual(expect.objectContaining({ id: lost.id, path: null }))
    })
  }
  finally { await rm(dir, { recursive: true, force: true }) }
})

it('по JSON связывает строки и воспроизводит расчёт без базы. CSV содержит подписи, числа и готовую формулу', () =>
  withTemporaryDatabase(async (pool) => {
    const source = '=Текст; "кавычки"\r\nвторая строка'
    const cost = { amount: '-9876543210123456789.0070', currency: 'CAD' }
    const { refs: r } = await applyPlan([
      { op: 'createSection', name: 'Лаборатория', ref: 's' },
      { op: 'createCollection', sectionId: '$s', name: 'Стенды', ref: 'origins' },
      { op: 'addField', collectionId: '$origins', type: 'text', name: 'Название', ref: 'title' },
      { op: 'setTitleField', collectionId: '$origins', fieldId: '$title' },
      { op: 'addField', collectionId: '$origins', type: 'decimal', name: 'Поправка', ref: 'bias' },
      { op: 'createRecord', collectionId: '$origins', values: { $title: '+Север', $bias: '0.75' }, ref: 'point' },
      { op: 'createCollection', sectionId: '$s', name: 'Замеры', ref: 'samples' },
      { op: 'addField', collectionId: '$samples', type: 'link', name: 'Стенд', targetCollectionId: '$origins', ref: 'pointId' },
      { op: 'addField', collectionId: '$samples', type: 'choice', name: 'Цвет', ref: 'color' },
      { op: 'addOption', fieldId: '$color', name: '@Красный', ref: 'red' },
      { op: 'addField', collectionId: '$samples', type: 'text', name: 'Текст', ref: 'text' },
      { op: 'addField', collectionId: '$samples', type: 'text', name: 'Прежний код', ref: 'old' },
      { op: 'addField', collectionId: '$samples', type: 'decimal', name: 'Величина', ref: 'amount' },
      { op: 'addField', collectionId: '$samples', type: 'money', name: 'Материал', ref: 'cost' },
      { op: 'addField', collectionId: '$samples', type: 'date', name: 'Дата', ref: 'day' },
      { op: 'setEvent', collectionId: '$samples', event: { dateFieldId: '$day', valueFieldId: '$amount' } },
      { op: 'setFormula', collectionId: '$samples', ref: 'corrected', name: 'Результат', formula: {
        op: 'add', left: { op: 'field', fieldId: '$amount' }, right: { op: 'field', fieldId: '$bias', via: '$pointId' },
      } },
      { op: 'createRecord', collectionId: '$samples', values: {
        $pointId: '$point', $color: '$red', $text: source, $old: '-метка', $cost: cost, $amount: '-1.25', $day: '2034-05-04',
      }, ref: 'sample' },
      { op: 'createRecord', collectionId: '$samples', values: { $text: 'Стереть' }, ref: 'erased' },
      { op: 'createRelation', sourceCollectionId: '$origins', targetCollectionId: '$samples', name: 'Связки', ref: 'pair' },
      { op: 'linkRecords', relationId: '$pair', sourceId: '$point', targetId: '$sample' },
      { op: 'createCollection', sectionId: '$s', name: 'История', ref: 'oldTable' },
      { op: 'addField', collectionId: '$oldTable', type: 'integer', name: 'Архив', ref: 'oldNumber' },
      { op: 'createRecord', collectionId: '$oldTable', values: { $oldNumber: -42 }, ref: 'oldRow' },
    ], context(pool))
    const { refs: { goal } } = await applyPlan([
      { op: 'deleteRecord', collectionId: r.samples, recordId: r.erased, expectedVersion: 1 },
      { op: 'archiveField', fieldId: r.old },
      { op: 'archiveCollection', collectionId: r.oldTable },
      { op: 'createGoal', name: 'Образцы', period: 'week', direction: 'atLeast', target: '7',
        query: { collectionId: r.samples, aggregate: 'count' }, ref: 'goal' },
    ], context(pool))
    await changeWidgets([{
      op: 'create', sectionId: r.s, title: 'С поправкой', template: 'number',
      bindings: { value: { kind: 'record', collectionId: r.samples, recordId: r.sample, fieldId: r.corrected } },
    }], context(pool))

    const { files, data, json } = await capture(pool)
    expect(json).not.toContain('Стереть')
    expect(json).not.toContain(r.erased)
    expect(data.collections).toContainEqual(expect.objectContaining({ id: r.oldTable, archived: true, path: null }))
    expect(files.has('Таблицы/Лаборатория/История.csv')).toBe(false)
    expect(data.records).toContainEqual(expect.objectContaining({ id: r.oldRow, values: { [r.oldNumber!]: -42 } }))
    expect(data.fields).toContainEqual(expect.objectContaining({ id: r.old, archived: true }))
    expect(data.goals).toMatchObject([{ id: goal, query: { collectionId: r.samples }, period: 'week' }])
    expect(data.goalTargets).toMatchObject([{ goalId: goal, amount: '7' }])
    expect(data.widgets).toContainEqual(expect.objectContaining({
      title: 'С поправкой', bindings: { value: expect.objectContaining({ recordId: r.sample, fieldId: r.corrected }) },
    }))
    const path = 'Таблицы/Лаборатория/Замеры.csv'
    expect(data.collections).toContainEqual(expect.objectContaining({
      id: r.samples, path, event: expect.objectContaining({ valueFieldId: r.amount, dateFieldId: r.day }),
    }))
    const text = files.get(path)!.toString()
    expect(text).toContain('\uFEFFID;Стенд;Стенд (ID);Цвет;Цвет (ID);Текст;Величина;Материал;Материал (валюта);Дата;Результат\r\n')
    expect(text).toContain(`${r.sample};'+Север;${r.point};'@Красный;${r.red};"'=Текст; ""кавычки""\r\nвторая строка";-1,25;-9876543210123456789,0070;CAD;2034-05-04;-0,5\r\n`)
    expect(text).not.toContain('-метка')

    // Дальше только noteai.json. Не обращаемся к refs даже для поиска столбцов.
    type Row = { id: string, collectionId: string, values: Record<string, string> }
    const samples = data.collections.find((c: { name: string }) => c.name === 'Замеры')
    const sample = data.records.find((row: Row) => row.collectionId === samples.id) as Row
    const field = (name: string) => data.fields.find((f: { name: string }) => f.name === name)
    const formula = field('Результат').computed
    const linked = data.records.find((row: Row) => row.id === sample.values[formula.right.via]) as Row
    const target = data.collections.find((c: { id: string }) => c.id === field('Стенд').targetCollectionId)
    expect(linked.collectionId).toBe(target.id)
    expect(data.relations).toMatchObject([{ sourceCollectionId: linked.collectionId, targetCollectionId: samples.id }])
    expect(data.edges).toMatchObject([{ relationId: data.relations[0].id, sourceId: linked.id, targetId: sample.id }])
    expect(sample.values[field('Прежний код').id]).toBe('-метка')
    expect(formula.op).toBe('add')
    const units = (amount: string) => BigInt(amount.replace('.', ''))
    const sum = units(sample.values[formula.left.fieldId]!) + units(linked.values[formula.right.fieldId]!)
    const result = {
      id: sample.id, text: sample.values[field('Текст').id], cost: sample.values[field('Материал').id],
      point: { id: linked.id, label: linked.values[target.titleFieldId] }, corrected: (Number(sum) / 100).toString(),
    }
    const actual = await runQuery({ collectionId: r.samples, select: [
      { key: 'text', field: { fieldId: r.text } }, { key: 'cost', field: { fieldId: r.cost } },
      { key: 'point', field: { fieldId: r.pointId } }, { key: 'corrected', field: { fieldId: r.corrected } },
    ] }, { pool, timeZone })
    expect(actual.rows).toMatchObject([result])
    expect(result.cost).toEqual(cost)
    expect(result.text).toBe(source)
  }))

it('переносит переписку, память и имена групп, исключает сессии, историю, квитанции и технические поля модели', () =>
  withTemporaryDatabase(async (pool) => {
    const database = db(pool)
    const secret = 'служебный-' + randomUUID()
    const chatId = randomUUID()
    const messageId = randomUUID()
    await database.insert(credentials).values({ passwordHash: secret + '-password' })
    await database.insert(sessions).values({ tokenHash: secret + '-token', expiresAt: new Date() })
    await database.insert(chats).values({ id: chatId, title: 'Вопросы' })
    await database.insert(messages).values([
      { id: messageId, chatId, clientId: secret + '-request', role: 'user', text: 'Название?', status: 'done' },
      { chatId, replyTo: messageId, role: 'assistant', text: 'Первая строка\nВторая', status: 'done',
        steps: [{ name: secret + '-tool', ok: true, result: { private: secret + '-result' } }] },
    ])
    await database.insert(modelRequests).values({ model: secret + '-model', messageId, startedAt: new Date(), input: 1189 })
    const fileId = randomUUID()
    await database.insert(files).values({
      id: fileId, clientId: secret + '-upload', name: 'Фигура.png', type: 'image/png', width: 1, height: 1, size: 96, sha256: '0'.repeat(64),
    })
    await database.insert(messageFiles).values({ messageId, fileId, position: 0 })
    await database.insert(transcriptions).values({ messageId, chatId, model: secret + '-speech', draftId: randomUUID(), audioMs: 1200 })
    await database.insert(photoPlans).values({
      messageId, sourceId: messageId, status: 'declined', commands: [{ op: 'createRecord', collectionId: randomUUID(), values: { [randomUUID()]: secret } }],
      schemaVersion: 5, fingerprint: secret, details: [{ label: 'Ширина', value: '18 мм' }],
    })
    await database.update(sidebarGroups).set({ name: 'Мои списки', clientId: secret + '-sidebar' }).where(eq(sidebarGroups.id, 'tables'))
    await database.insert(rules).values([
      { title: 'Язык', text: 'Два варианта', enabled: false },
      { title: 'Удалённое', text: secret + '-memory', archived: true },
    ])
    const { groupId } = await applyPlan([{ op: 'createSection', name: 'Предметы' }], { ...context(pool), source: secret + '-journal' })
    const keyId = randomUUID()
    await database.update(changeGroups).set({ agentKeyId: keyId, agentName: secret + '-agent' }).where(eq(changeGroups.id, groupId))
    await recordAgentCall(pool, {
      keyId, keyName: secret + '-key', tool: 'applyPlan', startedAt: new Date(),
      durationMs: 42, responseBytes: 64, outcome: 'ok', groupId,
    })
    await recordAgentCall(pool, {
      keyId, keyName: secret + '-key', tool: 'reportGap', startedAt: new Date(),
      durationMs: 10, responseBytes: 20, outcome: 'ok', gap: { wanted: secret + '-gap', workaround: 'Открыть список' },
    })
    const { bytes, data, json } = await capture(pool)
    expect(bytes.includes(secret)).toBe(false)
    expect(json).not.toContain(keyId)
    expect(json).not.toMatch(/passwordHash|tokenHash|clientId|steps|requests|pricing|session|\/tmp\//i)
    expect(data.chats).toMatchObject([{ title: 'Вопросы', id: chatId }])
    expect(data.messageFiles).toEqual([{ messageId, fileId, position: 0 }])
    expect(data.photoPlans).toEqual([{ id: expect.any(String), pending: null, messageId, sourceId: messageId, status: 'declined', details: [{ label: 'Ширина', value: '18 мм' }] }])
    expect(data.files).toMatchObject([{ id: fileId, name: 'Фигура.png' }])
    expect(data.messages).toMatchObject([
      { role: 'user', id: messageId, text: 'Название?' },
      { role: 'assistant', replyTo: messageId, text: 'Первая строка\nВторая' },
    ])
    expect(data.memory).toMatchObject([{ title: 'Язык', text: 'Два варианта', enabled: false }])
    expect(data.sidebarGroups).toContainEqual({ id: 'tables', name: 'Мои списки', version: 1 })
  }))

it('при правке между записью CSV и JSON хранит один снимок. Запись проходит до завершения подготовки', () =>
  withTemporaryDatabase(async (pool) => {
    const { refs } = await applyPlan([
      { op: 'createSection', name: 'Мастерская', ref: 's' },
      { op: 'createCollection', sectionId: '$s', name: 'Заготовки', ref: 'c' },
      { op: 'addField', collectionId: '$c', name: 'Код', type: 'text', ref: 'f' },
      { op: 'createRecord', collectionId: '$c', values: { $f: 'Версия первая' }, ref: 'r' },
    ], context(pool))
    const write = Staging.prototype.write
    let changed = false
    vi.spyOn(Staging.prototype, 'write').mockImplementation(async function (this: Staging, path, contents) {
      await write.call(this, path, contents)
      if (!path.endsWith('.csv')) return
      await applyPlan([{
        op: 'updateRecord', collectionId: refs.c, recordId: refs.r, values: { [refs.f!]: 'Версия вторая' }, expectedVersion: 1,
      }], context(pool))
      changed = true
    })
    const { files, data } = await capture(pool)
    expect(changed).toBe(true)
    expect(files.get('Таблицы/Мастерская/Заготовки.csv')?.toString()).toContain('Версия первая')
    expect(data.records).toMatchObject([{ id: refs.r, version: 1, values: { [refs.f!]: 'Версия первая' } }])
    const current = await runQuery({ collectionId: refs.c, select: [{ key: 'name', field: { fieldId: refs.f } }] }, { pool })
    expect(current.rows).toMatchObject([{ name: 'Версия вторая', version: 2 }])
  }))
