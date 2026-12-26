import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { applyPlan, describeCatalog, runQuery, undoGroup } from '../server/engine'
import { useTestDatabase } from './database'
import type { ModelProvider } from '../server/assistant/provider'
import { evalTimeZone } from '../scripts/eval-dialogues'
import { eventDialogue } from '../scripts/eval-event-dialogue'
import { adaptExistingEvent, existingEventRefs, existingEventScenario } from '../scripts/eval-event-existing'
import { eventEvalNow, linked, rowsAt, rub, type FixtureRefs } from '../scripts/eval-events'
import { runEvaluation } from '../scripts/eval-runner'

it('переносит существующие данные одним планом и сохраняет отметки в договорах', async () => {
  let refs: FixtureRefs
  const historySeen: string[] = []
  const provider: ModelProvider = {
    start({ history, data, beginRequest }) {
      expect(JSON.parse(data).sectionId).toBe(refs.section)
      historySeen.push(...history.map(item => item.content))
      return {
        async step({ results }) {
          const finish = await beginRequest!({ model: 'test-model', startedAt: new Date() })
          await finish({ outcome: 'success', durationMs: 0 })
          if (!results.length) return { calls: [{ id: 'adapt', name: 'applyPlan', arguments: JSON.stringify({ commands: [
            ...adaptExistingEvent(refs),
            { op: 'rememberRule', sectionId: refs.section, title: 'Порядок списаний', text: 'Долг уменьшает только часть без процентов.' },
          ] }) }] }
          expect(JSON.parse(results[0]!.output).error).toBeUndefined()
          return { reply: { kind: 'saved', text: 'Сохранил.' }, calls: [] }
        },
      }
    },
  }
  const [result] = await runEvaluation({ provider, scenarios: [{
    ...existingEventScenario,
    async setup(pool) {
      await existingEventScenario.setup!(pool)
      refs = await existingEventRefs(pool)
    },
  }] })
  expect(historySeen).toEqual(existingEventScenario.phrases)
  expect(result).toMatchObject({ passed: true, steps: ['passed'] })
  expect(result?.transcript?.turns[0]?.modelSteps).toBe(2)
  expect(result?.usage?.[0]).toHaveLength(2)
  expect(result?.transcript?.turns[0]?.checks).toEqual(expect.arrayContaining([
    'Инструменты applyPlan=ok.',
    expect.stringContaining('Вызовов applyPlan 1, запросов к модели 2.'),
    expect.stringContaining('В журнале шесть операций'),
    expect.stringContaining('133 500 ₽'),
    expect.stringContaining('Остаток «Ипотека» сохранён в исходном столбце на дату ввода'),
    expect.stringContaining('Оба исходных платежа в календаре кредитной карты сохранены'),
  ]))
})

it.each([true, false])('выбирает поправку по БД и проверяет остатки в три даты, дубли в календаре — %s', async (duplicate) => {
  let refs: FixtureRefs
  let database: Parameters<typeof rowsAt>[0]
  const provider: ModelProvider = {
    start({ history }) {
      const step = history.filter(message => message.role === 'user').length
      return {
        async step({ results }) {
          if (results.length) {
            expect(JSON.parse(results[0]!.output).error).toBeUndefined()
            return { calls: [], reply: step === 4
              ? { kind: 'answer', text: 'Основной 133 500 ₽, резерв 51 568 ₽. Потрачено 3 500 ₽.' }
              : { kind: 'saved', text: 'Изменил.' } }
          }
          if (step === 4) return { calls: [{ id: 'check', name: 'runQuery', arguments: JSON.stringify({
            collectionId: refs.wallets, select: [{ key: 'total', field: { fieldId: refs.balance } }],
          }) }] }
          const commands = step === 1 ? adaptExistingEvent(refs) : []
          if (step === 1 && duplicate) commands.push({
            op: 'createRecord', collectionId: refs.schedule!, values: {
              [refs.dueDay!]: '2026-12-31', [refs.scheduleLoan!]: refs.parking!, [refs.dueAmount!]: rub('8365.42'),
            },
          })
          if (step === 2 && duplicate) {
            const rows = await rowsAt(database, refs, 'schedule', ['scheduleLoan'], eventEvalNow)
            const extra = rows.find(r => linked(r.scheduleLoan, refs.parking))!
            commands.push({ op: 'deleteRecord', collectionId: refs.schedule!, recordId: String(extra.id), expectedVersion: Number(extra.version) })
          }
          else if (step === 2 || step === 3) {
            const rows = await rowsAt(database, refs, 'ledger', ['loan'], eventEvalNow, { timeline: 'all' })
            const record = rows.find(r => step === 2 ? r.id === refs.wrongExpense : linked(r.loan, refs.parking))!
            commands.push({ op: 'updateRecord', collectionId: refs.ledger!, recordId: String(record.id), expectedVersion: Number(record.version),
              values: step === 2 ? { [refs.memo!]: 'Резерв' } : { [refs.day!]: '2026-12-30' } })
          }
          return { calls: [{ id: 'change', name: 'applyPlan', arguments: JSON.stringify({ commands }) }] }
        },
      }
    },
  }
  const [result] = await runEvaluation({ provider, scenarios: [{
    ...eventDialogue,
    async setup(pool) {
      database = pool
      await eventDialogue.setup!(pool)
      refs = await existingEventRefs(pool)
    },
  }] })
  expect(result?.transcript?.turns[1]?.user).toContain(duplicate ? 'Убери лишние' : 'Мобильный банк')
  expect(result, JSON.stringify(result?.transcript)).toMatchObject({ passed: true, steps: Array(4).fill('passed') })
})

const pool = useTestDatabase()

it('откатывает весь переход старого учёта при ошибке в последней строке, после успеха хватает одной отмены', async () => {
  await existingEventScenario.setup!(pool)
  const refs = await existingEventRefs(pool)
  const plans = adaptExistingEvent(refs)
  function ctx() {
    return { pool, clientId: randomUUID(), source: 'Исправление прошлой записи', now: eventEvalNow, timeZone: evalTimeZone }
  }
  async function snapshot() {
    const { collections, fields } = await describeCatalog({ pool })
    const values = await Promise.all(collections.map(async ({ id }) => {
      const select = fields.filter(f => f.collectionId === id).map(field => ({ key: field.id, field: { fieldId: field.id } }))
      const { rows } = await runQuery({ collectionId: id, select }, ctx())
      return rows.map(({ version: _version, ...row }) => row)
    }))
    return {
      values,
      fields: fields.map(({ version: _version, ...field }) => field),
      collections: collections.map(({ version: _version, ...collection }) => collection),
    }
  }
  const initial = await snapshot()
  const broken = [...plans, {
    op: 'createRecord', collectionId: refs.ledger, values: { [refs.value!]: rub('-20'), $baseFirst: rub('3'), $baseSecond: rub('10') },
  }]
  await expect(applyPlan(broken, ctx())).rejects.toMatchObject({ code: 'VALIDATION' })
  expect(await snapshot()).toEqual(initial)
  const { groupId } = await applyPlan(plans, ctx())
  await undoGroup(groupId, ctx())
  expect(await snapshot()).toEqual(initial)
})
