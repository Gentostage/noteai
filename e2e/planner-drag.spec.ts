import { today } from '@internationalized/date'
import type { Page } from '@playwright/test'
import { button, entriesPath, openTasks, readEntry, seedEntries, title, writeEntries } from './entries'
import { drop, isEntryWrite, lift, point, preview, test, watchWrites } from './planner-gesture'
import { expect, openApp, openSection } from './server'

const zone = 'Europe/Moscow'
const at = (day: string, time: string) => new Date(`${day}T${time}:00+03:00`).toISOString()
const source = (page: Page, id: string) => page.locator(`[data-planner-entry="${id}"]`)
const group = (page: Page, key: string) => page.locator(`[data-task-group="${key}"]`)
const strip = (page: Page, day: string) => page.getByTestId('planner-date-strip').locator(`[data-day="${day}"]`)
const changes = (page: Page) => page.waitForResponse(response => isEntryWrite(response.request()))
const settled = (page: Page) => page.waitForResponse(response =>
  new URL(response.url()).pathname === '/api/planner/tasks' && response.ok())

test('В «Делах» пустые группы появляются при захвате и принимают первую строку', async ({ app, page, drag, isMobile }) => {
  const day = today(zone)
  const { refs } = await seedEntries(page, app, [
    { op: 'create', title: 'Взять краски', startAt: at(day.toString(), '08:30'), done: false, ref: 'paint' },
  ])
  await openTasks(page)
  const id = refs.paint!
  const entry = source(page, id)
  const read = async () => (await readEntry(page.request, app.origin, id)).entry
  const tomorrow = group(page, 'tomorrow')
  const shelf = group(page, 'undated')
  await expect(group(page, 'today').locator('[data-planner-entry]')).toBeVisible()
  await expect(tomorrow).toHaveCount(0)
  await expect(shelf).toHaveCount(0)
  for (const target of [tomorrow, shelf, group(page, 'today')]) {
    await lift(page, drag, entry, isMobile)
    await expect(target).toBeVisible()
    await drag.move(await point(target))
    await Promise.all([settled(page), drop(page, drag)])
    await expect(target.locator('[data-planner-entry]')).toContainText('Взять краски')
    if (target === tomorrow) expect((await read()).startAt).toBe(at(day.add({ days: 1 }).toString(), '08:30'))
    if (target === shelf) expect(await read()).toMatchObject({ startDate: null, startAt: null })
  }
  expect(await read()).toMatchObject({ startDate: day.toString(), startAt: null, version: 4 })
  await entry.click()
  await expect(title(page)).toHaveValue('Взять краски')
})

test('У просроченного дела можно снять дату и перетащить его из «Без даты» в календарь', async ({ app, page, drag, isMobile }) => {
  const day = today(zone)
  const { refs } = await seedEntries(page, app, [
    { op: 'create', title: 'Подобрать фотографии', startDate: day.subtract({ days: 1 }).toString(), done: false, ref: 'photos' },
  ])
  await openSection(page, 'Ежедневник')
  const id = refs.photos!
  const overdue = page.getByTestId('planner-calendar-overdue')
  await overdue.getByRole('button', { name: /Просрочено/ }).click()
  const shelf = page.getByTestId('planner-undated')
  await lift(page, drag, overdue.locator('[data-planner-entry]'), isMobile)
  await drag.move(await point(shelf))
  await expect(preview(page)).toContainText('Без даты')
  await Promise.all([settled(page), drop(page, drag)])
  await expect(overdue).toBeHidden()
  if (isMobile) await button(shelf, 'Без даты').click()
  await lift(page, drag, shelf.getByTestId('planner-undated-entry'), isMobile)
  await drag.move(await point(strip(page, day.toString())))
  await Promise.all([settled(page), drop(page, drag)])
  await expect(page.getByTestId('planner-day-all-day')).toContainText('Подобрать фотографии')
  expect((await readEntry(page.request, app.origin, id)).entry).toMatchObject({
    startDate: day.toString(), startAt: null, version: 3,
  })
})

test('Правка из второго окна не срывает жест, конфликт переносит на экран свежую версию', async ({ app, page, drag, isMobile }) => {
  const day = today(zone)
  const { refs } = await seedEntries(page, app, [
    { op: 'create', title: 'Позвонить в типографию', startDate: day.toString(), done: false, ref: 'call' },
  ])
  const other = await app.otherPage()
  await openApp(other, app)
  await openTasks(page)
  const entry = source(page, refs.call!)
  await lift(page, drag, entry, isMobile)
  await drag.move(await point(group(page, 'tomorrow')))
  const writes = watchWrites(page)
  app.allowApiFailure(entriesPath, 409)
  const received = page.waitForEvent('response', r => r.status() === 409 && isEntryWrite(r.request()))
  await writeEntries(other.request, app.origin, [{ op: 'update', id: refs.call!, title: 'Позвонить в мастерскую', expectedVersion: 1 }])
  await expect(other.getByTestId('home-page')).toContainText('Позвонить в мастерскую')
  await expect(preview(page)).toContainText('Позвонить в типографию')
  await expect(entry).toHaveText('Позвонить в типографию')
  await drag.release()
  await received
  await expect(entry).toHaveText('Позвонить в мастерскую')
  await expect(group(page, 'tomorrow')).toBeHidden()
  expect(writes).toMatchObject([[{ op: 'update', id: refs.call, expectedVersion: 1 }]])
  expect((await readEntry(page.request, app.origin, refs.call!)).entry).toMatchObject({ startDate: day.toString(), version: 2 })
})

test('До ответа видно новое место, обрыв возвращает старое, повтор сохраняет тот же clientId', async ({ app, page, drag, isMobile }) => {
  const day = today(zone)
  const { refs } = await seedEntries(page, app, [
    { op: 'create', title: 'Сверить наклейки', startDate: day.toString(), done: false, ref: 'labels' },
  ])
  await openTasks(page)
  const attempts: string[] = []
  const hold = Promise.withResolvers<undefined>()
  app.allowApiFailure(entriesPath, 'ERR_FAILED')
  await page.route(app.origin + entriesPath, async (route) => {
    if (!isEntryWrite(route.request())) return route.fallback()
    attempts.push(route.request().postData()!)
    if (attempts.length > 1) return route.fallback()
    await hold.promise
    await route.abort()
  })
  const tomorrow = group(page, 'tomorrow')
  const current = group(page, 'today')
  await lift(page, drag, source(page, refs.labels!), isMobile)
  await drag.move(await point(tomorrow))
  try {
    await Promise.all([page.waitForRequest(isEntryWrite), drag.release()])
    await expect(tomorrow).toContainText('Сверить наклейки')
    await expect(current).not.toContainText('Сверить наклейки')
  }
  finally { hold.resolve(undefined) }
  await expect(current).toContainText('Сверить наклейки')
  const [response] = await Promise.all([changes(page), button(page, 'Повторить').click()])
  expect(response.ok()).toBe(true)
  expect(attempts).toEqual([attempts[0], attempts[0]])
  await expect(tomorrow).toContainText('Сверить наклейки')
  expect((await readEntry(page.request, app.origin, refs.labels!)).entry.version).toBe(2)
})

test('Перенос подзаписи за границу родителя ждёт согласия на продление и сдвигает её детей', async ({ app, page, drag, isMobile }) => {
  const day = today(zone)
  const { refs } = await seedEntries(page, app, [
    { op: 'create', title: 'Подготовка', startDate: day.toString(), ref: 'main' },
    { op: 'create', title: 'Собрать стенд', parentId: '$main', startDate: day.toString(), done: false, ref: 'stand' },
    { op: 'create', title: 'Развесить плакаты', parentId: '$stand', startAt: at(day.toString(), '10:30'), ref: 'posters' },
  ])
  await openTasks(page)
  const read = async (id: string) => (await readEntry(page.request, app.origin, id)).entry
  const writes = watchWrites(page)
  app.allowApiFailure(entriesPath, 400)
  await lift(page, drag, source(page, refs.stand!), isMobile)
  await drag.move(await point(group(page, 'tomorrow')))
  const [failed] = await Promise.all([changes(page), drag.release()])
  expect(failed.status()).toBe(400)
  await expect(group(page, 'today')).toContainText('Собрать стенд')
  expect((await read(refs.main!)).version).toBe(1)
  expect((await read(refs.stand!)).version).toBe(1)
  const [extended] = await Promise.all([changes(page), page.getByRole('button', { name: /Продлить «Подготовка»/ }).click()])
  expect(extended.ok()).toBe(true)
  expect(writes).toMatchObject([[{ id: refs.stand }], [{ id: refs.stand }, { id: refs.main }]])
  const tomorrow = day.add({ days: 1 }).toString()
  expect((await read(refs.main!)).endDate).toBe(tomorrow)
  expect((await read(refs.posters!)).startAt).toBe(at(tomorrow, '10:30'))
})
