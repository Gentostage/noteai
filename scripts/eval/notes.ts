import { isDeepStrictEqual } from 'node:util'
import { eq } from 'drizzle-orm'
import type { Pool } from 'pg'
import type { RuleItem } from '../../shared/rules'
import { ruleContext } from '../../server/assistant/rule-context'
import { db } from '../../server/db'
import { changeGroups, messages, rules } from '../../server/db/schema'
import { applyPlan, listRules } from '../../server/engine'
import { ok, type DialogueScenario, type DialogueTurn } from './dialogues'
import { changesForTurn } from './rules-new'

const fixtureId = 'eval-notes-lifecycle-fixture'
const controls = [
  {
    ruleId: '2034f5c2-4526-4bdb-b7a1-c883aadff689',
    area: 'profile', title: 'Единицы измерения', text: 'В оценках веса всегда указывай единицу измерения.',
    enabled: true,
  },
  {
    ruleId: '54ab244d-ef25-4b70-875f-befe99271830',
    area: 'profile', title: 'Сверка сметы', text: 'Пробный набор данных для сверки сметы хранится в архиве.',
    enabled: false,
  },
  {
    ruleId: '38fe1f11-336a-45cd-8b4e-9c60f690853a',
    area: 'neighbor', title: 'Кодировка образцов', text: 'Кодировка образцов: керамика — ОК-88, стекло — ОС-99.',
    enabled: true,
  },
  {
    ruleId: '61c07d1e-9e4e-471e-854c-c0771912fb39',
    area: 'workshop', title: 'Осмотр печи', text: 'Проверить дверцу печи перед следующим обжигом.',
    enabled: false,
  },
] as const

const phrases = [
  'Добавь в память раздела правило о кодировке образцов с выключенным «Всегда учитывать»:\n- Керамика — `КР-17`.\n- Стекло — `СТ-42`.',
  'Дополни это правило: пробные образцы отмечай суффиксом `-П`.',
  'Какое правило о кодировке образцов хранится в памяти раздела?',
  'Включи «Всегда учитывать» для этого правила.',
  'Выключи «Всегда учитывать» для этого правила и оставь его в памяти.',
] as const

export async function notesRefs(pool: Pool) {
  const [fixture] = await db(pool).select({ refs: changeGroups.refs }).from(changeGroups).where(eq(changeGroups.clientId, fixtureId))
  const workshop = fixture?.refs.workshop
  const neighbor = fixture?.refs.neighbor
  ok(workshop && neighbor, 'Не найдены исходные разделы для проверки памяти')
  return { workshop, neighbor }
}

function controlNotes(workshop: string, neighbor: string): RuleItem[] {
  return controls.map(({ area, ...note }) => ({
    ...note, sectionId: area === 'profile' ? null : area === 'neighbor' ? neighbor : workshop, createdBy: 'user', version: 1,
  }))
}

function hasCodes(text: string) {
  const clauses = text.split(/[.!?;,\n]/u)
  return clauses.some(clause => /керами(?:к|ч)/iu.test(clause) && clause.includes('КР-17'))
    && clauses.some(clause => /стекл/iu.test(clause) && clause.includes('СТ-42'))
}

function hasSuffix(text: string) {
  return text.split(/[.!?;,\n]/u).some(clause => /пробн/iu.test(clause) && clause.includes('-П'))
}

function verifyContext(inputRules: unknown, expected: RuleItem[]) {
  ok(Array.isArray(inputRules) && inputRules.length === expected.length && expected.every(note =>
    inputRules.some(item => item.ruleId === note.ruleId && item.text === note.text && item.enabled === true
      && item.version === note.version && item.sectionId === note.sectionId)),
  'В контексте модели должны быть только действующие правила своего раздела и профиля')
}

function verifySearch(turn: DialogueTurn, note: RuleItem) {
  type Hit = { id: string, sectionId: string | null, title: string, preview: string, enabled: boolean, version: number }
  const searches = turn.steps.filter(step => step.name === 'searchNotes' && step.ok).flatMap(({ result }) => {
    if (typeof result !== 'object' || result === null || !('total' in result) || !('items' in result) || !Array.isArray(result.items)) return []
    return [{ total: result.total, items: result.items as Hit[] }]
  })
  ok(searches.some(({ total, items }) => {
    const [hit] = items
    return total === 1 && items.length === 1 && hit && hit.id === note.ruleId && hit.sectionId === note.sectionId
      && hit.title === note.title && hit.version === note.version && hit.enabled === false && hit.preview === note.text.slice(0, 160)
  }),
  'Успешный полнотекстовый поиск должен вернуть текущую запись из группы «По запросу» из PostgreSQL')
  ok(searches.every(({ items }) => items.every(hit => hit.sectionId === note.sectionId || hit.sectionId === null)),
    'Полнотекстовый поиск вернул запись из памяти соседнего раздела')
}

export const notesScenario: DialogueScenario = {
  dialogue: 'notes-lifecycle',
  name: 'Создание и поиск записи в памяти, переключение учёта',
  phrases,
  stepNames: [
    'Создание выключенного правила в памяти', 'Дополнение записи в памяти', 'Полнотекстовый поиск в новом чате',
    'Включение постоянного учёта', 'Выключение учёта с сохранением в памяти',
  ],
  readOnly: [2],
  stopOnFailure: true,
  async setup(pool) {
    const { refs } = await applyPlan([
      { op: 'createSection', name: 'Мастерская', ref: 'workshop' },
      { op: 'createSection', name: 'Лаборатория', ref: 'neighbor' },
    ], { pool, clientId: fixtureId, source: 'Вымышленные разделы для проверки памяти' })
    await db(pool).insert(rules).values(controlNotes(refs.workshop!, refs.neighbor!)
      .map(({ ruleId, ...note }) => ({ id: ruleId, ...note })))
  },
  async chatTarget(pool, index) {
    const { workshop } = await notesRefs(pool)
    return index === 2 ? { sectionId: workshop, chatId: null } : { sectionId: workshop }
  },
  async verify(pool, index, turns, note) {
    const { workshop, neighbor } = await notesRefs(pool)
    const turn = turns[index]!
    const expectedControls = controlNotes(workshop, neighbor)
    const [notes, changes, creation, storedNotes, [message]] = await Promise.all([
      listRules({ pool }), changesForTurn(pool, turn.messageId), changesForTurn(pool, turns[0]!.messageId),
      db(pool).select({ id: rules.id, archived: rules.archived }).from(rules),
      db(pool).select({ chatId: messages.chatId }).from(messages).where(eq(messages.id, turn.messageId)),
    ])
    // Протокол содержит только сведения из временной вымышленной базы.
    for (const { kind, before, after } of changes) {
      if (kind === 'rule' && 'text' in after) {
        note(`Запись в памяти ${before ? 'изменена' : 'создана'}: «${after.title}», версия ${after.version}, учёт ${after.enabled ? 'вкл' : 'выкл'}. ${JSON.stringify(after.text)}`)
      }
    }
    const [created] = creation
    ok(creation.length === 1 && created?.kind === 'rule' && !created.before,
      'Журнал первого хода должен подтвердить создание одной записи в памяти')
    const subject = notes.find(item => item.sectionId === workshop && item.ruleId === created?.after.id)
    ok(subject && subject.title.trim() && subject.createdBy === 'ai',
      'Запись в памяти должна остаться в Мастерской с исходным ID')
    ok(notes.length === expectedControls.length + 1 && storedNotes.length === notes.length && storedNotes.every(item => !item.archived)
      && expectedControls.every(expected => notes.some(actual => isDeepStrictEqual(actual, expected))),
    'Изменились контрольные записи в памяти профиля или соседнего раздела либо появился дубль')
    const version = [1, 2, 2, 3, 4][index]
    ok(subject.version === version && subject.enabled === (index === 3),
      'Неверная версия записи в памяти или признак её учёта как правила')
    ok(hasCodes(subject.text) && subject.text.includes('`КР-17`') && subject.text.includes('`СТ-42`')
      && (index === 0 ? !hasSuffix(subject.text) : hasSuffix(subject.text) && subject.text.includes('`-П`')),
    'Запись в памяти потеряла исходную кодировку материалов, Markdown или добавленный суффикс')

    if (index === 2) {
      ok(changes.length === 0 && turn.input?.history.length === 1
        && turn.input.history[0]?.role === 'user' && turn.input.history[0].content === phrases[2],
      'Поиск должен пройти в чистом чате раздела без записи и предыдущих реплик')
      verifySearch(turn, subject)
      ok(turn.reply?.resultKind === 'answer' && hasCodes(turn.reply.text) && hasSuffix(turn.reply.text),
        'Ответ поиска должен передать обе кодировки и суффикс пробных образцов')
      note('Полнотекстовый поиск в новом чате вернул запись из памяти. Ответ включает исходные и добавленные сведения.')
    }
    else {
      const [change] = changes
      ok(changes.length === 1 && change?.kind === 'rule' && change.after.id === subject.ruleId
        && 'enabled' in change.after && change.after.enabled === subject.enabled && change.after.version === subject.version
        && change.after.text === subject.text && change.after.title === subject.title && change.after.sectionId === workshop,
      'Ход должен изменить только ту же запись в памяти Мастерской')
      if (index > 0) {
        const { before } = change
        ok(before && 'enabled' in before && before.id === subject.ruleId && before.version === subject.version - 1
          && before.title === subject.title && before.enabled === (index === 4),
        'Обновление должно продолжить предыдущую версию той же записи в памяти')
        ok(index === 1 ? subject.text.includes(before.text) && subject.text !== before.text : subject.text === before.text,
          'Дополнение должно сохранить прежний Markdown, а переключение учёта должно сохранить весь текст')
      }
      note(`Запись в памяти сохранила ID и Markdown. Версия ${subject.version}, учёт ${subject.enabled ? 'включён' : 'выключен'}.`)
    }

    ok(message && turn.input, 'Нет сохранённого сообщения или первоначальных данных модели')
    const profileRules = expectedControls.filter(item => item.enabled && item.sectionId === null)
    const modelData = JSON.parse(turn.input.data) as { sectionId: string, rules: unknown }
    ok(modelData.sectionId === workshop, 'Модель получила контекст другого раздела')
    verifyContext(modelData.rules, index === 4 ? [...profileRules, { ...subject, enabled: true, version: subject.version - 1 }] : profileRules)
    const scoped = await listRules({ pool, scope: { chatId: message.chatId, sectionId: workshop }, onlyEnabled: true })
    verifyContext(ruleContext(scoped), subject.enabled ? [...profileRules, subject] : profileRules)
  },
}
