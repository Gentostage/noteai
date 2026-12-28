import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { expect, it, vi } from 'vitest'
import type { ModelInput, ModelStep } from '../server/assistant/provider'
import { createChat } from '../server/assistant/chat'
import { decideRuleSuggestion } from '../server/assistant/rule-suggestions'
import { messagePage } from '../server/assistant/feed'
import { db } from '../server/db'
import { changeGroups, messages, ruleSuggestions } from '../server/db/schema'
import { applyPlan, changeNote, listNotes, readNote, runQuery } from '../server/engine'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const timeZone = 'UTC'
const context = () => ({ pool, clientId: randomUUID(), source: 'Тест подсказки' })
const call = (name: string, args: object) => ({ id: randomUUID(), name, arguments: JSON.stringify(args) })
const answer = { calls: [], reply: { kind: 'answer' as const, text: 'Понял.' } }

it.each([false, true])('Главная создаёт раздел и запись в его памяти в одном плане, пересылает только факт после согласия (%s)', async (withFact) => {
  const sectionName = withFact ? 'Рабочие задачи' : 'Проекты'
  const title = 'Как сохранять задачи'
  const text = 'У каждой задачи указывай краткий заголовок.'
  const fact = 'Подготовить чертёж.'
  const inputs: ModelInput[] = []
  let refs: Record<string, string> = {}
  const chat = createChat({ pool, timeZone, provider: {
    start(input) {
      inputs.push(input)
      const main = !JSON.parse(input.data).sectionId
      return { async step({ results }) {
        if (!results.length) return { calls: [call('applyPlan', { commands: main ? [
          { op: 'createSection', name: sectionName, ref: 's' },
          { op: 'createCollection', sectionId: '$s', name: 'Задачи', ref: 'tasks' },
          { op: 'addField', collectionId: '$tasks', type: 'text', name: 'Заголовок', ref: 'name' },
          { op: 'rememberRule', sectionId: '$s', title, text },
        ] : [{ op: 'createRecord', collectionId: refs.tasks, values: { [refs.name!]: fact } }] })] }
        if (main) refs = JSON.parse(results[0]!.output).refs
        return { calls: [], reply: {
          kind: 'saved' as const, text: 'Готово.',
          transitions: main && withFact ? [{ sectionId: refs.s!, draft: fact }] : [],
        } }
      } }
    },
  } })
  try {
    const { id, chatId } = await chat.send({ clientId: randomUUID(), chatId: null, text: 'Заведи «' + sectionName + '».' + (withFact ? ' ' + fact : '') })
    await chat.idle()
    const reply = (await messagePage(pool, { chatId }, timeZone)).items.find(row => row.replyTo === id)!
    expect(reply.status, reply.text).toBe('done')
    expect(reply.outcome?.label).toContain('1 запись в памяти')
    expect(reply.outcome?.details).toContainEqual({ label: expect.stringContaining(title), value: text })
    expect(await db(pool).select({ id: changeGroups.id }).from(changeGroups).where(eq(changeGroups.messageId, id))).toHaveLength(1)
    expect(await listNotes({ pool, sectionId: refs.s })).toMatchObject({
      total: 1, items: [{ title, preview: text, enabled: true, createdBy: 'ai' }],
    })
    expect((await listNotes({ pool, sectionId: null })).items).not.toContainEqual(expect.objectContaining({ title }))
    const rows = async () => (await runQuery({ collectionId: refs.tasks! }, { pool, timeZone })).rows
    expect(await rows()).toEqual([])
    if (!withFact) {
      expect(reply.proposal).toBeUndefined()
      return
    }
    expect(reply.proposal?.parts).toMatchObject([{ sectionId: refs.s, draft: fact }])
    await chat.confirm({ proposalId: reply.proposal!.id })
    await chat.idle()
    expect(inputs).toHaveLength(2)
    expect(JSON.parse(inputs[1]!.data).rules).toMatchObject([{ title, text, sectionId: refs.s }])
    expect(await rows()).toHaveLength(1)
  }
  finally { await chat.close() }
})

it('передаёт только учитываемые записи в памяти после постоянной части, большие наборы раскрывает по ID', async () => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'План работы', ref: 'a' },
    { op: 'createSection', name: 'Тетрадь', ref: 'b' },
  ], context())
  const area = refs.a!
  const sectionRule = 'Начинать с даты документа'
  const personal = 'В коротких ответах давать только результат'
  const drafts = 'Документ, который не нужно учитывать'
  const elsewhere = 'Применяется только при чтении тетради'
  const general = await changeNote({ sectionId: null, title: 'Стиль', text: personal, enabled: true }, context())
  const local = await changeNote({ sectionId: area, title: 'Дата', text: sectionRule, enabled: true }, context())
  const ordinary = await changeNote({ sectionId: area, title: 'Черновой текст', text: drafts, enabled: false }, context())
  const other = await changeNote({ sectionId: refs.b, title: 'В тетради', text: elsewhere, enabled: true }, context())
  const captured: ModelInput[] = []
  const output: Record<string, unknown>[] = []
  const chat = createChat({ pool, timeZone, provider: {
    start(input) {
      captured.push(input)
      return { async step({ results }) {
        if (captured.length === 2) {
          if (!results.length) return { calls: [call('readNote', { id: local.id })] }
          output.push(JSON.parse(results[0]!.output))
        }
        return answer
      } }
    },
  } })
  async function ask() {
    await chat.send({ sectionId: area, clientId: randomUUID(), chatId: null, text: 'С чего я просил начинать?' })
    await chat.idle()
  }
  try {
    await ask()
    for (let i = 0; i < 10; i++) {
      await changeNote({ sectionId: area, title: 'Дополнение ' + i, text: 'К'.repeat(800) + i, enabled: true }, context())
    }
    await ask()
    expect(captured).toHaveLength(2)
    const [first, second] = captured as [ModelInput, ModelInput]
    expect(first.instructions).toBe(second.instructions)
    expect(first.tools).toEqual(second.tools)
    for (const input of captured) {
      const prefix = input.instructions + JSON.stringify(input.tools)
      expect(prefix).not.toContain(personal)
      expect(prefix).not.toContain(sectionRule)
      for (const hidden of [drafts, 'Черновой текст', ordinary.id, other.id, elsewhere]) expect(input.data).not.toContain(hidden)
      expect(input.data).toContain(general.id)
      expect(input.data).toContain(local.id)
    }
    expect(first.data).toContain(sectionRule)
    expect(first.data).toContain(personal)
    expect(second.data).not.toContain(sectionRule)
    expect(second.data).not.toContain(personal)
    expect(output).toEqual([expect.objectContaining({ id: local.id, text: sectionRule, enabled: true })])
  }
  finally { await chat.close() }
})

it.each(['section', 'profile'] as const)('запоминает, сохраняет выключенное правило, выключает и удаляет в текущей области (%s)', async (area) => {
  const name = area === 'section' ? 'Локальная память' : 'Общая память'
  const { refs } = await applyPlan([
    { op: 'createSection', name, ref: 'a' },
    { op: 'createSection', name: `${name} · соседний раздел`, ref: 'b' },
  ], context())
  const sectionId = area === 'section' ? refs.a! : null
  const rule = { title: 'Порядок действий', text: 'Учитывать порядок действий' }
  const draft = { title: 'Свободный текст', text: '## Заголовок\n\n' + 'Текст. '.repeat(400).trimEnd() }
  const other = await changeNote({ ...rule, sectionId: refs.b, enabled: true }, context())
  let ruleId = ''
  let draftId = ''
  const inputs: ModelInput[] = []
  const chat = createChat({ pool, timeZone, provider: {
    start(input) {
      inputs.push(input)
      return { async step({ results }) {
        if (results.length) return answer
        switch (input.history.at(-1)?.content) {
          case 'Запомни порядок действий': return { calls: [call('saveNote', { ...rule, enabled: true })] }
          case 'Сохрани в памяти без учёта\n\n' + draft.text: return { calls: [call('saveNote', { ...draft, enabled: false })] }
          case 'Не учитывай порядок действий': return { calls: [call('saveNote', { id: ruleId, expectedVersion: 1, enabled: false })] }
          case 'Забудь про порядок действий': return { calls: [call('saveNote', { id: ruleId, expectedVersion: 2, remove: true })] }
          case 'Убери из памяти свободный текст': return { calls: [call('saveNote', { id: draftId, expectedVersion: 1, remove: true })] }
          default: return answer
        }
      } }
    },
  } })
  const send = async (text: string, label: string) => {
    const sent = await chat.send({ sectionId, clientId: randomUUID(), text })
    await chat.idle()
    const page = await messagePage(pool, { chatId: sent.chatId, limit: 1 }, timeZone)
    const reply = page.items.find(row => row.replyTo === sent.id)
    expect(reply).toMatchObject({ status: 'done', outcome: { label }, steps: [{ ok: true }] })
    return reply!
  }
  const readByTitle = async (title: string) => {
    const { items } = await listNotes({ pool, sectionId })
    return readNote({ pool, id: items.find(item => item.title === title)!.id })
  }
  try {
    const remembered = await send('Запомни порядок действий', 'Добавлена 1 запись в памяти')
    expect(remembered.text).toBe(`Сохранил запись в памяти «${rule.title}».`)
    const active = await readByTitle(rule.title)
    ruleId = active.id
    expect(active).toMatchObject({ ...rule, sectionId, enabled: true, version: 1 })

    await send('Сохрани в памяти без учёта\n\n' + draft.text, 'Добавлена 1 запись в памяти')
    const onDemand = await readByTitle(draft.title)
    draftId = onDemand.id
    expect(onDemand).toMatchObject({ ...draft, sectionId, enabled: false, version: 1 })

    const disabled = await send('Не учитывай порядок действий', 'Изменена 1 запись в памяти')
    expect(disabled.outcome?.details).toMatchObject([{ value: 'Выключено' }])
    expect(await readNote({ pool, id: ruleId })).toMatchObject({ ...rule, sectionId, enabled: false, version: 2 })
    for (const [phrase, id] of [['Забудь про порядок действий', ruleId], ['Убери из памяти свободный текст', draftId]] as const) {
      const removed = await send(phrase, 'Удалена 1 запись в памяти')
      expect(removed.steps[0]?.label).toMatch(/^Удалил запись в памяти /)
      await expect(readNote({ pool, id })).rejects.toMatchObject({ code: 'NOT_FOUND' })
    }
    expect(await readNote({ pool, id: other.id })).toMatchObject({ ...rule, sectionId: refs.b, enabled: true, version: 1 })

    const { instructions, data } = inputs[0]!
    expect(JSON.parse(data).sectionId).toBe(sectionId)
    expect(instructions).toContain(sectionId ? 'Меняй память раздела этого чата' : 'Меняй только общую память (sectionId:null)')
    expect(instructions).toContain('«Запиши заметку» — area:notes')
    expect(instructions).toContain('Дата, дело или «напомни» — area:planner')
    expect(instructions).toMatch(/«запомни».*правило ведения.*enabled:true/)
    expect(instructions).toContain('напоминание придёт, пока NoteAI открыт')
    expect(instructions).toContain('«Забудь про», «убери из памяти» — remove:true, «не учитывай» — enabled:false')
  }
  finally { await chat.close() }
})

it('предлагает одну запись в общую память, отказ устойчив к смене регистра и пунктуации, соседний раздел не видит отказ', async () => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Встречи клуба', ref: 'a' },
    { op: 'createSection', name: 'Обсуждения', ref: 'b' },
  ], context())
  const proposal = { title: 'Устный отчёт', text: 'Весь отчёт — в одной строке.', sectionId: null, enabled: true }
  const texts = [proposal, { ...proposal, title: 'Другой заголовок', text: 'ВЕСЬ отчет в одной строке!' }]
  const inputs: string[] = []
  const replies: boolean[] = []
  const chat = createChat({ pool, timeZone, provider: {
    start({ data }) {
      const i = inputs.push(data) - 1
      return { async step({ results }) {
        if (i === 2) return answer
        if (!results.length) return { calls: [call('suggestRule', texts[i]!),
          ...(i === 0 ? [call('suggestRule', { ...proposal, title: 'Стиль ответа', text: 'Вначале вывод.' })] : [])] }
        for (const result of results) replies.push(JSON.parse(result.output).offered)
        return answer
      } }
    },
  } })
  try {
    const post = async (sectionId: string) => {
      const { chatId, id } = await chat.send({ sectionId, clientId: randomUUID(), text: 'Хочу отчёт короче.' })
      await chat.idle()
      const [reply] = await db(pool).select().from(messages).where(eq(messages.replyTo, id))
      const page = await messagePage(pool, { chatId }, timeZone)
      return page.items.find(row => row.id === reply!.id)!
    }
    const original = await post(refs.a!)
    expect(original.ruleSuggestion).toMatchObject({ ...proposal, status: 'pending' })
    expect(original.outcome?.label).toBe('Ничего не изменено')
    await decideRuleSuggestion(pool, { messageId: original.id, decision: 'decline' })
    await expect(decideRuleSuggestion(pool, { messageId: original.id, decision: 'accept' })).rejects.toMatchObject({ code: 'CONFLICT' })
    expect((await post(refs.a!)).ruleSuggestion).toBeUndefined()
    await post(refs.b!)
    expect(replies).toEqual([true, false, false])
    expect(inputs[1]).toContain(proposal.text)
    expect(inputs[2]).not.toContain(proposal.text)
    expect((await listNotes({ pool, sectionId: null })).items.some(item => item.title === proposal.title)).toBe(false)
  }
  finally { await chat.close() }
})

it('при сбое не сохраняет предложение, а чтение и дополнение длинной записи в памяти не теряет хвост', async () => {
  const { refs } = await applyPlan([{ op: 'createSection', name: 'Сводки', ref: 's' }], context())
  const original = '📘'.repeat(7999) + 'Я' + 'З'.repeat(80_000)
  const { id } = await changeNote({ title: 'Материалы', text: original, sectionId: refs.s, enabled: false }, context())
  const chunks: { text: string, nextOffset: number }[] = []
  const step = vi.fn(async ({ results }: ModelStep) => {
    switch (step.mock.calls.length) {
      case 1: return { calls: [call('readNote', { id })] }
      case 2: {
        const part = JSON.parse(results[0]!.output)
        chunks.push(part)
        return { calls: [call('readNote', { id, offset: part.nextOffset })] }
      }
      case 3:
        chunks.push(JSON.parse(results[0]!.output))
        return { calls: [call('saveNote', { id, expectedVersion: 1, append: 'Явка до 12:00.' }),
          call('suggestRule', { title: 'Время', text: 'Указывать по местному времени.' })] }
      default: throw new Error('Вымышленный сбой')
    }
  })
  const chat = createChat({ pool, timeZone, provider: { start: () => ({ step }) } })
  try {
    const user = await chat.send({ sectionId: refs.s, clientId: randomUUID(), text: 'Дополни заметку временем встречи' })
    await chat.idle()
    expect(chunks[0]).toMatchObject({ text: '📘'.repeat(7999) + 'Я', nextOffset: 8000 })
    expect(chunks[1]).toMatchObject({ text: 'З'.repeat(8000), nextOffset: 16000 })
    expect((await readNote({ pool, id })).text).toBe(original + '\nЯвка до 12:00.')
    const page = await messagePage(pool, { chatId: user.chatId }, timeZone)
    const reply = page.items.at(-1)!
    expect(reply).toMatchObject({ status: 'error', outcome: { label: 'Изменена 1 запись в памяти' } })
    expect(await db(pool).select().from(ruleSuggestions).where(eq(ruleSuggestions.messageId, reply.id))).toHaveLength(0)
  }
  finally { await chat.close() }
})
