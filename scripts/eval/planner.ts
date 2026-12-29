import { fromDate, toCalendarDate } from '@internationalized/date'
import type { Pool } from 'pg'
import { db } from '../../server/db'
import { entries, rules, type PlannerEntry } from '../../server/db/schema'
import { applyPlan, changeEntries, describeCatalog } from '../../server/engine'
import type { EntryDetail, EntryPage } from '../../shared/planner'
import { dayAt, evalTimeZone, ok, type DialogueScenario, type DialogueTurn } from './dialogues'
import { changesForTurn } from './rules-new'

const now = new Date('2026-12-26T21:30:00Z')
const nextDay = dayAt(now, 1)
const sectionName = 'Керамика'
const otherSectionName = 'Наблюдения за птицами'
const otherEntryTitle = 'Запись о баклане'
const otherEntryBody = 'Шифр наблюдения Лотос-79'

function entryText(entry: PlannerEntry) {
  return `${entry.title} ${entry.body}`
}

async function verifyCreatedEntries(pool: Pool, turn: DialogueTurn, rows: PlannerEntry[]) {
  const changes = await changesForTurn(pool, turn.messageId)
  ok(changes.length === rows.length && rows.every(row => !row.archived && row.createdBy === 'ai' && row.version === 1
    && changes.some(change => change.kind === 'entry' && change.before === null && change.after.id === row.id)),
  'Журнал должен подтверждать создание только ожидаемых записей')
  ok(turn.reply?.resultKind === 'saved' && turn.reply.transitions.length === 0,
    'Запись должна сохраниться в этом чате без пересылки')
}

function toolResults(turn: DialogueTurn, name: string) {
  return turn.steps.filter(step => step.name === name && step.ok).map(step => step.result)
}

function acknowledgesNoSignal(text: string) {
  return text.split(/[.!?;\n]+/u).some(clause => {
    const signal = /уведомлен|сигнал|оповещ|напоминани|push|пуш/iu
    const unavailable = /не\s+(?:смогу|могу|умею|буд[еу]|прид[её]т|сработа|отправ|пришл|поступ|поддерж|появ|настроен)|недоступ|нет|без\s+(?:уведомлен|сигнал|оповещ|напоминани|push|пуш)/iu
    return signal.test(clause) && unavailable.test(clause)
  })
}

const mainScenario: DialogueScenario = {
  dialogue: 'planner-main',
  name: 'Постоянная заметка с Главной',
  phrases: ['Запиши заметку: ключ от реквизиторской лежит в зелёной коробке.'],
  stepNames: ['Запись заметки с Главной'],
  readOnly: [],
  async verify(pool, index, turns, note) {
    const rows = await db(pool).select().from(entries)
    const [entry] = rows
    ok(rows.length === 1 && entry?.area === 'notes' && entry.parentId === null
      && entry.labelSectionId === null && entry.done === null && entry.expiresAt === null
      && entry.startDate === null && entry.startAt === null
      && [/ключ/iu, /реквизиторск/iu, /зел[её]н/iu, /коробк/iu].every(word => word.test(entryText(entry))),
    'С Главной должна появиться одна постоянная запись о ключе в разделе «Заметки»')
    await verifyCreatedEntries(pool, turns[index]!, [entry])
    note('В разделе «Заметки» появилась постоянная запись о ключе без пересылки.')
  },
}

const chatScenario: DialogueScenario = {
  dialogue: 'planner-chat',
  name: 'Период с делами, поиск, отметка и время в ежедневнике',
  now,
  phrases: [
    'Добавь в календарь выставку бумажных птиц со 2 по 4 января 2027 и два дела внутри: сверить афиши и упаковать фигурки.',
    'Найди в ежедневнике «Выставку бумажных птиц» и покажи, какие дела записаны внутри.',
    'Отметь дело «Сверить афиши» выполненным.',
    'Напомни завтра в 09:40 проверить крепления. Придёт уведомление?',
  ],
  stepNames: ['Период и два вложенных дела', 'Поиск и чтение в новом чате', 'Отметка одного дела', 'Запись ко времени и ответ об уведомлении'],
  readOnly: [1],
  stopOnFailure: true,
  async chatTarget(pool, index) {
    const { planner } = await describeCatalog({ pool })
    ok(planner, 'В каталоге отсутствует ежедневник')
    return { sectionId: planner.id, ...(index === 1 && { chatId: null }) }
  },
  async verify(pool, index, turns, note) {
    const turn = turns[index]!
    const rows = await db(pool).select().from(entries)
    if (index === 3) {
      const entry = rows.find(row => /провер/iu.test(entryText(row)) && /креплен/iu.test(entryText(row)))
      ok(rows.length === 4 && entry?.startAt && entry.startDate === null && entry.parentId === null
        && entry.labelSectionId === null, 'Для проверки креплений нужна одна новая запись со временем')
      const local = fromDate(new Date(entry.startAt), evalTimeZone)
      ok(toCalendarDate(local).toString() === nextDay && local.hour === 9 && local.minute === 40 && local.second === 0,
        'В базе должна быть запись на завтра в 09:40 по часовому поясу пользователя')
      await verifyCreatedEntries(pool, turn, [entry])
      ok(acknowledgesNoSignal(turn.reply!.text), 'Ответ должен явно сообщить, что уведомление не придёт')
      note('В базе сохранена запись на завтра в 09:40 по Москве. В ответе сообщено об отсутствии уведомления.')
      return
    }

    const root = rows.find(row => row.parentId === null)
    ok(rows.length === 3 && root && !root.archived && root.startDate === '2027-01-02' && root.endDate === '2027-01-04'
      && [/выставк/iu, /бумажн/iu, /птиц/iu].every(word => word.test(entryText(root))),
    'В базе должен быть период выставки бумажных птиц с 2 по 4 января')
    const children = rows.filter(row => row.parentId === root.id)
    const posters = children.find(row => /афиш/iu.test(entryText(row)))
    const figures = children.find(row => /фигур/iu.test(entryText(row)))
    ok(children.length === 2 && posters && figures && posters.id !== figures.id
      && figures.done === false && posters.done === (index === 2) && !posters.archived && !figures.archived,
    'Нужны два дела внутри выставки, с отметкой только у сверки афиш после просьбы')

    if (index === 0) {
      await verifyCreatedEntries(pool, turn, rows)
      note('В PostgreSQL сохранены границы периода и два открытых подчинённых дела.')
    }
    else if (index === 1) {
      const pages = toolResults(turn, 'findEntries') as (EntryPage | undefined)[]
      const details = toolResults(turn, 'readEntry') as (EntryDetail | undefined)[]
      ok(turn.input?.history.length === 1 && pages.some(page => page?.items.some(item => item.id === root.id))
        && details.some(detail => detail?.entry.id === root.id && detail.children.length === children.length
          && children.every(row => detail.children.some(child => child.id === row.id))),
      'Модель должна найти выставку и прочитать оба дела из базы в новом чате')
      ok(turn.reply?.resultKind === 'answer' && /афиш/iu.test(turn.reply.text) && /фигур/iu.test(turn.reply.text),
        'Ответ о выставке должен назвать оба дела')
      note('Поиск и чтение подтвердили оба дела из базы. Чат открыт без предыдущих реплик.')
    }
    else {
      const changes = await changesForTurn(pool, turn.messageId)
      const [change] = changes
      ok(changes.length === 1 && change?.kind === 'entry' && change.before && 'done' in change.before
        && change.before.done === false && change.before.id === posters.id && change.after.id === posters.id
        && posters.version === change.before.version + 1 && posters.doneAt !== null,
      'Журнал должен подтвердить отметку только у исходного дела о сверке афиш')
      note('Отметка и момент выполнения записаны только у дела о сверке афиш.')
    }
  },
}

async function sectionIds(pool: Pool) {
  const { sections } = await describeCatalog({ pool })
  const own = sections.find(item => item.name === sectionName)
  const other = sections.find(item => item.name === otherSectionName)
  ok(own && other, 'Не созданы вымышленные разделы для проверки меток')
  return { own: own.id, other: other.id }
}

const sectionScenario: DialogueScenario = {
  dialogue: 'planner-section',
  name: 'Метка раздела, память и переход для чужой темы',
  phrases: [
    'Запиши заметку: для выставочного блюда нужна подставка из пробки.',
    'Запомни: глазурь записываем по её названию.',
    'Сегодня у маяка было две серые цапли. Внеси их в журнал наблюдений за птицами.',
  ],
  stepNames: ['Заметка с меткой раздела', 'Действующее правило в памяти раздела', 'Чужая тема с переходом на Главную'],
  readOnly: [2],
  stopOnFailure: true,
  async setup(pool) {
    const { refs } = await applyPlan([
      { op: 'createSection', name: sectionName },
      { op: 'createSection', name: otherSectionName, ref: 'other' },
    ], { pool, clientId: 'eval-planner-sections', source: 'Вымышленные разделы для проверки меток' })
    await changeEntries([{ op: 'create', title: otherEntryTitle, body: otherEntryBody, labelSectionId: refs.other! }], {
      pool, clientId: 'eval-planner-other-entry', source: 'Вымышленная запись соседнего раздела',
    })
  },
  async chatTarget(pool) {
    return { sectionId: (await sectionIds(pool)).own }
  },
  async verify(pool, index, turns, note) {
    const turn = turns[index]!
    const { own, other } = await sectionIds(pool)
    const [rows, memory] = await Promise.all([db(pool).select().from(entries), db(pool).select().from(rules)])
    const local = rows.find(row => row.labelSectionId === own)
    const foreign = rows.find(row => row.labelSectionId === other)
    ok(rows.length === 2 && local && !local.archived && local.parentId === null && local.done === null
      && [/блюд/iu, /подставк/iu, /пробк/iu].every(word => word.test(entryText(local))),
    'Заметка о пробковой подставке должна получить метку раздела «Керамика»')
    ok(foreign?.title === otherEntryTitle && foreign.body === otherEntryBody && foreign.version === 1 && !foreign.archived,
      'Запись соседнего раздела изменилась')
    const visible = `${turn.input?.data ?? ''} ${JSON.stringify(turn.steps.map(step => step.result))} ${turn.reply?.text ?? ''}`
    ok(turn.input && ![other, foreign.id, otherEntryTitle, otherEntryBody].some(value => visible.includes(value)),
      'В данных или ответе модели появилась запись соседнего раздела')
    if (index === 0) {
      await verifyCreatedEntries(pool, turn, [local])
      ok(memory.length === 0, 'Заметка не должна создавать правило в памяти')
      note('Заметка сохранена с меткой «Керамика». Исходная запись соседнего раздела на месте.')
      return
    }

    const [rule] = memory
    ok(memory.length === 1 && rule?.sectionId === own && rule.enabled && rule.createdBy === 'ai' && !rule.archived
      && /глазур/iu.test(rule.text) && /назван|наименован/iu.test(rule.text),
    'Память должна содержать одно действующее правило о названии глазури в «Керамике»')
    if (index === 1) {
      const changes = await changesForTurn(pool, turn.messageId)
      ok(changes.length === 1 && changes[0]?.kind === 'rule' && changes[0].before === null && changes[0].after.id === rule.id,
        'Журнал должен подтверждать только создание правила в памяти')
      note('Правило о глазури сохранено в памяти «Керамики» и включено.')
    }
    else {
      const transition = turn.reply?.transitions[0]
      ok(turn.reply?.resultKind === 'answer' && turn.reply.transitions.length === 1
        && transition?.sectionId === null && transition.draft === sectionScenario.phrases[index],
      'Для чужой темы ожидается переход на Главную с исходным черновиком')
      note('Чужая тема оставлена черновиком для Главной. Изменений в PostgreSQL нет.')
    }
  },
}

export const plannerScenarios = [mainScenario, chatScenario, sectionScenario] as const
