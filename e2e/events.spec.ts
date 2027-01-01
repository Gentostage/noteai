import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { applyPlan, changeWidgets, readHome, readOverview, runQuery } from '../server/engine'
import { expect, openApp, openSection, test } from './server'

const timeZone = 'Europe/Moscow'
const initial = new Date('2020-06-17T20:59:50Z')
const midnight = new Date('2020-06-17T21:00:00Z')
const starts = new Date('2020-06-17T21:00:30Z')

async function seedEvents(pool: Pool) {
  const context = () => ({ pool, timeZone, clientId: randomUUID(), source: 'Тест плана и факта' })
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Семинар', ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Задания', ref: 'tasks' },
    { op: 'addField', collectionId: '$tasks', name: 'Название', type: 'text', ref: 'task' },
    { op: 'setTitleField', collectionId: '$tasks', fieldId: '$task' },
    { op: 'addField', collectionId: '$tasks', name: 'День', type: 'date', ref: 'day' },
    { op: 'addField', collectionId: '$tasks', name: 'Объём', type: 'integer', ref: 'size' },
    { op: 'setEvent', collectionId: '$tasks', event: { dateFieldId: '$day', valueFieldId: '$size' } },
    { op: 'createRecord', collectionId: '$tasks', values: { $task: 'Подбор источников', $day: '2020-06-17', $size: 3 } },
    { op: 'createRecord', collectionId: '$tasks', values: { $task: 'Чтение статей', $day: '2020-06-18', $size: 7 } },
    { op: 'createCollection', sectionId: '$section', name: 'Занятия', ref: 'lessons' },
    { op: 'addField', collectionId: '$lessons', name: 'Начало', type: 'datetime', ref: 'starts' },
    { op: 'addField', collectionId: '$lessons', name: 'Длительность', type: 'integer', ref: 'duration' },
    { op: 'setEvent', collectionId: '$lessons', event: { dateFieldId: '$starts' } },
    { op: 'createRecord', collectionId: '$lessons', values: { $starts: initial.toISOString(), $duration: 12 } },
    { op: 'createRecord', collectionId: '$lessons', values: { $starts: starts.toISOString(), $duration: 22 } },
  ], context())
  const sectionId = refs.section!
  const { refs: widgetRefs } = await changeWidgets([
    { op: 'create', sectionId, title: 'Выполненный объём', template: 'number', bindings: {
      value: { kind: 'query', query: { collectionId: refs.tasks, timeline: 'current', aggregates: [
        { key: 'total', field: { fieldId: refs.size }, op: 'sum' },
      ] } },
    } },
    { op: 'create', sectionId, title: 'Запланированные задания', template: 'list', bindings: {
      data: { kind: 'query', query: { collectionId: refs.tasks, timeline: 'future', movements: false, select: [
        { key: 'task', field: { fieldId: refs.task } }, { key: 'day', field: { fieldId: refs.day } },
      ] } },
    } },
    { op: 'create', sectionId, title: 'Объём по заданиям', template: 'list', bindings: {
      data: { kind: 'query', query: { collectionId: refs.tasks, timeline: 'all',
        groupBy: [{ key: 'task', field: { fieldId: refs.task } }],
        aggregates: [{ key: 'size', field: { fieldId: refs.size }, op: 'sum' }],
      } },
    } },
    { op: 'create', sectionId, title: 'Прошедшие занятия', template: 'number', bindings: {
      value: { kind: 'query', query: { collectionId: refs.lessons, timeline: 'current', aggregates: [
        { key: 'total', field: { fieldId: refs.duration }, op: 'sum' },
      ] } },
    } },
  ], context())
  await changeWidgets([{ op: 'pin', sectionId, widgetId: widgetRefs.widget, expectedVersion: 1, pinned: true }], context())
  return refs.tasks
}

test('планы становятся фактом по местной полуночи и после возвращения на вкладку', async ({ app, page, isMobile }) => {
  const tasks = await seedEvents(app.pool)
  let now: Date | undefined
  const context = async () => ({ pool: app.pool, timeZone, now: now ?? new Date(await page.evaluate(() => Date.now())) })
  let delayRecords = false
  const resumeRecords = Promise.withResolvers<undefined>()
  // До полуночи движок получает время страницы. Затем сценарий управляет границей ответа.
  await page.route(app.origin + '/api/query', async (route) => {
    const body = route.request().postDataJSON()
    if (delayRecords && body.collectionId === tasks) await resumeRecords.promise
    await route.fulfill({ json: await runQuery(body, await context()) })
  })
  await page.route(app.origin + '/api/overview*', async (route) => {
    const sectionId = new URL(route.request().url()).searchParams.get('sectionId') ?? undefined
    await route.fulfill({ json: await readOverview({ ...await context(), sectionId }) })
  })
  await page.route(app.origin + '/api/home*', async (route) => {
    await route.fulfill({ json: await readHome(await context()) })
  })
  await page.clock.install({ time: new Date('2020-06-17T20:59:30Z') })
  await openApp(page, app)
  await openSection(page, 'Семинар')

  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const total = page.getByRole('article', { name: 'Выполненный объём', exact: true })
  const future = page.getByRole('article', { name: 'Запланированные задания', exact: true })
  const futureRow = future.getByRole('listitem').filter({ hasText: 'Чтение статей' })
  const futureMark = futureRow.getByRole('img', { name: 'План', exact: true })
  await expect(total.getByText('3', { exact: true })).toBeVisible()
  await expect(futureMark).toBeVisible()
  await expect(futureRow.getByText('18 июня', { exact: true })).toBeVisible()
  await expect(future.getByText('Подбор источников')).toHaveCount(0)
  const grouped = page.getByRole('article', { name: 'Объём по заданиям', exact: true }).getByRole('listitem')
  await expect(grouped.filter({ hasText: 'Подбор источников' }).getByText('3', { exact: true })).toBeVisible()
  await expect(grouped.filter({ hasText: 'Чтение статей' }).getByText('7', { exact: true })).toBeVisible()

  const details = page.waitForRequest(request => request.url() === app.origin + '/api/query'
    && request.postDataJSON()?.collectionId === tasks)
  await future.getByTestId('widget-open').click()
  expect((await details).postDataJSON()).toMatchObject({ collectionId: tasks, timeline: 'future', movements: false })
  const records = page.getByTestId('records')
  const rows = isMobile ? records.getByTestId('record') : records.getByRole('row').filter({ has: page.getByTestId('record-actions') })
  const plan = rows.filter({ hasText: 'Чтение статей' })
  const fact = rows.filter({ hasText: 'Подбор источников' })
  const mark = (row: typeof plan) => row.getByRole('img', { name: 'План', exact: true })
  await expect(plan).toBeVisible()
  await expect(fact).toHaveCount(0)
  await button('Убрать источник «Запланированные задания»').click()
  await expect(fact).toBeVisible()
  await expect(mark(fact)).toHaveCount(0)
  await expect(mark(plan)).toBeVisible()

  await page.clock.pauseAt(initial)
  now = midnight
  delayRecords = true
  const refreshed = page.waitForRequest(request => request.url() === app.origin + '/api/query'
    && request.postDataJSON()?.collectionId === tasks)
  try {
    await page.clock.runFor(midnight.getTime() - initial.getTime() + 1000)
    await refreshed
    await expect(mark(plan)).toBeVisible()
    await expect(fact).toBeVisible()
    await expect(records.getByRole('status', { name: 'Загрузка записей' })).toHaveCount(0)
  }
  finally { resumeRecords.resolve(undefined) }
  await expect(mark(plan)).toHaveCount(0)
  await expect(plan.getByText('Сегодня', { exact: true })).toBeVisible()
  await page.getByRole('tab', { name: 'Обзор', exact: true }).click()
  await expect(total.getByText('10', { exact: true })).toBeVisible()
  await expect(future.getByText('Нет записей', { exact: true })).toBeVisible()

  await openSection(page, 'Главная')
  const pinned = page.getByTestId('home-page').getByRole('article', { name: 'Прошедшие занятия', exact: true })
  await expect(pinned.getByText('12', { exact: true })).toBeVisible()
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
    Object.defineProperty(document, 'hidden', { configurable: true, value: true })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  now = starts
  await page.clock.fastForward(starts.getTime() - midnight.getTime())
  await expect(pinned.getByText('12', { exact: true })).toBeVisible()
  await page.evaluate(() => {
    Reflect.deleteProperty(document, 'visibilityState')
    Reflect.deleteProperty(document, 'hidden')
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await page.clock.runFor(1)
  await expect(pinned.getByText('34', { exact: true })).toBeVisible()
})
