import { randomUUID } from 'node:crypto'
import { fromDate, toCalendarDate } from '@internationalized/date'
import type { Pool } from 'pg'
import { applyPlan, readOverview, runQuery } from '../server/engine'
import { formatCell } from '../shared/format'
import { expect, openApp, openSection, test } from './server'

const timeZone = 'Europe/Moscow'
const rub = (amount: string) => ({ amount, currency: 'RUB' })
const serviceFields = ['Остаток, отметка', 'Остаток, на момент', 'Остаток, оценка', 'Вне итогов']

async function seedDisplay(pool: Pool, now: Date) {
  // При сохранении по HTTP сервер сравнивает дату плана со своими часами.
  const day = toCalendarDate(fromDate(now, timeZone))
  const entered = day.subtract({ days: 6 }).toDate(timeZone)
  const context = (at = now) => ({ pool, timeZone, now: at, clientId: randomUUID(), source: 'Учёт расходов на поездку' })
  const { groupId, refs } = await applyPlan([
    { op: 'createSection', name: 'Поездка', ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Операции', ref: 'events' },
    { op: 'createCollection', sectionId: '$section', name: 'Расчёты', ref: 'objects' },
    { op: 'createCollection', sectionId: '$section', name: 'Счета', ref: 'accounts' },
    { op: 'addField', collectionId: '$accounts', name: 'Название', type: 'text', ref: 'accountName' },
    { op: 'setTitleField', collectionId: '$accounts', fieldId: '$accountName' },
    { op: 'addField', collectionId: '$objects', name: 'Название', type: 'text', ref: 'name' },
    { op: 'setTitleField', collectionId: '$objects', fieldId: '$name' },
    { op: 'addField', collectionId: '$objects', name: 'Остаток', type: 'money', ref: 'balance' },
    { op: 'addField', collectionId: '$objects', name: 'Ставка', type: 'decimal', unit: '%', ref: 'rate' },
    { op: 'addField', collectionId: '$events', name: 'Дата', type: 'date', ref: 'day' },
    { op: 'addField', collectionId: '$events', name: 'Сумма', type: 'money', ref: 'amount' },
    { op: 'addField', collectionId: '$events', name: 'Расчёт', type: 'link', targetCollectionId: '$objects', ref: 'object' },
    { op: 'addField', collectionId: '$events', name: 'Откуда', type: 'link', targetCollectionId: '$accounts', ref: 'from' },
    { op: 'addField', collectionId: '$events', name: 'Куда', type: 'link', targetCollectionId: '$accounts', ref: 'to' },
    { op: 'setEvent', collectionId: '$events', event: {
      dateFieldId: '$day', valueFieldId: '$amount', labelFieldId: '$object', transfer: { fromFieldId: '$from', toFieldId: '$to' },
    } },
    { op: 'createRecord', collectionId: '$accounts', values: { $accountName: 'Основной счёт' }, ref: 'bank' },
    { op: 'createRecord', collectionId: '$accounts', values: { $accountName: 'На поездку' }, ref: 'reserve' },
    { op: 'createRecord', collectionId: '$objects', values: { $name: 'Сборы', $balance: rub('4715'), $rate: '12' }, ref: 'fee' },
    { op: 'createRecord', collectionId: '$objects', values: { $name: 'Отель', $balance: rub('39500'), $rate: '15' }, ref: 'hotel' },
  ], context(entered))
  await pool.query('update app.change_groups set created_at = $1 where id = $2', [entered.toISOString(), groupId])
  const { refs: tracked } = await applyPlan([
    { op: 'trackValue', fieldId: refs.balance!, sourceCollectionId: refs.events!, linkFieldId: refs.object!,
      operation: 'subtract', ref: 'tracked', parts: { names: ['Проценты', 'Основная часть'], rateFieldId: refs.rate!, divisor: '1200', scale: 2 } },
    { op: 'createRecord', collectionId: refs.events!, values: {
      [refs.day!]: day.subtract({ days: 1 }).toString(), [refs.from!]: refs.bank!, [refs.object!]: refs.fee!,
      [refs.amount!]: rub('-210'), $trackedFirst: rub('10'), $trackedSecond: rub('200'),
    } },
    { op: 'createRecord', collectionId: refs.events!, values: {
      [refs.day!]: day.toString(), [refs.from!]: refs.bank!, [refs.to!]: refs.reserve!, [refs.amount!]: rub('-10500'),
    } },
    { op: 'createRecord', collectionId: refs.events!, ref: 'planned', excludeFromTotals: true, values: {
      [refs.day!]: day.add({ days: 2 }).toString(), [refs.from!]: refs.reserve!, [refs.object!]: refs.hotel!,
      [refs.amount!]: rub('-9400.71'), $trackedEstimate: true,
    } },
  ], context())
  return { refs: { ...refs, ...tracked }, entered }
}

test('события в обзоре, таблице и карточках отделяют план от факта и сохраняют поля записи', async ({ app, page, isMobile }) => {
  const now = new Date()
  const { refs, entered } = await seedDisplay(app.pool, now)
  await page.route(app.origin + '/api/query', async (route) => {
    await route.fulfill({ json: await runQuery(route.request().postDataJSON(), { pool: app.pool, now, timeZone }) })
  })
  await page.route(app.origin + '/api/overview*', async (route) => {
    const sectionId = new URL(route.request().url()).searchParams.get('sectionId') ?? undefined
    await route.fulfill({ json: await readOverview({ pool: app.pool, sectionId, now, timeZone }) })
  })
  await page.clock.setFixedTime(now)
  await openApp(page, app)
  await openSection(page, 'Поездка')
  const overview = page.getByTestId('section-overview')
  const latest = overview.getByRole('article', { name: 'Последние записи', exact: true })
  const route = 'Основной счёт → На поездку'
  await expect(latest.getByRole('listitem')).toHaveCount(2)
  await expect(latest.getByText(route, { exact: true })).toBeVisible()
  await expect(latest.getByText('Сборы', { exact: true })).toBeVisible()
  await expect(latest.getByText('Отель', { exact: true })).toHaveCount(0)
  await expect(latest.getByRole('img', { name: 'План', exact: true })).toHaveCount(0)
  for (const name of serviceFields) await expect(overview.getByText(name, { exact: true })).toHaveCount(0)

  const records = page.getByTestId('records')
  const rows = isMobile ? records.getByTestId('record') : records.getByRole('row').filter({ has: page.getByTestId('record-actions') })
  const row = (title: string) => rows.filter({ has: page.getByText(title, { exact: true }) })
  await page.getByRole('tab', { name: 'Операции', exact: true }).click()
  await expect(rows).toHaveCount(3)
  const planned = row('Отель')
  const actual = row('Сборы')
  const transfer = row(route)
  await expect(planned.getByText('−9 400,71 ₽', { exact: true })).toBeVisible()
  await expect(planned.getByRole('img', { name: 'План', exact: true })).toBeVisible()
  await expect(actual.getByText('−210 ₽', { exact: true })).toBeVisible()
  await expect(actual.getByRole('img', { name: 'План', exact: true })).toHaveCount(0)
  await expect(transfer.getByText(route, { exact: true })).toBeVisible()
  for (const name of serviceFields) await expect(records.getByText(name, { exact: true })).toHaveCount(0)
  if (isMobile) {
    for (const part of ['493,75 ₽', '8 906,96 ₽']) await expect(planned.getByText(part, { exact: true })).toHaveCount(0)
    for (const part of ['10 ₽', '200 ₽']) await expect(actual.getByText(part, { exact: true })).toHaveCount(0)
  }

  const dialog = page.getByRole('dialog', { name: 'Изменить запись', exact: true })
  const save = dialog.getByRole('button', { name: 'Сохранить', exact: true })
  await (isMobile ? planned : planned.getByTestId('record-actions')).click()
  for (const name of ['Проценты', 'Основная часть', 'Вне итогов']) {
    await expect(dialog.getByText(name, { exact: true })).toBeVisible()
  }
  await expect(dialog.getByRole('combobox', { name: 'Вне итогов', exact: true })).toHaveText('Да')
  await expect(dialog.getByText('Остаток, оценка', { exact: true })).toHaveCount(0)
  await dialog.getByLabel('Сумма', { exact: true }).fill('-9401,71')
  await save.click()
  await expect(dialog).toBeHidden()
  await expect(planned.getByText('−9 401,71 ₽', { exact: true })).toBeVisible()
  const clock = { pool: app.pool, now, timeZone }
  expect((await runQuery({ collectionId: refs.events, recordIds: [refs.planned], select: [
    { key: 'amount', field: { fieldId: refs.amount } },
    { key: 'estimated', field: { fieldId: refs.trackedEstimate } },
  ] }, clock)).rows).toMatchObject([{ amount: rub('-9401.71'), estimated: true }])

  await page.getByRole('tab', { name: 'Расчёты', exact: true }).click()
  await expect(rows).toHaveCount(2)
  const object = row('Сборы')
  await expect(object.getByText('4 515 ₽', { exact: true })).toBeVisible()
  await expect(object.getByText('4 715 ₽', { exact: true })).toHaveCount(0)
  const baselineTime = formatCell(entered.toISOString(), { type: 'datetime', unit: null }, timeZone)
  await expect(object.getByText(baselineTime, { exact: true })).toHaveCount(0)
  for (const name of serviceFields) await expect(records.getByText(name, { exact: true })).toHaveCount(0)

  await (isMobile ? object : object.getByTestId('record-actions')).click()
  await expect(dialog.getByLabel('Название', { exact: true })).toHaveValue('Сборы')
  await expect(dialog.getByText('Остаток, отметка', { exact: true })).toHaveCount(0)
  await expect(dialog.getByText('Остаток, на момент', { exact: true })).toHaveCount(0)
  await dialog.getByLabel('Название', { exact: true }).fill('Сборы за оформление')
  await save.click()
  await expect(dialog).toBeHidden()
  await expect(row('Сборы за оформление').getByText('4 515 ₽', { exact: true })).toBeVisible()
  const { rows: [saved] } = await runQuery({ collectionId: refs.objects, recordIds: [refs.fee], select: [
    { key: 'value', field: { fieldId: refs.trackedValue } },
    { key: 'at', field: { fieldId: refs.trackedAt } },
  ] }, clock)
  expect(saved?.value).toEqual(rub('4715'))
  expect(Date.parse(String(saved?.at))).toBe(entered.getTime())
})
