import type { Page } from '@playwright/test'
import { button, editor, headers, readEntry, seedEntries, writeEntries } from './entries'
import { drop, dropFrame, expectDropFrame, lift, point, preview, test, watchWrites } from './planner-gesture'
import { type App, expect, login, openApp, openSection } from './server'

const monday = '2025-01-06'
const tuesday = '2025-01-07'
const at = (day: string, time: string) => new Date(`${day}T${time}:00+03:00`).toISOString()
const calendar = (page: Page) => page.getByRole('group', { name: 'Вид календаря' })
const grid = (page: Page) => page.getByTestId('planner-day-grid')
const events = (page: Page, id: string) => grid(page).getByTestId('planner-day-event').and(page.locator(`[data-entry-id="${id}"]`))
const hour = (page: Page, day: string, time: string) => grid(page).locator(`[data-planner-slot="${at(day, time)}"][data-day="${day}"]`)
const weekButton = (page: Page, isMobile: boolean) => button(calendar(page), isMobile ? '3 дня' : 'Неделя')

async function seedInterval(page: Page, app: App, isMobile: boolean, title: string, time: string, durationMinutes: number) {
  await page.clock.setFixedTime(new Date(at(monday, '09:00')))
  const { refs } = await seedEntries(page, app, [{ op: 'create', title, startAt: at(monday, time), durationMinutes, ref: 'entry' }])
  await openSection(page, 'Ежедневник')
  await weekButton(page, isMobile).click()
  return refs.entry!
}

test('Календарь запоминает выбор между днём и несколькими днями после перезагрузки', async ({ app, page, isMobile }) => {
  await page.clock.setFixedTime(new Date(at(monday, '09:00')))
  await openApp(page, app)
  await openSection(page, 'Ежедневник')
  const day = button(calendar(page), 'День')
  const week = weekButton(page, isMobile)
  const slots = grid(page).getByTestId('planner-day-slot')
  await expect(day).toHaveAttribute('aria-pressed', 'true')
  const tabs = page.getByTestId('planner').getByRole('tablist')
  const line = await tabs.evaluate(node => node.getBoundingClientRect().bottom - Number.parseFloat(getComputedStyle(node).borderBottomWidth))
  expect(await calendar(page).evaluate(node => node.getBoundingClientRect().bottom)).toBeLessThan(line)
  await expect(slots).toHaveCount(24)

  await week.click()
  await expect(week).toHaveAttribute('aria-pressed', 'true')
  await expect(day).toHaveAttribute('aria-pressed', 'false')
  await expect(slots).toHaveCount(24 * (isMobile ? 3 : 7))
  await expect(hour(page, tuesday, '09:00')).toHaveCount(1)
  await expect(grid(page).getByTestId('planner-day-now')).toHaveCount(1)

  await page.reload()
  await openSection(page, 'Ежедневник')
  await expect(week).toHaveAttribute('aria-pressed', 'true')
  await expect(hour(page, tuesday, '09:00')).toHaveCount(1)
  await day.click()
  await expect(day).toHaveAttribute('aria-pressed', 'true')
  await expect(slots).toHaveCount(24)
})

test('Быстрый свайп по событию прокручивает часы без переноса @touch', async ({ app, page, drag }) => {
  const id = await seedInterval(page, app, true, 'Разобрать образцы', '11:00', 60)
  const source = events(page, id)
  await hour(page, monday, '08:00').scrollIntoViewIfNeeded()
  await source.scrollIntoViewIfNeeded()
  const from = await point(source, 0.25)
  const writes = watchWrites(page)
  const scroll = () => grid(page).evaluate(el => el.scrollTop)
  const before = await scroll()
  await drag.press(from)
  for (let step = 1; step <= 8; step++) await drag.move({ x: from.x, y: from.y - step * 16 })
  await drag.release()
  await expect.poll(scroll).toBeGreaterThan(before)
  await expect(preview(page)).toBeHidden()
  await expect(editor(page)).toBeHidden()
  expect(writes).toEqual([])
})

test('Escape отменяет перенос, следующий перенос меняет день и округляет начало до четверти часа', async ({ app, page, isMobile, drag }) => {
  const id = await seedInterval(page, app, isMobile, 'Собрать макет', '09:30', 90)
  const source = events(page, id)
  const target = hour(page, tuesday, '10:00')
  const read = () => readEntry(page.request, app.origin, id)
  const { entry: before } = await read()
  const writes = watchWrites(page)
  await hour(page, monday, '08:00').scrollIntoViewIfNeeded()

  // Захват в 15 минутах от начала. Указатель на 10:27 даёт 10:12, округлённые до 10:15.
  await lift(page, drag, source, isMobile, 1 / 6)
  await drag.move(await point(target, 0.45))
  await expect(preview(page)).toContainText('10:15')
  await page.keyboard.press('Escape')
  await drag.release()
  await expect(preview(page)).toBeHidden()
  await expect(editor(page)).toBeHidden()
  expect(writes).toEqual([])
  expect((await read()).entry).toMatchObject({ startAt: before.startAt, endAt: before.endAt, version: before.version })

  await lift(page, drag, source, isMobile, 1 / 6)
  await drag.move(await point(target, 0.45))
  await expect(preview(page)).toContainText('10:15')
  await expectDropFrame(target, 0.25, 1.5)
  expect(writes).toEqual([])
  await drop(page, drag)
  await expect(source).toContainText('10:15')
  expect(writes).toMatchObject([[{ op: 'update', id, expectedVersion: before.version }]])
  expect((await read()).entry).toMatchObject({
    startAt: at(tuesday, '10:15'), endAt: at(tuesday, '11:45'), version: before.version + 1,
  })
})

test('У события через полночь только нижний край продолжения меняет время окончания', async ({ app, page, isMobile, drag }) => {
  const id = await seedInterval(page, app, isMobile, 'Наблюдать за ночным небом', '23:30', 75)
  const parts = events(page, id)
  const handle = parts.locator('[data-resize]')
  await expect(parts).toHaveCount(2)
  await expect(parts.first().locator('[data-resize]')).toHaveCount(0)
  await expect(parts.last().locator('[data-resize]')).toHaveCount(1)
  const read = () => readEntry(page.request, app.origin, id)
  const { entry: before } = await read()
  const writes = watchWrites(page)
  await hour(page, tuesday, '00:00').scrollIntoViewIfNeeded()
  await lift(page, drag, handle, isMobile)
  await drag.move(await point(hour(page, tuesday, '01:00')))
  await expect(preview(page)).toContainText('01:30')
  await expectDropFrame(hour(page, tuesday, '00:00'), 0, 1.5)
  await expect(dropFrame(page)).toHaveCount(2)
  await drop(page, drag)

  await expect(parts).toHaveCount(2)
  expect(writes).toMatchObject([[{ op: 'update', id, expectedVersion: before.version }]])
  expect((await read()).entry).toMatchObject({
    startAt: at(monday, '23:30'), endAt: at(tuesday, '01:30'), version: before.version + 1,
  })
})

test('Пустая полоса «Весь день» принимает событие, возврат на часы даёт один час', async ({ app, page, isMobile, drag }) => {
  const id = await seedInterval(page, app, isMobile, 'Развесить иллюстрации', '10:00', 90)
  const allDay = page.getByTestId('planner-day-all-day')
  const cell = allDay.locator(`[data-planner-drop="allDay"][data-day="${tuesday}"]`)
  const allDayEntry = allDay.locator(`[data-planner-entry="${id}"]`)
  const source = events(page, id)
  const read = () => readEntry(page.request, app.origin, id)
  const { entry: before } = await read()
  const writes = watchWrites(page)
  await expect(allDay.getByTestId('planner-calendar-entry')).toHaveCount(0)
  await hour(page, monday, '08:00').scrollIntoViewIfNeeded()

  await lift(page, drag, source, isMobile, 0.25)
  await expect(cell).toBeVisible()
  await drag.move(await point(cell))
  await expect(dropFrame(page)).toBeVisible()
  expect(await dropFrame(page).boundingBox()).toEqual(await cell.boundingBox())
  await drop(page, drag)
  await expect(source).toHaveCount(0)
  await expect(allDayEntry).toContainText('Развесить иллюстрации')
  expect((await read()).entry).toMatchObject({
    startDate: tuesday, endDate: null, startAt: null, endAt: null, version: before.version + 1,
  })

  const target = hour(page, tuesday, '10:00')
  await target.scrollIntoViewIfNeeded()
  await lift(page, drag, allDayEntry, isMobile)
  await drag.move(await point(target))
  await expect(preview(page)).toContainText('10:30')
  await drop(page, drag)
  await expect(allDayEntry).toHaveCount(0)
  await expect(source).toContainText('10:30')
  expect(writes).toMatchObject([
    [{ op: 'update', id, expectedVersion: before.version }],
    [{ op: 'update', id, expectedVersion: before.version + 1 }],
  ])
  expect((await read()).entry).toMatchObject({
    startDate: null, endDate: null, startAt: at(tuesday, '10:30'), endAt: at(tuesday, '11:30'), version: before.version + 2,
  })
})

test('У края часы прокручиваются, над полосой «Весь день» прокрутка останавливается', async ({ app, page, drag, isMobile }) => {
  const id = await seedInterval(page, app, isMobile, 'Настроить сцену', '09:30', 90)
  const scroll = () => grid(page).evaluate(el => el.scrollTop)
  await grid(page).evaluate(el => { el.scrollTop = 6 * 44 })
  const initial = await scroll()
  await lift(page, drag, events(page, id), isMobile, 1 / 6)
  const edge = await point(grid(page), 0.99)
  await drag.move({ ...edge, y: edge.y - 32 })
  await expect(dropFrame(page)).toBeInViewport()
  await expect(dropFrame(page)).not.toBeInViewport({ ratio: 1 })
  await drag.move(edge)
  await expect.poll(scroll).toBeGreaterThan(initial + 44)
  const cell = page.locator(`[data-planner-drop="allDay"][data-day="${tuesday}"]`)
  await drag.move(await point(cell))
  await expect(preview(page)).toContainText('Весь день')
  const overStrip = await scroll()
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  expect(await scroll()).toBe(overStrip)
  await page.keyboard.press('Escape')
  await drag.release()
  expect((await readEntry(page.request, app.origin, id)).entry.version).toBe(1)
})

for (const date of ['2025-03-09', '2025-11-02']) {
  const spring = date === '2025-03-09'
  test(`Перевод часов ${date} в поясе аккаунта сохраняет реальную длительность при переносе`, async ({ app, page, isMobile, drag }) => {
    const startAt = spring ? '2025-03-08T05:30:00.000Z' : '2025-11-01T04:30:00.000Z'
    await page.clock.setFixedTime(new Date(startAt))
    await login(page.request, app)
    await expect(await page.request.patch(app.origin + '/api/account', { headers, data: { timeZone: 'America/New_York' } })).toBeOK()
    const { refs } = await writeEntries(page.request, app.origin, [
      { op: 'create', title: 'Проверить звёздную карту', startAt, durationMinutes: 60, ref: 'entry' },
    ])
    await page.goto(app.origin)
    await openSection(page, 'Ежедневник')
    await weekButton(page, isMobile).click()
    const slots = grid(page).locator(`[data-planner-slot][data-day="${date}"]`)
    await expect(slots).toHaveCount(spring ? 23 : 25)
    const source = events(page, refs.entry!)
    const writes = watchWrites(page)
    if (spring) {
      await lift(page, drag, source, isMobile, 0.25)
      await drag.move(await point(grid(page).locator('.day-gap')))
      await expect(dropFrame(page)).toBeHidden()
      await drag.release()
      expect(writes).toEqual([])
    }
    else {
      await expect(slots.nth(1)).toHaveAccessibleName(/01:00.*4/)
      await expect(slots.nth(2)).toHaveAccessibleName(/01:00.*5/)
    }
    // Весной 01:30 до перевода, осенью второе 01:30. Оба момента соответствуют 06:30 UTC.
    await lift(page, drag, source, isMobile, 0.25)
    const target = slots.nth(spring ? 1 : 2)
    await drag.move(await point(target, 0.75))
    await expect(preview(page)).toContainText('01:30')
    await expectDropFrame(target, 0.5, spring ? 2 : 1)
    await drop(page, drag)
    expect(writes).toHaveLength(1)
    expect((await readEntry(page.request, app.origin, refs.entry!)).entry).toMatchObject({
      startAt: `${date}T06:30:00.000Z`, endAt: `${date}T07:30:00.000Z`,
    })
  })
}

test('Длинный список на весь день оставляет часы доступными, после сна открывается новый день', async ({ app, page }) => {
  await page.clock.setFixedTime(new Date(at(monday, '11:00')))
  const { refs } = await seedEntries(page, app, [
    ...Array.from({ length: 28 }, (_, index) => ({ op: 'create' as const, title: `Иллюстрация ${index + 1}`, startDate: monday })),
    { op: 'create', title: 'Встреча в галерее', startAt: at(monday, '11:00'), durationMinutes: 45, ref: 'visit' },
    { op: 'create', title: 'Открытие', startAt: at(tuesday, '11:00'), durationMinutes: 45, ref: 'opening' },
  ])
  await openSection(page, 'Ежедневник')
  const rows = page.getByTestId('planner-day-all-day').getByTestId('planner-calendar-entry')
  await expect(rows).toHaveCount(28)
  await rows.last().scrollIntoViewIfNeeded()
  await expect(rows.last()).toBeInViewport()
  await expect(events(page, refs.visit!)).toBeInViewport()
  const reload = page.waitForRequest(r => new URL(r.url()).pathname === '/api/planner/calendar')
  await page.clock.setFixedTime(new Date(at(tuesday, '11:00')))
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await reload
  await expect(page.getByTestId('planner-calendar-agenda-day')).toHaveAttribute('data-date', tuesday)
  await expect(events(page, refs.opening!)).toBeInViewport()
  await expect(rows).toHaveCount(0)
})
