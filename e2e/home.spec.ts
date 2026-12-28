import { randomUUID } from 'node:crypto'
import { today } from '@internationalized/date'
import type { Pool } from 'pg'
import type { Command } from '../shared/commands'
import { applyPlan, changeWidgets, homeReader, listWidgets } from '../server/engine'
import { heldPhrase, heldReply } from './chat-scenario'
import { closeChat, expect, openApp, openChat, openSection, test } from './server'

const timeZone = 'Europe/Moscow'
const tripSection = 'Поездки и дальние маршруты'
const distantName = 'Подтверждение длинного маршрута по северному побережью'
const rub = (amount: string) => ({ amount, currency: 'RUB' })
const context = (pool: Pool) => ({ pool, timeZone, clientId: randomUUID(), source: 'Пример Главной' })

function namedTable(section: string, ref: string, name: string): Command[] {
  return [
    { op: 'createCollection', sectionId: section, name, ref },
    { op: 'addField', collectionId: `$${ref}`, name: 'Название', type: 'text', ref: `${ref}Title` },
    { op: 'setTitleField', collectionId: `$${ref}`, fieldId: `$${ref}Title` },
  ]
}

function numberWidget(sectionId: string, title: string, collectionId: string, fieldId: string) {
  return {
    op: 'create', sectionId, title, template: 'number', bindings: {
      value: { kind: 'query', query: { collectionId, aggregates: [{ key: 'total', op: 'sum', field: { fieldId } }] } },
    },
  }
}

async function seedSections(pool: Pool) {
  const localDay = today(timeZone)
  const day = (offset: number) => localDay.add({ days: offset }).toString()
  const past = Array.from({ length: 31 }, (_, i): Command => ({
    op: 'createRecord', collectionId: '$travel', values: {
      $travelTitle: `Дневник поездок ${i + 1}`, $travelDate: day(-4), $travelAmount: rub('90'),
    },
  }))
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Финансы', ref: 'finance' },
    { op: 'createSection', name: 'Зал', ref: 'gym' },
    { op: 'createSection', name: tripSection, ref: 'trip' },
    ...namedTable('$finance', 'financeRecords', 'Операции'),
    { op: 'addField', collectionId: '$financeRecords', name: 'Дата', type: 'date', ref: 'financeDate' },
    { op: 'addField', collectionId: '$financeRecords', name: 'Сумма', type: 'money', ref: 'financeAmount' },
    ...namedTable('$finance', 'dues', 'Обязательства'),
    { op: 'addField', collectionId: '$financeRecords', name: 'Обязательство', type: 'link', targetCollectionId: '$dues', ref: 'dueLink' },
    { op: 'addField', collectionId: '$dues', name: 'Дата', type: 'date', ref: 'dueDate' },
    { op: 'addField', collectionId: '$dues', name: 'Сумма', type: 'money', ref: 'dueAmount' },
    { op: 'setEvent', collectionId: '$financeRecords', event: { dateFieldId: '$financeDate', valueFieldId: '$financeAmount' } },
    { op: 'setEvent', collectionId: '$dues', event: { dateFieldId: '$dueDate', valueFieldId: '$dueAmount', obligation: {
      linkFieldId: '$dueLink', direction: 'negative',
    } } },
    ...namedTable('$gym', 'sessions', 'Тренировки'),
    { op: 'addField', collectionId: '$sessions', name: 'Когда', type: 'datetime', ref: 'sessionDate' },
    { op: 'addField', collectionId: '$sessions', name: 'Подходов', type: 'integer', ref: 'sets' },
    { op: 'setEvent', collectionId: '$sessions', event: { dateFieldId: '$sessionDate' } },
    ...namedTable('$trip', 'travel', 'Маршруты'),
    { op: 'addField', collectionId: '$travel', name: 'Дата', type: 'date', ref: 'travelDate' },
    { op: 'addField', collectionId: '$travel', name: 'Стоимость', type: 'money', ref: 'travelAmount' },
    { op: 'setEvent', collectionId: '$travel', event: { dateFieldId: '$travelDate', valueFieldId: '$travelAmount' } },
    { op: 'createRecord', collectionId: '$financeRecords', values: { $financeRecordsTitle: 'Обед', $financeDate: day(0), $financeAmount: rub('-450') } },
    { op: 'createRecord', collectionId: '$dues', ref: 'overdue', values: { $duesTitle: 'Взнос за воду', $dueDate: day(-2), $dueAmount: rub('1200') } },
    { op: 'createRecord', collectionId: '$sessions', ref: 'session', values: { $sessionsTitle: 'Тренировка', $sessionDate: day(1) + 'T19:00:00+03:00', $sets: 5 } },
    { op: 'createRecord', collectionId: '$travel', ref: 'tickets', values: { $travelTitle: 'Билеты', $travelDate: day(2), $travelAmount: rub('2800') } },
    { op: 'createRecord', collectionId: '$dues', ref: 'mortgage', values: { $duesTitle: 'Платёж за квартиру', $dueDate: day(3), $dueAmount: rub('38729') } },
    { op: 'createRecord', collectionId: '$sessions', ref: 'technique', values: { $sessionsTitle: 'Техника', $sessionDate: day(4) + 'T19:00:00+03:00', $sets: 3 } },
    { op: 'createRecord', collectionId: '$dues', ref: 'parking', values: { $duesTitle: 'Платёж за парковку', $dueDate: day(5), $dueAmount: rub('8365.42') } },
    { op: 'createRecord', collectionId: '$travel', ref: 'distant', values: { $travelTitle: distantName, $travelDate: day(6), $travelAmount: rub('12345678.90') } },
    ...past,
  ], context(pool))
  await changeWidgets([
    numberWidget(refs.finance!, 'Сумма операций', refs.financeRecords!, refs.financeAmount!),
    numberWidget(refs.finance!, 'Плановые платежи', refs.dues!, refs.dueAmount!),
    numberWidget(refs.gym!, 'Подходы', refs.sessions!, refs.sets!),
    ...['Стоимость маршрутов', 'Расходы на поездки', 'История закупок'].map(title =>
      numberWidget(refs.trip!, title, refs.travel!, refs.travelAmount!)),
  ], context(pool))
  const [financeCard] = await listWidgets({ ...context(pool), sectionId: refs.finance! })
  await changeWidgets([{
    op: 'pin', sectionId: refs.finance, widgetId: financeCard!.id, expectedVersion: financeCard!.version, pinned: true,
  }], context(pool))
  return refs
}

test('Пример на пустой Главной открывает черновик, свёрнутый чат сообщает об ответе', async ({ app, page }) => {
  await openApp(page, app)
  const home = page.getByTestId('home-page')
  const messages = page.getByTestId('chat-messages')
  const example = home.getByRole('button', { name: 'Создай раздел „Проекты“', exact: true })
  const input = page.getByRole('textbox', { name: 'Сообщение', exact: true })
  await expect(home.getByTestId('home-section')).toHaveCount(0)
  await expect(messages).toBeHidden()

  await example.press('Enter')
  await expect(messages).toBeVisible()
  await expect(input).toHaveValue('Создай раздел „Проекты“')
  await expect(input).toBeFocused()
  await expect(messages.getByTestId('user-message')).toHaveCount(0)

  await input.fill(heldPhrase)
  await closeChat(page)
  await openChat(page)
  await expect(input).toHaveValue(heldPhrase)
  await input.press('Enter')
  await app.draft
  const notice = page.getByTestId('composer').getByRole('status')
  try {
    await closeChat(page)
    await expect(messages).toBeHidden()
    await expect(notice).toHaveText('Ассистент отвечает…')
  }
  finally { await app.completeResponse() }
  await expect(notice).toHaveText('Есть ответ')
  await openChat(page)
  await expect(notice).toBeHidden()
  await expect(messages).toContainText(heldReply)
})

test('По местной полуночи Главная показывает следующий день и переносит событие в последние', async ({ app, page }) => {
  const before = new Date('2026-12-26T20:59:58Z')
  const midnight = new Date('2026-12-26T21:00:00Z')
  await applyPlan([
    { op: 'createSection', name: 'Черновики' },
    { op: 'createSection', name: 'Учёба', ref: 's' },
    ...namedTable('$s', 'tasks', 'Работы'),
    { op: 'addField', collectionId: '$tasks', type: 'date', name: 'День', ref: 'day' },
    { op: 'setEvent', collectionId: '$tasks', event: { dateFieldId: '$day' } },
    { op: 'createRecord', collectionId: '$tasks', values: { $tasksTitle: 'Рисунок', $day: '2026-12-27' } },
  ], { ...context(app.pool), now: before })
  let now = before
  const readHome = homeReader(app.pool, timeZone)
  await page.route(app.origin + '/api/home', async route => route.fulfill({ json: await readHome(now) }))
  await page.clock.install({ time: new Date('2026-12-26T20:59:00Z') })
  await page.clock.pauseAt(before)
  await openApp(page, app)

  const home = page.getByTestId('home-page')
  await expect(home.getByRole('heading', { level: 1 })).toHaveText('Суббота, 26 декабря')
  await expect(home.getByRole('button', { name: 'Открыть раздел «Черновики»', exact: true })).toBeVisible()
  await expect(home.getByTestId('home-upcoming-item')).toContainText('Рисунок')
  await expect(home.getByTestId('home-latest')).toHaveCount(0)

  now = midnight
  await page.clock.runFor(midnight.getTime() - before.getTime())
  await expect(home.getByRole('heading', { level: 1 })).toHaveText('Воскресенье, 27 декабря')
  await expect(home.getByTestId('home-upcoming')).toHaveCount(0)
  await expect(home.getByTestId('home-latest')).toContainText('Рисунок')
})

test('Главная открывает дальнее событие и исходные записи виджета', async ({ app, page }) => {
  const refs = await seedSections(app.pool)
  await openApp(page, app)
  const home = page.getByTestId('home-page')
  const section = (name: string) => home.getByTestId('home-section').filter({
    has: page.getByRole('button', { name: `Открыть раздел «${name}»`, exact: true }),
  })
  const finance = section('Финансы')
  const travel = section(tripSection)
  const financeCard = finance.getByRole('article', { name: 'Сумма операций', exact: true })
  const upcoming = home.getByRole('region', { name: 'Ближайшее', exact: true })
  const rows = upcoming.getByTestId('home-upcoming-item')
  const distant = rows.filter({ hasText: distantName })
  const tab = (name: string) => page.getByRole('tab', { name, exact: true })
  await expect(home.getByTestId('home-section')).toHaveCount(3)
  await expect(finance.getByTestId('home-latest')).toContainText('Обед')
  await expect(finance.getByRole('article')).toHaveCount(1)
  await expect(financeCard.getByText('−450 ₽', { exact: true })).toBeVisible()
  await expect(section('Зал').getByRole('article', { name: 'Подходы', exact: true })).toBeVisible()
  await expect(travel.getByRole('article')).toHaveCount(2)
  await expect(travel.getByRole('article').nth(0)).toHaveAccessibleName('Стоимость маршрутов')
  await expect(travel.getByRole('article').nth(1)).toHaveAccessibleName('Расходы на поездки')

  await expect(rows).toHaveCount(5)
  await expect(rows.filter({ hasText: 'Взнос за воду' })).toContainText('Просрочено')
  const session = rows.filter({ hasText: 'Тренировка' })
  await expect(session).toContainText('19:00')
  await expect(session.getByText('5', { exact: true })).toBeVisible()
  await upcoming.getByRole('button', { name: 'Ещё 2', exact: true }).press('Enter')
  await expect(rows).toHaveText([
    /Взнос за воду/, /Тренировка/, /Билеты/, /Платёж за квартиру/, /Техника/, /Платёж за парковку/, new RegExp(distantName),
  ])
  await expect(distant.getByText('12 345 678,9 ₽', { exact: true })).toBeVisible()
  const exactRecord = page.waitForRequest(request => request.url() === app.origin + '/api/query'
    && request.postDataJSON()?.recordIds?.includes(refs.distant))
  await distant.press('Enter')
  expect((await exactRecord).postDataJSON()).toMatchObject({ collectionId: refs.travel, recordIds: [refs.distant] })
  const modal = page.getByRole('dialog', { name: 'Изменить запись', exact: true })
  await expect(modal.getByLabel('Название', { exact: true })).toHaveValue(distantName)
  await expect(modal.getByLabel('Стоимость', { exact: true })).toHaveValue(/^12345678[.,]90?$/)
  await page.keyboard.press('Escape')
  await expect(modal).toBeHidden()
  await expect(page.getByRole('button', { name: 'Добавить запись', exact: true })).toBeFocused()

  await openSection(page, 'Главная')
  await financeCard.getByRole('button', { name: 'Сумма операций · Открыть записи', exact: true }).press('Enter')
  await expect(tab('Операции')).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByTestId('records').getByText('Обед', { exact: true })).toBeVisible()

  await openSection(page, 'Главная')
  async function save(command: Command) {
    const response = await page.request.post(app.origin + '/api/plan', { headers: { 'X-NoteAI': '1' }, data: {
      clientId: randomUUID(), commands: [command],
    } })
    await expect(response).toBeOK()
  }

  await save({ op: 'deleteRecord', collectionId: refs.dues!, recordId: refs.overdue! })
  await expect(rows.filter({ hasText: 'Взнос за воду' })).toHaveCount(0)
  await expect(rows.filter({ hasText: 'Платёж за парковку' })).toBeVisible()
  await save({ op: 'setSectionHome', sectionId: refs.trip!, hidden: true })
  await expect(travel).toHaveCount(0)
  await expect(rows.filter({ hasText: 'Билеты' })).toBeVisible()
  await openSection(page, tripSection)
  await expect(page.getByTestId('section-data').getByRole('heading', { name: tripSection, exact: true })).toBeVisible()
  await expect(tab('Обзор')).toHaveAttribute('aria-selected', 'true')
})
