import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { expect, it } from 'vitest'
import { updateRuleSchema } from '../shared/rules'
import { db } from '../server/db'
import { chats, messages, rules, ruleSuggestions } from '../server/db/schema'
import {
  acceptRuleSuggestion, applyPlan, changeRule, describeCatalog, listRules, undoGroup, undoMessage,
} from '../server/engine'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const database = db(pool)
const context = () => ({ pool, clientId: randomUUID(), source: 'Тест правил' })
const conflict = { code: 'CONFLICT' }
const validation = { code: 'VALIDATION' }

async function storedRule(ruleId: string) {
  return (await listRules({ pool })).find(rule => rule.ruleId === ruleId)
}

it('версионирует редактирование, удаление и отмену правила', async () => {
  const { refs } = await changeRule({ title: 'Порядок работ', text: 'Указывать номер листа' }, context())
  const ruleId = refs.rule!
  const initial = { ruleId, title: 'Порядок работ', text: 'Указывать номер листа', sectionId: null, enabled: true, version: 1, createdBy: 'user' }
  expect(await storedRule(ruleId)).toEqual(initial)
  const history = await changeRule({ ruleId, expectedVersion: 1, title: 'Шифр листа', text: 'Указывать шифр', enabled: false }, context())
  expect(history.refs).toEqual(refs)
  expect(await storedRule(ruleId)).toEqual({ ...initial, title: 'Шифр листа', text: 'Указывать шифр', enabled: false, version: 2 })
  await expect(changeRule({ ruleId, expectedVersion: 1 }, context())).rejects.toMatchObject(conflict)
  await expect(changeRule({ ruleId, expectedVersion: 1, enabled: true }, context())).rejects.toMatchObject(conflict)
  await undoGroup(history.groupId, context())
  expect(await storedRule(ruleId)).toEqual({ ...initial, version: 3 })
  const deletion = await changeRule({ ruleId, expectedVersion: 3 }, context())
  expect(await storedRule(ruleId)).toBeUndefined()
  await undoGroup(deletion.groupId, context())
  expect(await storedRule(ruleId)).toEqual({ ...initial, version: 5 })

  const edit = await changeRule({ ruleId, expectedVersion: 5, enabled: false }, context())
  await changeRule({ ruleId, expectedVersion: 6, title: 'Указатель листов' }, context())
  await expect(undoGroup(edit.groupId, context())).rejects.toMatchObject(conflict)
  expect(await storedRule(ruleId)).toMatchObject({ title: 'Указатель листов', enabled: false, version: 7 })
})

it('проверяет ограничения текста и названия, сохраняет старую форму создания и запрещает перенос', async () => {
  const text = 'Ё'.repeat(1000)
  const { refs } = await changeRule({ text }, context())
  const ruleId = refs.rule!
  expect(await storedRule(ruleId)).toMatchObject({ text, title: text.slice(0, 100), version: 1 })
  await expect(changeRule({ text: text + 'ё' }, context())).rejects.toMatchObject(validation)
  await expect(changeRule({ title: 'А'.repeat(101), text: 'Слишком длинное название' }, context())).rejects.toMatchObject(validation)
  expect(updateRuleSchema.safeParse({ ruleId, expectedVersion: 1 }).success).toBe(false)
  await expect(changeRule({ ruleId, expectedVersion: 1, enabled: 'false' }, context())).rejects.toMatchObject(validation)
  await expect(changeRule({ ruleId, expectedVersion: 1, sectionId: randomUUID(), enabled: false }, context())).rejects.toMatchObject(validation)
  expect(await storedRule(ruleId)).toMatchObject({ version: 1, sectionId: null, enabled: true })
})

it('сохраняет правило с локальной ссылкой вместе с разделом и отменяет весь план', async () => {
  const commands = [
    { op: 'createSection', name: 'Шаблоны писем', ref: 'section' },
    { op: 'rememberRule', sectionId: '$section', title: 'Заголовок', text: 'Начинать с темы', ref: 'rule' },
  ]
  await expect(applyPlan([...commands, { ...commands[1], ref: 'other', text: 'Вторая формулировка' }], context()))
    .rejects.toMatchObject(conflict)
  expect((await describeCatalog({ pool })).sections).not.toContainEqual(expect.objectContaining({ name: 'Шаблоны писем' }))
  expect(await listRules({ pool })).not.toContainEqual(expect.objectContaining({ title: 'Заголовок' }))
  const plan = await applyPlan(commands, context())
  expect(await storedRule(plan.refs.rule!)).toMatchObject({ sectionId: plan.refs.section, createdBy: 'user', title: 'Заголовок' })
  await undoGroup(plan.groupId, context())
  expect(await storedRule(plan.refs.rule!)).toBeUndefined()
  expect((await describeCatalog({ pool })).sections.map(section => section.id)).not.toContain(plan.refs.section)
})

it('считает только включённые правила в лимите области и сохраняет уникальность текста и названия', async () => {
  const { refs } = await applyPlan([{ op: 'createSection', name: 'Карточки наблюдений', ref: 'section' }], context())
  const sectionId = refs.section!
  const { refs: first } = await changeRule({ sectionId, title: 'Время осмотра', text: 'Указывать часы полностью' }, context())
  const { refs: second } = await changeRule({ sectionId, title: 'Дата', text: 'Указывать местную дату' }, context())
  await expect(changeRule({ sectionId, title: '  ВРемя\tОСМОТРА ', text: 'Указывать время' }, context())).rejects.toMatchObject(conflict)
  await expect(changeRule({ sectionId, title: 'Второе правило', text: 'УКАЗЫВАТЬ ЧАСЫ ПОЛНОСТЬЮ' }, context())).rejects.toMatchObject(conflict)
  await expect(changeRule({ ruleId: second.rule, expectedVersion: 1, title: 'Времяосмотра' }, context())).rejects.toMatchObject(conflict)
  await applyPlan(Array.from({ length: 62 }, (_, i) => ({
    op: 'rememberRule', sectionId, title: `Вариант ${i}`, text: `Заполнять строку ${i}`,
  })), context())
  const next = { sectionId, title: 'Срок', text: 'Указывать срок отдельно' }
  await expect(changeRule(next, context())).rejects.toMatchObject(conflict)
  await expect(changeRule({ ...next, sectionId: null }, context())).resolves.toMatchObject({ refs: { rule: expect.any(String) } })
  await changeRule({ ruleId: first.rule, expectedVersion: 1, enabled: false }, context())
  await changeRule(next, context())
  await expect(changeRule({ ruleId: first.rule, expectedVersion: 2, enabled: true }, context())).rejects.toMatchObject(conflict)
  expect((await listRules({ pool })).filter(rule => rule.sectionId === sectionId)).toHaveLength(65)
  expect((await listRules({ pool, onlyEnabled: true })).filter(rule => rule.sectionId === sectionId)).toHaveLength(64)
  await applyPlan([{ op: 'archiveSection', sectionId }], context())
  expect((await listRules({ pool })).filter(rule => rule.sectionId === sectionId)).toEqual([])
  await expect(changeRule({ ...next, title: 'После архива' }, context())).rejects.toMatchObject({ code: 'NOT_FOUND' })
})

async function suggestion(title: string, sectionId: string | null = null) {
  const [chat] = await database.insert(chats).values({ title: 'Пример чата' }).returning()
  const scope = { chatId: chat!.id, sectionId: null }
  const [original] = await database.insert(messages).values({
    chatId: scope.chatId, role: 'user', clientId: randomUUID(), status: 'done', text: 'Обсуждение настройки',
  }).returning()
  const [assistant] = await database.insert(messages).values({
    chatId: scope.chatId, role: 'assistant', replyTo: original!.id, status: 'done', text: 'Предлагаю сохранить правило.',
  }).returning()
  const data = { title, text: `Порядок действий для «${title}»`, sectionId }
  const messageId = assistant!.id
  await database.insert(ruleSuggestions).values({ messageId, ...data })
  return { messageId, data, context: { ...context(), scope, messageId: original!.id } }
}

it('принимает предложение один раз и подтверждает его созданным правилом', async () => {
  const proposal = await suggestion('Выбор источника')
  const [accepted, replay] = await Promise.all([
    acceptRuleSuggestion(proposal.messageId, proposal.context),
    acceptRuleSuggestion(proposal.messageId, proposal.context),
  ])
  expect(replay).toEqual(accepted)
  expect(await storedRule(accepted.refs.rule!)).toEqual({
    ...proposal.data, ruleId: accepted.refs.rule, createdBy: 'ai', version: 1, enabled: true,
  })
  expect((await database.select().from(ruleSuggestions).where(eq(ruleSuggestions.messageId, proposal.messageId)))[0]?.status).toBe('accepted')
  await expect(acceptRuleSuggestion(proposal.messageId, { ...proposal.context, clientId: randomUUID() })).rejects.toMatchObject(conflict)
  await undoMessage(proposal.context.messageId, context())
  expect(await storedRule(accepted.refs.rule!)).toBeUndefined()
  await expect(acceptRuleSuggestion(proposal.messageId, proposal.context)).resolves.toEqual(accepted)
  expect(await storedRule(accepted.refs.rule!)).toBeUndefined()
})

it('оставляет предложение ожидающим при конфликте, отменённом ходе и архивной области', async () => {
  const duplicate = await suggestion('Способ сверки')
  await changeRule(duplicate.data, context())
  await expect(acceptRuleSuggestion(duplicate.messageId, duplicate.context)).rejects.toMatchObject(conflict)

  const undone = await suggestion('Вид отметки')
  await changeRule({ text: 'Указать вид отметки в отчёте' }, undone.context)
  await undoMessage(undone.context.messageId, context())
  await expect(acceptRuleSuggestion(undone.messageId, undone.context)).rejects.toMatchObject(conflict)

  const { refs } = await applyPlan([{ op: 'createSection', ref: 'section', name: 'Коллекция рукописей' }], context())
  const archived = await suggestion('Хранение', refs.section!)
  await applyPlan([{ op: 'archiveSection', sectionId: refs.section }], context())
  await expect(acceptRuleSuggestion(archived.messageId, archived.context)).rejects.toMatchObject({ code: 'SCOPE_VIOLATION' })
  await expect(acceptRuleSuggestion(archived.messageId, undone.context)).rejects.toMatchObject(conflict)
  for (const { messageId } of [duplicate, undone, archived]) {
    const [saved] = await database.select().from(ruleSuggestions).where(eq(ruleSuggestions.messageId, messageId))
    expect(saved?.status).toBe('pending')
  }
  expect((await database.select().from(rules).where(eq(rules.title, archived.data.title)))).toEqual([])
})
