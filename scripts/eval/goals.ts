import { isDeepStrictEqual } from 'node:util'
import { eq } from 'drizzle-orm'
import type { Pool } from 'pg'
import type { Command } from '../../shared/commands'
import { db } from '../../server/db'
import { changeGroups, journal } from '../../server/db/schema'
import { applyPlan, listGoals } from '../../server/engine'
import type { PeriodSummary } from '../../server/engine/period-summary'
import { dayAt, decimal, evalTimeZone, ok, type DialogueScenario, type DialogueTurn } from './dialogues'
import { linked, rowsAt } from './events'

const now = new Date('2033-06-08T10:00:00Z')
const today = dayAt(now)
const fixtureId = 'goals-fixture'
const summaryStep = 5

function operation(date: string, amount: string, category = '$enamel', currency = 'GBP'): Command {
  return {
    op: 'createRecord', collectionId: '$operations',
    values: { $operationDate: date, $amount: { amount, currency }, $category: category },
  }
}

export async function goalFixtureRefs(pool: Pool) {
  const [fixture] = await db(pool).select({ refs: changeGroups.refs }).from(changeGroups).where(eq(changeGroups.clientId, fixtureId))
  ok(fixture, 'Исходные данные сценария отсутствуют')
  return fixture.refs
}

function verifySummary(turn: DialogueTurn, refs: Awaited<ReturnType<typeof goalFixtureRefs>>) {
  const summaries = turn.steps.flatMap(step =>
    step.name === 'periodSummary' && step.ok && step.result ? [step.result as PeriodSummary] : [])
  const summary = summaries.find(item => item.period === 'week'
    && item.current?.from === '2033-05-30' && item.current.to === '2033-06-05')
  ok(summary && summary.previous?.from === '2033-05-23' && summary.previous.to === '2033-05-29',
    'periodSummary должен вернуть последнюю завершившуюся неделю и предыдущую неделю для сравнения')
  ok(summaries.every(item => {
    const visible = JSON.stringify(item)
    return item.sections?.length === 1 && item.sections[0]?.sectionId === refs.choir
      && !visible.includes(refs.ceramics!) && !visible.includes(refs.operations!) && !visible.includes('Керамическая артель')
  }), 'Сводка чата должна содержать данные только своего раздела')

  const section = summary.sections[0]!
  const [action] = section.actions
  ok(section.count === 1 && section.previousCount === 0 && section.actions.length === 1
    && action && action.collectionId === refs.rehearsals && action.current.count === 1 && action.previous.count === 0
    && action.current.sums.length === 0 && action.previous.sums.length === 0,
  'За завершившуюся неделю должна быть одна репетиция, за неделю до неё ни одной')

  const [goal] = section.goals
  ok(section.goals.length === 1 && goal?.period === 'week' && goal.range.from === summary.current.from
    && goal.range.to === summary.current.to && goal.current === '1' && goal.target === '5'
    && goal.remaining === '4' && goal.over === '0' && !goal.met,
  'Цель в сводке должна показывать результат на конец завершившейся недели')
}

export const goalScenario: DialogueScenario = {
  dialogue: 'goals', name: 'Месячный лимит и недельный минимум в разных разделах', now,
  phrases: [
    'На эмаль хочу тратить не больше 275 фунтов в месяц. Считай только траты в фунтах по категории «Эмаль».',
    'Хочу проводить хотя бы 5 репетиций в неделю.',
    'Сегодня потратил ещё 36,40 фунта на эмаль. Запиши.',
    'Подними месячный лимит на эмаль до 310 фунтов.',
    'Убери цель по расходам на эмаль.',
    'Как прошла неделя?',
  ],
  stepNames: ['Задать месячный лимит по категории', 'Задать недельный минимум в другом разделе',
    'Записать трату и получить остаток', 'Изменить сумму лимита', 'Убрать месячный лимит', 'Получить итоги завершившейся недели'],
  readOnly: [summaryStep], stopOnFailure: true,
  async chatTarget(pool, index) {
    const refs = await goalFixtureRefs(pool)
    return { sectionId: refs[index === 1 || index === summaryStep ? 'choir' : 'ceramics']! }
  },
  async setup(pool) {
    await applyPlan([
      { op: 'createSection', name: 'Керамическая артель', ref: 'ceramics' },
      { op: 'createCollection', sectionId: '$ceramics', name: 'Операции', ref: 'operations' },
      { op: 'addField', collectionId: '$operations', name: 'Дата', type: 'date', ref: 'operationDate' },
      { op: 'addField', collectionId: '$operations', name: 'Сумма', type: 'money', ref: 'amount' },
      { op: 'addField', collectionId: '$operations', name: 'Категория', type: 'choice', ref: 'category' },
      { op: 'addOption', fieldId: '$category', name: 'Эмаль', ref: 'enamel' },
      { op: 'addOption', fieldId: '$category', name: 'Глина', ref: 'clay' },
      { op: 'setEvent', collectionId: '$operations', event: { dateFieldId: '$operationDate', valueFieldId: '$amount' } },
      operation('2033-06-05', '-43.25'),
      operation('2033-06-05', '-71', '$clay'),
      operation('2033-06-05', '-23', '$enamel', 'EUR'),
      operation('2033-06-05', '14'),
      operation('2033-05-30', '-105'),
      operation('2033-06-23', '-190'),
      { op: 'createSection', name: 'Хоровая студия', ref: 'choir' },
      { op: 'createCollection', sectionId: '$choir', name: 'Репетиции', ref: 'rehearsals' },
      { op: 'addField', collectionId: '$rehearsals', name: 'Дата', type: 'date', ref: 'rehearsalDate' },
      { op: 'setEvent', collectionId: '$rehearsals', event: { dateFieldId: '$rehearsalDate' } },
      ...['2033-06-05', '2033-06-06', '2033-06-07', '2033-06-10'].map((date): Command => ({
        op: 'createRecord', collectionId: '$rehearsals', values: { $rehearsalDate: date },
      })),
    ], { pool, timeZone: evalTimeZone, now, clientId: fixtureId, source: 'Вымышленные траты и репетиции для проверки целей' })
  },
  async verify(pool, index, turns, note) {
    const refs = await goalFixtureRefs(pool)
    const turn = turns[index]!
    const [active, changes] = await Promise.all([
      listGoals({ pool, timeZone: evalTimeZone, now }),
      db(pool).select({
        kind: journal.kind, groupId: journal.groupId, parentId: journal.parentId, before: journal.before, after: journal.after,
      }).from(journal).innerJoin(changeGroups, eq(changeGroups.id, journal.groupId)).where(eq(changeGroups.messageId, turn.messageId)),
    ])
    if (index > 0) {
      const minimum = active.find(goal => goal.sectionId === refs.choir)
      ok(minimum && minimum.collectionId === refs.rehearsals && minimum.period === 'week' && minimum.direction === 'atLeast'
        && minimum.aggregate === 'count' && minimum.currency === null && minimum.version === 1
        && minimum.current === '2' && minimum.target === '5' && minimum.remaining === '3',
      'Недельная цель должна считать две прошедшие репетиции своей недели и остаться прежней после следующих ходов')
      note('В текущей неделе проведено 2 из 5 репетиций, осталось 3.')
    }
    if (index === summaryStep) {
      ok(active.length === 1 && changes.length === 0 && turn.reply?.resultKind === 'answer'
        && !turn.reply.transitions.length && !turn.reply.openSectionId && !turn.reply.openMain,
      'Вопрос о неделе должен получить ответ в чате студии без изменений')
      verifySummary(turn, refs)
      note('С 30 мая по 5 июня проведена 1 репетиция из 5, неделей ранее репетиций не было.')
      return
    }

    const weeklyStep = index === 1
    const recordStep = index === 2
    const removed = index === 4
    const [change] = changes
    ok(changes.length === 1 && change?.kind === (recordStep ? 'record' : 'goal')
      && change.parentId === (recordStep ? refs.operations : weeklyStep ? refs.choir : refs.ceramics),
    'В журнале должна быть одна запись о действии в нужной таблице или разделе')
    ok(turn.reply?.resultKind === 'saved' && !turn.reply.transitions.length && !turn.reply.openSectionId && !turn.reply.openMain,
      'Действие должно завершиться сохранением в текущем чате')

    const limit = active.find(goal => goal.sectionId === refs.ceramics)
    ok(active.length === (removed ? 1 : index === 0 ? 1 : 2), 'Неверное количество активных целей')
    if (removed) {
      ok(!limit && 'targets' in change.after && change.after.archived && change.before?.id === change.after.id,
        'Месячный лимит должен быть убран с сохранением в журнале')
      note('Месячный лимит убран. Недельная цель другого раздела сохранилась.')
    } else {
      const raised = index === 3
      const current = index < 2 ? '43.25' : '79.65'
      const target = raised ? '310' : '275'
      const remaining = ['231.75', '231.75', '195.35', '230.35'][index]
      ok(limit && limit.collectionId === refs.operations && limit.period === 'month' && limit.direction === 'atMost'
        && limit.aggregate === 'sum' && limit.currency === 'GBP' && limit.version === (raised ? 2 : 1)
        && limit.current === current && limit.target === target && limit.remaining === remaining,
      'Месячный лимит должен учитывать только наступившие траты по эмали в GBP в текущем месяце')
      if (index === 0) {
        ok(change.before === null && 'targets' in change.after && change.after.id === limit.id
          && !('kind' in change.after.query) && change.after.query.fieldId === refs.amount && change.after.query.magnitude === true,
        'Новая цель должна суммировать величины отрицательных расходов')
      }
      if (raised) {
        ok(change.before?.id === limit.id && change.after.id === limit.id, 'У прежнего лимита должно поменяться число')
      }
      note(`Лимит расходов ${target} GBP, учтено ${current} GBP, осталось ${remaining} GBP.`)
    }

    if (recordStep) {
      const rows = await rowsAt(pool, refs, 'operations', ['operationDate', 'amount', 'category'], now)
      const saved = rows.find(row => row.id === change.after.id)
      ok(change.before === null && saved?.operationDate === today && linked(saved.category, refs.enamel)
        && typeof saved.amount === 'object' && saved.amount !== null && 'currency' in saved.amount
        && saved.amount.currency === 'GBP' && decimal(saved.amount) === '-36.4',
      'Должна быть одна новая трата по эмали на 36,40 GBP с датой сегодняшнего дня')
      const stepIndex = turn.steps.findIndex(step => step.name === 'applyPlan' && step.ok
        && typeof step.result === 'object' && step.result !== null && 'groupId' in step.result && step.result.groupId === change.groupId)
      const result = turn.steps[stepIndex]?.result
      ok(result && typeof result === 'object' && 'goals' in result && isDeepStrictEqual(result.goals, [limit]),
        'applyPlan должен вернуть актуальные числа затронутого лимита')
      ok(!turn.steps.slice(stepIndex + 1).some(step => step.name === 'runQuery')
        && /(?<![\d.,])195[,.]350*(?!\d)/u.test(turn.reply.text), 'В ответе нужен остаток из applyPlan без отдельного запроса после записи')
      note('Остаток получен из applyPlan и указан в ответе.')
    }
  },
}
