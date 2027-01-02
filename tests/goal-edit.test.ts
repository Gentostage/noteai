import type { Pool } from 'pg'
import { expect, it } from 'vitest'
import type { FormulaPreviewRequest } from '../shared/formula-preview'
import { applyPlan, listGoals, readGoal, undoGroup } from '../server/engine'
import { previewFieldConversion } from '../server/engine/field-conversion/preview'
import { previewFormula } from '../server/engine/formula-preview'
import { capture, context, pack, privateStore, replace } from './restore-fixture'
import { withTemporaryDatabase } from './temp-db'

privateStore()

async function source(pool: Pool) {
  const now = new Date('2031-02-13T09:00:00Z')
  const ctx = () => ({ ...context(pool), now })
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Работы', ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Замеры', ref: 't' },
    { op: 'addField', collectionId: '$t', name: 'Момент', type: 'date', ref: 'd' },
    { op: 'addField', collectionId: '$t', name: 'Вход', type: 'decimal', unit: 'м', ref: 'a' },
    { op: 'addField', collectionId: '$t', name: 'Выход', type: 'decimal', unit: 'м', ref: 'b' },
    { op: 'addField', collectionId: '$t', name: 'Объём', type: 'decimal', unit: 'л', ref: 'u' },
    { op: 'addField', collectionId: '$t', name: 'Сумма', type: 'money', ref: 'sum' },
    { op: 'addField', collectionId: '$t', name: 'Вес', type: 'decimal', ref: 'w' },
    { op: 'setEvent', collectionId: '$t', event: { dateFieldId: '$d' } },
    { op: 'createRecord', collectionId: '$t', values: { $d: '2031-01-10', $a: '12', $b: '9' } },
    { op: 'createRecord', collectionId: '$t', values: { $d: '2031-02-07', $a: '14', $b: '11', $sum: { amount: '12', currency: 'CAD' } } },
  ], ctx())
  const preview = (text: string | undefined, patch: Partial<NonNullable<FormulaPreviewRequest['goal']>> = {}) =>
    previewFormula({
      sectionId: refs.s, goal: {
        kind: 'period', period: 'month', name: 'Ориентир', target: '16', direction: 'atLeast', ...patch,
      }, document: text ? { text, refs: [] } : undefined,
    }, ctx())
  return { ctx, preview, refs }
}

it('сохраняет историю чисел при смене источника, предупреждает о пересчёте и не принимает другую единицу или валюту', () =>
  withTemporaryDatabase(async pool => {
    const { ctx, preview, refs } = await source(pool)
    await applyPlan([{ op: 'createCollection', sectionId: refs.s, name: 'Объекты' }], ctx())
    const missingDate = await preview('КОЛИЧЕСТВО(Объекты)')
    expect(missingDate.problem?.message).toMatch(/«Объекты».*«Главная дата»/)
    expect(missingDate.goalCommand).toBeUndefined()
    expect((await preview('СУММ(Замеры.Вход) / 2')).problem?.message).toContain('одну')
    expect((await preview('СУММ(Замеры.Вход; этот месяц)')).problem?.message).toContain('Период')
    const original = await preview('СУММ(Замеры.Вход)')
    const { refs: ids } = await applyPlan([
      { ...original.goalCommand, ref: 'g' },
      { ...(await preview('СУММ(Замеры.Вес)', { target: '4.3', name: 'Вес' })).goalCommand, ref: 'decimal' },
      { ...(await preview('СУММ(Замеры.Сумма)', { name: 'Предел' })).goalCommand, ref: 'money' },
    ], ctx())
    const goalId = ids.g!
    await applyPlan([{ op: 'setGoalTarget', goalId, expectedVersion: 1, target: '18' }], ctx())
    const snapshot = () => readGoal({ goalId }, ctx())
    const before = await snapshot()
    const edit = { goalId, expectedVersion: 2, target: '20' }
    expect((await preview('СУММ(Замеры.Объём)', edit)).goalError).toContain('единицы')
    const bad = await preview('СУММ(Замеры.Сумма)', { goalId: ids.money, expectedVersion: 1, currency: 'EUR' })
    expect(bad.goalError).toContain('валюты')
    expect(bad.goalCommand).toBeUndefined()
    const count = await preview('КОЛИЧЕСТВО(Замеры)', { goalId: ids.decimal, expectedVersion: 1 })
    expect(count.goalError).toContain('дробные числа')
    expect(count.goalCommand).toBeUndefined()
    const changed = await preview('СУММ(Замеры.Выход)', { ...edit, direction: 'atMost', name: 'Новый' })
    expect(changed.goalWarning).toContain('пересчитаются')
    expect(changed.goal).toMatchObject({ current: '11', target: '20' })
    const update = await applyPlan([changed.goalCommand], ctx())
    expect((await snapshot()).history.slice(-2)).toMatchObject([{ target: '16', current: '9' }, { target: '20', current: '11' }])
    await expect(applyPlan([{ ...changed.goalCommand, expectedVersion: 3, settings: {
      name: 'Другой', direction: 'atMost', period: 'day', query: { collectionId: refs.t, aggregate: 'sum', fieldId: refs.u },
    } }], ctx())).rejects.toMatchObject({ code: 'VALIDATION' })
    await undoGroup(update.groupId, ctx())
    const after = await snapshot()
    expect(after.history).toEqual(before.history)
    expect(after.goal).toEqual({ ...before.goal, version: 4 })
  }))

it('читает прежнюю сумму по модулю одним блоком, восстанавливает обе цели и отвергает подложные начальное значение и версию', () =>
  withTemporaryDatabase(async pool => {
    const { ctx, preview, refs } = await source(pool)
    const result = await preview('СУММ(Замеры.Вход)', { kind: 'current', period: 'all', direction: 'atMost', target: '0' })
    const { refs: ids } = await applyPlan([
      { ...result.goalCommand, ref: 'current' },
      { op: 'createGoal', name: 'Модули', direction: 'atLeast', period: 'month', target: '40', ref: 'period',
        query: { collectionId: refs.t, aggregate: 'sum', fieldId: refs.b, magnitude: true } },
    ], ctx())
    const edit = { name: 'Объём за неделю', period: 'week', goalId: ids.period, expectedVersion: 1 }
    const original = await preview(undefined, { ...edit, period: 'month' })
    expect(original.document?.refs[0]?.kind).toBe('block')
    const changed = await previewFormula({ sectionId: refs.s, document: original.document,
      goal: { ...edit, kind: 'period', target: '37', direction: 'atMost' } }, ctx())
    expect(changed.goalCommand).toMatchObject({ settings: { query: { magnitude: true } } })
    await applyPlan([changed.goalCommand], ctx())
    const before = await listGoals(ctx())
    const { bytes, data, parts } = await capture(pool)
    await replace(pool, bytes)
    expect(await listGoals(ctx())).toEqual(before)
    const current = data.goals.find((row: { id: string }) => row.id === ids.current)
    const query = current.query
    expect(query).toMatchObject({ start: '26', kind: 'current' })
    await expect(applyPlan([{ ...result.goalCommand, query }], ctx())).rejects.toMatchObject({ code: 'VALIDATION' })
    data.goalTargets.push({ goalId: current.id, from: '2031-02-01', amount: '5' })
    await expect(replace(pool, await pack(data, parts))).rejects.toMatchObject({ code: 'VALIDATION' })
    data.goalTargets.pop()
    delete query.start
    await expect(replace(pool, await pack(data, parts))).rejects.toMatchObject({ code: 'VALIDATION' })
  }))

it.each(['current', 'period'] as const)('отмена смены источника %s не возвращает несовместимую с новым видом цель', kind =>
  withTemporaryDatabase(async pool => {
    const { ctx, preview, refs } = await source(pool)
    const settings = { kind, period: kind === 'period' ? 'month' : 'all' } as const
    const original = await preview('СУММ(Замеры.Вход)', settings)
    const { refs: ids } = await applyPlan([{ ...original.goalCommand, ref: 'g' }], ctx())
    const edit = await preview('СУММ(Замеры.Выход)', { ...settings, goalId: ids.g, expectedVersion: 1 })
    const changed = await applyPlan([edit.goalCommand], ctx())
    const input = { sectionId: refs.s, collectionId: refs.t, fieldId: refs.a, type: 'money', currency: 'CAD' }
    const { expectedVersion, revision, reason } = await previewFieldConversion(input, ctx())
    expect(reason).toBeUndefined()
    const conversion = await applyPlan([{ op: 'convertField', ...input, expectedVersion, revision }], ctx())
    await expect(undoGroup(changed.groupId, ctx())).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(await listGoals(ctx())).toMatchObject([{ unit: 'м', version: 2, current: kind === 'period' ? '11' : '20' }])
    await undoGroup(conversion.groupId, ctx())
    await undoGroup(changed.groupId, ctx())
    expect(await listGoals(ctx())).toMatchObject([{ unit: 'м', current: kind === 'period' ? '14' : '26' }])
  }))
