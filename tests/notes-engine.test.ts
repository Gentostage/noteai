import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { expect, it } from 'vitest'
import { db } from '../server/db'
import { changeGroups, chats, journal, messages, rules, ruleSuggestions } from '../server/db/schema'
import {
  acceptRuleSuggestion, applyPlan, changeNote, listNotes, listRules, readNote, undoGroup, undoMessage,
} from '../server/engine'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const database = db(pool)
const context = () => ({ pool, clientId: randomUUID(), source: 'Тест заметок' })
const denied = { code: 'SCOPE_VIOLATION' }
const validation = { code: 'VALIDATION' }
const conflict = { code: 'CONFLICT' }

async function chat(sectionId: string | null) {
  const [row] = await database.insert(chats).values({ sectionId, title: 'Тест заметок' }).returning({ id: chats.id })
  return { chatId: row!.id, sectionId }
}

it('хранит Markdown, ограничивает учитываемый текст и разрешает пустое тело записи по запросу', async () => {
  const text = '\n    [Чертёж](https://example.test/plan)\n\n' + 'эскиз 🪴 \n'.repeat(500) + '  \n'
  const title = 'Раскладка деталей'
  const note = await changeNote({ title, text, enabled: false, sectionId: null }, context())
  expect(await readNote({ pool, id: note.id })).toEqual({
    id: note.id, title, enabled: false, text, sectionId: null, version: 1, createdBy: 'user',
  })
  expect((await listNotes({ pool, query: 'эскизы' })).items).toContainEqual({
    id: note.id, title, enabled: false, preview: Array.from(text).slice(0, 160).join(''), sectionId: null, version: 1, createdBy: 'user',
  })
  await expect(changeNote({ id: note.id, expectedVersion: 1, enabled: true }, context())).rejects.toMatchObject(validation)
  await expect(changeNote({ title: 'Большая заметка', text: 'а'.repeat(100001), enabled: false, sectionId: null }, context()))
    .rejects.toMatchObject(validation)
  const maximum = 'слово '.repeat(16666) + '🪴🪴🪴🪴'
  const maxNote = await changeNote({ title: 'Полный конспект', text: maximum, enabled: false, sectionId: null }, context())
  expect(Array.from((await readNote({ pool, id: maxNote.id })).text)).toHaveLength(100000)
  const blank = await changeNote({ title: 'Черновой заголовок', text: '', enabled: false, sectionId: null }, context())
  expect(await readNote({ pool, id: blank.id })).toMatchObject({ text: '', enabled: false, version: 1 })
  await expect(changeNote({ id: blank.id, expectedVersion: 1, enabled: true }, context())).rejects.toMatchObject(validation)
  await expect(changeNote({ id: blank.id, expectedVersion: 1 }, context())).rejects.toMatchObject(validation)
  await expect(changeNote({ id: blank.id, expectedVersion: 1, remove: false }, context())).rejects.toMatchObject(validation)
  const changed = await changeNote({ id: note.id, expectedVersion: 1, text: '  Проверять размер деталей\n', enabled: true }, context())
  expect((await listRules({ pool, onlyEnabled: true })).find(({ ruleId }) => ruleId === note.id))
    .toMatchObject({ text: '  Проверять размер деталей\n', enabled: true, version: changed.version })
})

it('ищет по русским словоформам и применяет область к результатам, чтению, записи и командам плана', async () => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Кабинет наблюдений', ref: 'a' },
    { op: 'createSection', name: 'Картотека', ref: 'b' },
  ], context())
  const main = await chat(null)
  const local = await chat(refs.a!)
  const profile = await changeNote({ sectionId: null, title: 'Два протокола', text: '', enabled: false }, { ...context(), scope: main })
  const own = await changeNote({ sectionId: refs.a, title: 'Итоги работы', text: 'Правки к протоколам', enabled: true }, { ...context(), scope: local })
  const foreign = await changeNote({ sectionId: refs.b, title: 'Протоколы', text: 'Сверка записей', enabled: false }, context())
  const query = 'протокол'
  const [all, restricted, shared] = await Promise.all([
    listNotes({ pool, scope: main, query }), listNotes({ pool, scope: local, query }), listNotes({ pool, scope: local, sectionId: null, query }),
  ])
  expect(all.total).toBe(3)
  expect(all.items.map(item => item.id).sort()).toEqual([profile.id, own.id, foreign.id].sort())
  expect(restricted.total).toBe(2)
  expect(restricted.items.map(item => item.id).sort()).toEqual([profile.id, own.id].sort())
  expect(shared.items.map(item => item.id)).toEqual([profile.id])
  expect(await listNotes({ pool, scope: local, query, limit: 1, offset: 1 })).toEqual({ items: restricted.items.slice(1, 2), total: 2 })
  await expect(listNotes({ pool, scope: local, query, sectionId: refs.b })).rejects.toMatchObject(denied)
  await expect(readNote({ pool, scope: local, id: foreign.id })).rejects.toMatchObject(denied)
  await expect(readNote({ pool, scope: local, id: profile.id })).resolves.toMatchObject({ createdBy: 'ai', enabled: false })
  await expect(changeNote({ id: profile.id, expectedVersion: 1, title: 'Подмена' }, { ...context(), scope: local })).rejects.toMatchObject(denied)
  await expect(changeNote({ id: own.id, expectedVersion: 1, remove: true }, { ...context(), scope: main })).rejects.toMatchObject(denied)
  const planNote = { op: 'rememberRule', sectionId: refs.a, title: 'Порядок подписания', text: 'Указывать состав группы' }
  await expect(applyPlan([planNote], { ...context(), scope: main })).rejects.toMatchObject(denied)
  await expect(applyPlan([{ ...planNote, sectionId: null }], { ...context(), scope: local })).rejects.toMatchObject(denied)
  await expect(applyPlan([{ ...planNote, sectionId: null }], { ...context(), scope: main })).resolves.toMatchObject({ groupId: expect.any(String) })
  await expect(applyPlan([planNote], { ...context(), scope: local })).resolves.toMatchObject({ groupId: expect.any(String) })
  expect((await listRules({ pool, scope: local, onlyEnabled: true })).some(note => note.ruleId === profile.id)).toBe(false)
  await applyPlan([{ op: 'archiveSection', sectionId: refs.b }], context())
  expect((await listNotes({ pool, scope: main, query })).total).toBe(2)
  await expect(readNote({ pool, scope: main, id: foreign.id })).rejects.toMatchObject(denied)
})

it('в постраничном списке учитываемые записи идут первыми, в чате сохраняется релевантность поиска', async () => {
  const { refs } = await applyPlan([{ op: 'createSection', name: 'Порядок записей', ref: 'a' }], context())
  const sectionId = refs.a!
  const always = await changeNote({ sectionId, title: 'Правило', text: 'Термин', enabled: true }, context())
  const onDemand = await changeNote({ sectionId, title: 'Термин', text: 'Термин термин термин', enabled: false }, context())
  expect(await listNotes({ pool, sectionId, limit: 1 })).toMatchObject({ total: 2, items: [{ id: always.id }] })
  expect(await listNotes({ pool, sectionId, limit: 1, offset: 1 })).toMatchObject({ total: 2, items: [{ id: onDemand.id }] })

  const scope = await chat(sectionId)
  expect(await listNotes({ pool, scope, sectionId, query: 'термин', limit: 1 }))
    .toMatchObject({ total: 2, items: [{ id: onDemand.id }] })
})

it('объединяет ручные сохранения с editId и сохраняет результаты отдельных запросов', async () => {
  const baseline = await changeNote({ sectionId: null, title: 'Рабочий документ', text: 'Исходный текст', enabled: false }, context())
  const editId = randomUUID()
  const firstRequest = { ...context(), editId }
  const secondRequest = { ...context(), editId }
  const firstInput = { id: baseline.id, expectedVersion: 1, title: 'Документ отдела', text: 'Первая редакция' }
  const secondInput = { id: baseline.id, expectedVersion: 2, text: 'Последняя редакция' }
  const first = await changeNote(firstInput, firstRequest)
  const second = await changeNote(secondInput, secondRequest)
  expect(second).toEqual({ ...first, version: 3 })
  expect(await changeNote(firstInput, firstRequest)).toEqual(first)
  expect(await changeNote(secondInput, secondRequest)).toEqual(second)
  const history = await database.select().from(journal).where(eq(journal.groupId, first.groupId))
  expect(history).toMatchObject([{
    before: { id: baseline.id, title: 'Рабочий документ', text: 'Исходный текст', version: 1 },
    after: { id: baseline.id, title: 'Документ отдела', text: 'Последняя редакция', version: 3 },
  }])
  await undoGroup(second.groupId, context())
  expect(await readNote({ pool, id: baseline.id })).toMatchObject({ title: 'Рабочий документ', text: 'Исходный текст', version: 4 })
  await expect(changeNote({ ...secondInput, expectedVersion: 4 }, { ...context(), editId })).rejects.toMatchObject(conflict)
  expect(await changeNote(secondInput, secondRequest)).toEqual(second)
})

it('связывает создание и автосохранение, а изменения из другого сеанса сохраняет отдельно', async () => {
  const editId = randomUUID()
  const creation = { sectionId: null, title: 'Запись о совещании', text: '', enabled: false }
  const firstRequest = { ...context(), editId }
  const first = await changeNote(creation, firstRequest)
  const followup = await changeNote({ id: first.id, expectedVersion: 1, text: 'Ручной черновик' }, { ...context(), editId })
  expect(followup).toEqual({ ...first, version: 2 })
  expect(await changeNote(creation, firstRequest)).toEqual(first)
  await expect(changeNote({ ...creation, title: 'Вторая заметка' }, { ...context(), editId })).rejects.toMatchObject(conflict)
  const scope = await chat(null)
  await expect(changeNote({ id: first.id, expectedVersion: 2, text: 'Правка ИИ' }, { ...context(), scope, editId }))
    .rejects.toMatchObject(validation)
  const ai = await changeNote({ id: first.id, expectedVersion: 2, text: 'Правка ИИ' }, { ...context(), scope })
  expect(ai.groupId).not.toBe(first.groupId)
  await expect(changeNote({ id: first.id, expectedVersion: 3, text: 'Просроченная ручная сессия' }, { ...context(), editId }))
    .rejects.toMatchObject(conflict)
  const otherEdit = await changeNote({ id: first.id, expectedVersion: 3, text: 'Отдельная ручная сессия' }, { ...context(), editId: randomUUID() })
  expect(otherEdit.groupId).not.toBe(first.groupId)
  await expect(undoGroup(first.groupId, context())).rejects.toMatchObject(conflict)
  await undoGroup(otherEdit.groupId, context())
  expect(await readNote({ pool, id: first.id })).toMatchObject({ text: 'Правка ИИ', version: 5 })

  const separateEdit = randomUUID()
  const separate = await changeNote({ ...creation, title: 'Можно отменить создание' }, { ...context(), editId: separateEdit })
  await changeNote({ id: separate.id, expectedVersion: 1, text: 'Новый черновик' }, { ...context(), editId: separateEdit })
  expect(await database.select({ before: journal.before }).from(journal).where(eq(journal.groupId, separate.groupId))).toEqual([{ before: null }])
  await undoGroup(separate.groupId, context())
  await expect(readNote({ pool, id: separate.id })).rejects.toMatchObject({ code: 'NOT_FOUND' })
})

it('позволяет подтверждению сохранить запись в общей памяти из чата раздела и проверяет права при повторе и отмене', async () => {
  const { refs } = await applyPlan([{ op: 'createSection', name: 'Кружок макетов', ref: 'a' }], context())
  const scope = await chat(refs.a!)
  const [user] = await database.insert(messages).values({
    chatId: scope.chatId, role: 'user', clientId: randomUUID(), status: 'done', text: 'Заметка о встрече',
  }).returning()
  const [assistant] = await database.insert(messages).values({
    chatId: scope.chatId, role: 'assistant', replyTo: user!.id, status: 'done', text: 'Могу её сохранить.',
  }).returning()
  const proposal = { sectionId: null, title: 'Посещение мастерской', text: 'Записаться к трём часам', enabled: false }
  await database.insert(ruleSuggestions).values({ ...proposal, messageId: assistant!.id })
  await expect(changeNote(proposal, { ...context(), scope })).rejects.toMatchObject(denied)
  const acceptRequest = { ...context(), scope, messageId: user!.id }
  const accepted = await acceptRuleSuggestion(assistant!.id, acceptRequest)
  expect(await readNote({ pool, id: accepted.refs.rule!, scope })).toMatchObject({ ...proposal, createdBy: 'ai', version: 1 })
  expect(await acceptRuleSuggestion(assistant!.id, acceptRequest)).toEqual(accepted)
  await expect(undoMessage(user!.id, { ...context(), scope })).rejects.toMatchObject(denied)
  await undoMessage(user!.id, context())
  await expect(readNote({ pool, id: accepted.refs.rule! })).rejects.toMatchObject({ code: 'NOT_FOUND' })

  const main = await chat(null)
  const [legacyMessage] = await database.insert(messages).values({
    chatId: main.chatId, role: 'user', clientId: randomUUID(), status: 'done', text: 'Старая операция с заметкой раздела',
  }).returning()
  const [localNote] = await database.insert(rules).values({ sectionId: refs.a, title: 'Старая заметка', text: 'Исходный текст' }).returning()
  const legacyContext = { ...context(), scope: main, messageId: legacyMessage!.id }
  const [legacyGroup] = await database.insert(changeGroups).values({
    clientId: legacyContext.clientId, messageId: legacyMessage!.id, source: legacyContext.source, schemaVersion: 1, refs: {},
  }).returning()
  await database.insert(journal).values({ groupId: legacyGroup!.id, position: 0, kind: 'rule', after: localNote! })
  await expect(applyPlan([{ op: 'rememberRule', sectionId: refs.a, title: 'Старая заметка', text: 'Исходный текст' }], legacyContext))
    .rejects.toMatchObject(denied)
  await expect(undoMessage(legacyMessage!.id, { ...context(), scope: main })).rejects.toMatchObject(denied)
})
