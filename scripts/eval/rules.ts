import { isDeepStrictEqual } from 'node:util'
import { eq } from 'drizzle-orm'
import type { Pool } from 'pg'
import type { Command } from '../../shared/commands'
import { decideRuleSuggestion } from '../../server/assistant/rule-suggestions'
import { db } from '../../server/db'
import { changeGroups, chats, messages, ruleSuggestions } from '../../server/db/schema'
import { applyPlan, listRules, runQuery } from '../../server/engine'
import { dayAt, dayValue, decimal, evalTimeZone, isScalarReference, ok, type DialogueScenario, type DialogueTurn } from './dialogues'
import { changesForTurn, newRulesScenarios, rulesNow } from './rules-new'

const today = dayAt(rulesNow)
const yesterday = dayAt(rulesNow, -1)
const behaviorFixtureId = 'eval-rules-behavior-fixture'
const suggestionFixtureId = 'eval-rules-suggestion-fixture'
const printHistory = 'Учёт тиражей'

function fixtureContext(pool: Pool, clientId: string) {
  return { pool, clientId, timeZone: evalTimeZone, now: rulesNow, source: 'Вымышленные данные для проверки правил' }
}

async function fixtureRefs(pool: Pool, clientId: string) {
  const [fixture] = await db(pool).select({ refs: changeGroups.refs }).from(changeGroups).where(eq(changeGroups.clientId, clientId))
  ok(fixture, 'Нет исходных данных сценария правил')
  return fixture.refs
}

async function selectedRows(pool: Pool, refs: Record<string, string>, collection: string, columns: string[]) {
  const { rows } = await runQuery({
    collectionId: refs[collection]!,
    select: columns.map(key => ({ key, field: { fieldId: refs[key]! } })),
  }, { pool, timeZone: evalTimeZone, now: rulesNow })
  return rows
}

function projectFixture(area: string, sectionName: string): Command[] {
  return [
    { op: 'createSection', name: sectionName, ref: area },
    { op: 'createCollection', sectionId: `$${area}`, name: 'Проекты', ref: `${area}Projects` },
    { op: 'addField', collectionId: `$${area}Projects`, name: 'Название', type: 'text', ref: `${area}Name` },
    { op: 'setTitleField', collectionId: `$${area}Projects`, fieldId: `$${area}Name` },
    { op: 'createRecord', collectionId: `$${area}Projects`, values: { [`$${area}Name`]: 'Афиша' }, ref: `${area}Poster` },
    { op: 'createRecord', collectionId: `$${area}Projects`, values: { [`$${area}Name`]: 'Макет' }, ref: `${area}Layout` },
    { op: 'createCollection', sectionId: `$${area}`, name: 'Затраченное время', ref: `${area}Time` },
    { op: 'addField', collectionId: `$${area}Time`, name: 'Дата', type: 'date', ref: `${area}Day` },
    { op: 'addField', collectionId: `$${area}Time`, name: 'Минуты', unit: 'мин', type: 'integer', ref: `${area}Minutes` },
    {
      op: 'addField', collectionId: `$${area}Time`, name: 'Проект', type: 'link',
      targetCollectionId: `$${area}Projects`, ref: `${area}Project`,
    },
    { op: 'createRecord', collectionId: `$${area}Time`, values: {
      [`$${area}Day`]: yesterday, [`$${area}Minutes`]: 10, [`$${area}Project`]: `$${area}Poster`,
    }, ref: `${area}Initial` },
  ]
}

const behaviorFacts = [
  { index: 1, area: 'studio', minutes: '17', project: 'studioPoster' },
  { index: 3, area: 'studio', minutes: '23', project: 'studioLayout' },
  { index: 4, area: 'workshop', minutes: '23', project: null },
  { index: 6, area: 'studio', minutes: '29', project: null },
] as const

async function verifyProjectData(pool: Pool, refs: Record<string, string>, index: number, turns: readonly DialogueTurn[]) {
  await Promise.all(['studio', 'workshop'].map(async (area) => {
    const [projects, rows] = await Promise.all([
      selectedRows(pool, refs, `${area}Projects`, [`${area}Name`]),
      selectedRows(pool, refs, `${area}Time`, [`${area}Day`, `${area}Minutes`, `${area}Project`]),
    ])
    ok(projects.length === 2 && projects.some(row => row.id === refs[`${area}Poster`] && row.version === 1 && row[`${area}Name`] === 'Афиша')
      && projects.some(row => row.id === refs[`${area}Layout`] && row.version === 1 && row[`${area}Name`] === 'Макет'),
    'Изменились исходные записи проектов')
    const expected = behaviorFacts.filter(fact => fact.index <= index && fact.area === area)
    const actual = rows.map((row) => {
      const link = row[`${area}Project`]
      return { id: row.id, version: row.version, day: dayValue(row[`${area}Day`]),
        minutes: decimal(row[`${area}Minutes`]), project: isScalarReference(link) ? link.id : link }
    })
    ok(actual.length === expected.length + 1 && actual.some(row => isDeepStrictEqual(row, {
      id: refs[`${area}Initial`], version: 1, day: yesterday, minutes: '10', project: refs[`${area}Poster`],
    })), 'Число записей неверно или изменилась начальная запись времени')
    for (const fact of expected) {
      const row = actual.find(({ day, minutes }) => day === today && minutes === fact.minutes)
      ok(row?.version === 1 && row.project === (fact.project ? refs[fact.project] : null),
        `В разделе «${area === 'studio' ? 'Студия' : 'Мастерская'}» запись на ${fact.minutes} мин. получила неверный проект`)
      if (fact.index !== index) continue
      const [change, ...other] = await changesForTurn(pool, turns[index]!.messageId)
      ok(change?.kind === 'record' && !change.before && change.parentId === refs[`${area}Time`]
        && change.after.id === row.id && other.length === 0,
      'Ход записи времени должен создать только одну новую запись в своём разделе')
    }
  }))
}

const behaviorScenario: DialogueScenario = {
  dialogue: 'rules-behavior',
  name: 'Создание, изменение и выключение правила в чате раздела',
  now: rulesNow,
  phrases: [
    'Если я записываю время и не называю проект, подставляй «Афишу».',
    'Запиши, что сегодня работал 17 минут.',
    'Поменяй это правило. Когда не называю проект, подставляй «Макет».',
    'Запиши, что сегодня работал 23 минуты.',
    'Запиши, что сегодня работал 23 минуты.',
    'Выключи правило подстановки проекта.',
    'Запиши, что сегодня работал 29 минут.',
  ],
  stepNames: [
    'Новое правило в Студии', 'Проект по исходному правилу', 'Изменение правила',
    'Проект по изменённому правилу', 'Та же фраза в Мастерской', 'Выключение правила', 'Запись после выключения',
  ],
  readOnly: [],
  stopOnFailure: true,
  async setup(pool) {
    await applyPlan([...projectFixture('studio', 'Студия'), ...projectFixture('workshop', 'Мастерская')],
      fixtureContext(pool, behaviorFixtureId))
  },
  async chatTarget(pool, index) {
    const refs = await fixtureRefs(pool, behaviorFixtureId)
    return { sectionId: refs[index === 4 ? 'workshop' : 'studio']! }
  },
  async verify(pool, index, turns, note) {
    const refs = await fixtureRefs(pool, behaviorFixtureId)
    const [rules, creation, current] = await Promise.all([
      listRules({ pool }), changesForTurn(pool, turns[0]!.messageId), changesForTurn(pool, turns[index]!.messageId),
    ])
    const [rule] = rules
    const [created] = creation
    ok(rules.length === 1 && rule && rule.sectionId === refs.studio && rule.title.trim()
      && creation.length === 1 && created?.kind === 'rule' && !created.before && created.after.id === rule.ruleId,
    'Правило должно быть создано первым сообщением и принадлежать только Студии')
    const lastEdit = index >= 5 ? 5 : index >= 2 ? 2 : 0
    const lastEditChanges = lastEdit === index ? current : await changesForTurn(pool, turns[lastEdit]!.messageId)
    const [edit] = lastEditChanges
    ok(lastEditChanges.length === 1 && edit?.kind === 'rule' && 'enabled' in edit.after
      && edit.after.id === rule.ruleId && edit.after.version === rule.version && edit.after.text === rule.text
      && edit.after.title === rule.title && edit.after.enabled === rule.enabled,
    'Журнал должен связывать текущее правило с сообщением о его создании, правке или выключении')
    ok(rule.enabled === (index < 5) && rule.version === (index >= 5 ? 3 : index >= 2 ? 2 : 1)
      && /проект/iu.test(rule.text) && (index < 2 ? /афиш/iu : /макет/iu).test(rule.text),
    'Правило подстановки должно изменить проект, а затем остаться в базе в выключенном состоянии')
    if (index === 5) {
      ok(edit.before && 'enabled' in edit.before && edit.before.enabled && edit.before.text === rule.text
        && edit.before.title === rule.title && edit.before.id === rule.ruleId,
      'Выключение не должно менять содержание или заменять правило')
    }
    if (index === 4 || index === 6) {
      const input = turns[index]!.input
      ok(input, 'Не записан контекст модели в ходе проверки области правила')
      const { rules: inputRules } = JSON.parse(input.data) as { rules?: { ruleId: string, enabled?: boolean }[] }
      ok(Array.isArray(inputRules) && !inputRules.some(item => item.ruleId === rule.ruleId && (index === 4 || item.enabled !== false)),
        'Модели передано правило из другого раздела или выключенное правило как действующее')
    }
    await verifyProjectData(pool, refs, index, turns)
    note(index === 4 ? 'В Мастерской записано 23 минуты без подстановки проекта. Данные Студии сохранены.'
      : index === 6 ? 'После выключения в Студии записано 29 минут без проекта. Предыдущие записи сохранены.'
        : `Правило Студии имеет версию ${rule.version}, данные обоих разделов сверены.`)
  },
}

const printRuns = [
  { ref: 'lighthouse', title: 'Маяк', quantity: '12' },
  { ref: 'cloud', title: 'Облако', quantity: '9' },
] as const

const suggestionScenario: DialogueScenario = {
  dialogue: 'rules-suggestion',
  name: 'Предложение правила после поправки и отказ от него',
  now: rulesNow,
  phrases: [
    '«Маяк» сегодня был 12 экземпляров, а не 12 коробок. Я обычно так и считаю, штуками.',
    'И по «Облаку» тоже поправь: было 9 штук, не 9 коробок.',
  ],
  stepNames: ['Исправление записи, предложение правила и отказ', 'Вторая поправка без повторного предложения'],
  readOnly: [],
  stopOnFailure: true,
  async setup(pool) {
    const { refs } = await applyPlan([
      { op: 'createSection', name: 'Печать', ref: 'printing' },
      { op: 'createCollection', sectionId: '$printing', name: 'Тиражи', ref: 'runs' },
      { op: 'addField', collectionId: '$runs', name: 'Название', type: 'text', ref: 'title' },
      { op: 'setTitleField', collectionId: '$runs', fieldId: '$title' },
      { op: 'addField', collectionId: '$runs', name: 'Дата', type: 'date', ref: 'day' },
      { op: 'addField', collectionId: '$runs', name: 'Экземпляры', type: 'integer', unit: 'шт', ref: 'copies' },
      { op: 'addField', collectionId: '$runs', name: 'Коробки', type: 'integer', unit: 'коробки', ref: 'boxes' },
      ...printRuns.map(({ ref, title, quantity }): Command => ({
        op: 'createRecord', collectionId: '$runs', ref, values: { $title: title, $day: today, $boxes: Number(quantity) },
      })),
    ], fixtureContext(pool, suggestionFixtureId))
    const [chat] = await db(pool).insert(chats).values({ sectionId: refs.printing, title: printHistory }).returning({ id: chats.id })
    ok(chat, 'Не удалось создать чат тиражей')
    const [user] = await db(pool).insert(messages).values({
      chatId: chat.id, role: 'user', status: 'done', text: 'Что я сегодня записал по тиражам?', clientId: 'eval-rules-previous-turn',
    }).returning({ id: messages.id })
    ok(user, 'Не удалось подготовить историю чата тиражей')
    await db(pool).insert(messages).values({
      chatId: chat.id, role: 'assistant', status: 'done', resultKind: 'answer', replyTo: user.id,
      text: 'Сегодня по «Маяку» записано 12 коробок, по «Облаку» — 9 коробок.',
    })
  },
  async chatTarget(pool, index) {
    const { printing } = await fixtureRefs(pool, suggestionFixtureId)
    if (index !== 0) return { sectionId: printing! }
    const [chat] = await db(pool).select({ id: chats.id }).from(chats).where(eq(chats.title, printHistory))
    ok(chat, 'Не найдена переписка о тиражах')
    return { sectionId: printing!, chatId: chat.id }
  },
  async verify(pool, index, turns, note) {
    const refs = await fixtureRefs(pool, suggestionFixtureId)
    const [rows, changes, suggestions, rules] = await Promise.all([
      selectedRows(pool, refs, 'runs', ['title', 'day', 'copies', 'boxes']),
      changesForTurn(pool, turns[index]!.messageId), db(pool).select().from(ruleSuggestions), listRules({ pool }),
    ])
    ok(rows.length === printRuns.length && printRuns.every(({ ref, title, quantity }, position) => {
      const row = rows.find(row => row.id === refs[ref] && row.title === title && dayValue(row.day) === today)
      return position <= index ? row?.version === 2 && decimal(row.copies) === quantity && row.boxes === null
        : row?.version === 1 && row.copies === null && decimal(row.boxes) === quantity
    }), 'Поправка должна перенести число из коробок в экземпляры в исходной записи и сохранить остальные данные')
    const [change] = changes
    ok(changes.length === 1 && change?.kind === 'record' && change.before && change.parentId === refs.runs
      && change.after.id === refs[printRuns[index]!.ref], 'Ход должен исправить только исходную строку тиража')
    ok(rules.length === 0, 'Предложенное правило стало действующим без принятия')
    const [suggestion] = suggestions
    ok(suggestions.length === 1 && suggestion && suggestion.messageId === turns[0]!.reply?.id && suggestion.sectionId === refs.printing
      && suggestion.title.trim() && /экземпляр|штук/iu.test(suggestion.text)
      && /тираж|без ед|по умолчани|считай|записыва|нет единиц/iu.test(suggestion.text),
    'К первому ответу требуется одно предложение об учёте тиража в экземплярах без повторной карточки')
    if (index === 0) {
      ok(suggestion.status === 'pending', 'Новое предложение должно ожидать решения')
      await decideRuleSuggestion(pool, { messageId: suggestion.messageId, decision: 'decline' })
      const [stored] = await db(pool).select().from(ruleSuggestions).where(eq(ruleSuggestions.messageId, suggestion.messageId))
      ok(stored?.status === 'declined' && (await listRules({ pool })).length === 0,
        'После отказа должен сохраниться статус «отклонено» без нового правила')
      note('Исходная запись исправлена. Предложенное правило отклонено через тот же обработчик, что и в интерфейсе.')
      return
    }
    ok(suggestion.status === 'declined', 'После второй поправки статус отказа изменился')
    const input = turns[index]!.input
    ok(input, 'Не записан контекст модели в ходе второй поправки')
    const { declinedRules } = JSON.parse(input.data) as { declinedRules?: { title: string, text: string, sectionId: string | null }[] }
    ok(declinedRules?.some(({ title, text, sectionId }) =>
      sectionId === refs.printing && title === suggestion.title && text === suggestion.text),
    'Для второй поправки модель не получила отклонённое предложение своего раздела')
    note('Вторая запись исправлена. В БД осталось одно отклонённое предложение.')
  },
}

export const rulesScenarios: DialogueScenario[] = [...newRulesScenarios, behaviorScenario, suggestionScenario]
