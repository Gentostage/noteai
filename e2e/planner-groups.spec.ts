import { today } from '@internationalized/date'
import type { Locator, Request } from '@playwright/test'
import type { EntryCommand } from '../shared/planner'
import type { EntryBatch, TaskGroup } from '../shared/planner-tasks'
import { button, entriesPath, openTasks, readEntry, seedEntries, writeEntries } from './entries'
import { expect, test } from './server'

const timeZone = 'Europe/Moscow'
const group = (root: Locator, name: TaskGroup) => root.locator(`[data-task-group="${name}"]`)
const row = (root: Locator, id: string) => root.getByTestId('planner-row').filter({
  has: root.page().locator(`[data-open-entry="${id}"]`),
})
const batchRequest = (request: Request): { clientId: string, commands: EntryBatch[] } | undefined => {
  if (request.method() !== 'POST' || new URL(request.url()).pathname !== entriesPath) return
  const body = request.postDataJSON() as { clientId: string, commands: EntryCommand[] }
  if (body.commands[0]?.op === 'batch') return body as { clientId: string, commands: EntryBatch[] }
}

test('Дела разделены по срокам, ветка раскрывает только подзаписи без даты', async ({ app, page }) => {
  const local = today(timeZone)
  const day = local.toString()
  const yesterday = local.subtract({ days: 1 }).toString()
  const next = local.add({ days: 1 }).toString()
  const { refs } = await seedEntries(page, app, [
    { op: 'create', title: 'Выставка керамики', startDate: yesterday, endDate: next, ref: 'exhibit' },
    { op: 'create', title: 'Привезти подставки', parentId: '$exhibit', startDate: day, done: false, ref: 'stands' },
    { op: 'create', title: 'Выбрать рамку', parentId: '$exhibit', done: false, ref: 'frame' },
    { op: 'create', title: 'Проверить этикетки', important: true, startDate: day, done: false, ref: 'labels' },
    { op: 'create', title: 'Ответить мастеру', startDate: yesterday, done: false, ref: 'reply' },
    { op: 'create', title: 'Заказать клей', startDate: next, done: false, ref: 'glue' },
    { op: 'create', title: 'Разобрать стойку', startDate: local.add({ days: 3 }).toString(), done: false, ref: 'stand' },
    { op: 'create', title: 'Уточнить адрес', done: false, ref: 'address' },
    { op: 'create', title: 'Примерка', startDate: yesterday, ref: 'fitting' },
    { op: 'create', title: 'Пригласить мастера', done: true, ref: 'invited' },
    { op: 'create', body: 'Сверить список гостей', quick: true },
  ])
  const planner = await openTasks(page)
  const current = group(planner, 'today')
  await expect(row(group(planner, 'overdue'), refs.reply!)).toBeVisible()
  await expect(row(current, refs.exhibit!)).toBeVisible()
  await expect(row(current, refs.stands!)).toContainText('Выставка керамики')
  await expect(current.getByTestId('planner-row').first()).toContainText('Проверить этикетки')
  await expect(row(current, refs.labels!).getByRole('img', { name: 'Важное' })).toBeVisible()
  await expect(row(current, refs.frame!)).toHaveCount(0)
  await button(current, 'Развернуть Выставка керамики').click()
  await expect(row(current, refs.frame!)).toBeVisible()
  await expect(row(planner, refs.stands!)).toHaveCount(1)
  await expect(row(group(planner, 'tomorrow'), refs.glue!)).toBeVisible()
  await expect(row(group(planner, 'later'), refs.stand!)).toBeVisible()
  await expect(row(group(planner, 'undated'), refs.address!)).toBeVisible()
  await expect(group(planner, 'quick')).toContainText('Сверить список гостей')

  const history = group(planner, 'history')
  const disclosure = button(history, 'Прошедшие и выполненные')
  await expect(disclosure).toHaveAttribute('aria-expanded', 'false')
  await disclosure.click()
  await expect(row(history, refs.fitting!)).toBeVisible()
  await expect(row(history, refs.invited!)).toBeVisible()
  await disclosure.click()

  await button(planner, 'Поиск по ежедневнику').click()
  await planner.getByRole('searchbox').fill('рамку')
  await expect(row(planner, refs.frame!)).toContainText('Выставка керамики')
  await expect(planner.getByTestId('planner-row')).toHaveCount(1)
})

test('Открытая страница группы сохраняется при изменении из другого окна', async ({ app, page }) => {
  const day = today(timeZone).add({ days: 3 }).toString()
  await seedEntries(page, app, Array.from({ length: 51 }, (_, index) => ({
    op: 'create', title: `Образец ${index + 1}`, startDate: day, done: false,
  })))
  const planner = await openTasks(page)
  const later = group(planner, 'later')
  await expect(later.getByTestId('planner-row')).toHaveCount(50)
  await button(later, 'Показать ещё').click()
  await expect(later.getByTestId('planner-row')).toHaveCount(51)
  await writeEntries(page.request, app.origin, [
    { op: 'create', title: 'Основной образец', important: true, startDate: day, done: false },
  ])
  await expect(later.getByTestId('planner-row').first()).toContainText('Основной образец')
  await expect(later.getByTestId('planner-row')).toHaveCount(52)
})

test('Все на сегодня учитывает тег и переносит остальные только после подтверждения', async ({ app, page }) => {
  const local = today(timeZone)
  const yesterday = local.subtract({ days: 1 }).toString()
  const { refs } = await seedEntries(page, app, [
    { op: 'create', title: 'Монтаж витрины', startDate: yesterday, ref: 'installation' },
    { op: 'create', title: 'Проверить крепления', parentId: '$installation', startDate: yesterday, done: false, addTags: ['Витрина'], ref: 'blocked' },
    { op: 'create', title: 'Подписать экспонаты', startDate: yesterday, done: false, addTags: ['Витрина'], ref: 'ready' },
    { op: 'create', title: 'Заказать каталог', startDate: yesterday, done: false, ref: 'other' },
  ])
  const planner = await openTasks(page)
  const late = group(planner, 'overdue')
  await button(row(late, refs.ready!), 'Отобрать по тегу «Витрина»').click()
  await expect(button(planner, 'Снять отбор по тегу «Витрина»')).toBeVisible()
  await expect(row(late, refs.other!)).toHaveCount(0)

  app.allowApiFailure(entriesPath, 400)
  const first = page.waitForRequest(request => !!batchRequest(request))
  await button(late, 'Все на сегодня').click()
  const attempted = batchRequest(await first)!
  expect(attempted.commands[0]?.overdue?.tag).toBe('Витрина')
  const dialog = page.getByRole('dialog', { name: 'Не удалось перенести дела' })
  await expect(dialog).toContainText('Проверить крепления')
  await expect(dialog).toContainText('Монтаж витрины')
  expect((await readEntry(page.request, app.origin, refs.ready!)).entry.startDate).toBe(yesterday)

  const second = page.waitForRequest(request => !!batchRequest(request))
  await button(dialog, 'Перенести остальные').click()
  const retried = batchRequest(await second)!
  expect(retried.clientId).not.toBe(attempted.clientId)
  expect(retried.commands[0]).toEqual({ ...attempted.commands[0], except: [refs.blocked] })
  await expect(row(group(planner, 'today'), refs.ready!)).toBeVisible()
  await expect(row(late, refs.blocked!)).toBeVisible()
  await button(planner, 'Снять отбор по тегу «Витрина»').click()
  await expect(row(late, refs.other!)).toBeVisible()
  await button(page, 'Отменить').click()
  await expect(row(late, refs.ready!)).toBeVisible()
})

test('Родитель без даты переносится с выбранной подзаписью, а неподвижная мешает только ему', async ({ app, page }) => {
  const local = today(timeZone)
  const yesterday = local.subtract({ days: 1 }).toString()
  const { refs } = await seedEntries(page, app, [
    { op: 'create', title: 'Ремонт', done: false, ref: 'parent' },
    { op: 'create', title: 'Краска', done: false, startDate: yesterday, parentId: '$parent', ref: 'child' },
    { op: 'create', title: 'Заказать полки', done: false, ref: 'free' },
  ])
  const planner = await openTasks(page)
  const select = button(planner, 'Выбрать несколько')
  const move = button(planner.getByRole('group', { name: 'Действия с выбранными делами' }), 'Сегодня')
  const toggle = (id: string) => row(planner, id).getByRole('checkbox', { name: /^Выбрать / }).click()
  const current = group(planner, 'today')
  await select.click()
  await toggle(refs.parent!)
  await toggle(refs.child!)
  await move.click()
  await expect(row(current, refs.parent!)).toBeVisible()
  await expect(row(current, refs.child!)).toBeVisible()
  await button(page, 'Отменить').click()
  await expect(row(group(planner, 'overdue'), refs.child!)).toBeVisible()
  await expect(row(group(planner, 'undated'), refs.parent!)).toBeVisible()

  await select.click()
  await toggle(refs.parent!)
  await toggle(refs.free!)
  app.allowApiFailure(entriesPath, 400)
  await move.click()
  const dialog = page.getByRole('dialog', { name: 'Не удалось перенести дела' })
  await expect(dialog).toContainText('Ремонт')
  await expect(dialog).toContainText('Краска')
  expect((await readEntry(page.request, app.origin, refs.free!)).entry.startDate).toBeNull()
  await button(dialog, 'Перенести остальные').click()
  await expect(row(current, refs.free!)).toBeVisible()
  await expect(row(group(planner, 'undated'), refs.parent!)).toBeVisible()
  await expect(row(group(planner, 'overdue'), refs.child!)).toBeVisible()
})

test('При отказе массового переноса без списка дел видно сообщение сервера', async ({ app, page }) => {
  const { refs } = await seedEntries(page, app, [
    { op: 'create', title: 'Выбрать материал', done: false, ref: 'task' },
  ])
  const planner = await openTasks(page)
  await button(planner, 'Выбрать несколько').click()
  await row(planner, refs.task!).getByRole('checkbox').click()
  const message = 'Запись не помещается в границы периода.'
  app.allowApiFailure(entriesPath, 400)
  await page.route(app.origin + entriesPath, route => route.fulfill({
    status: 400, json: { error: { code: 'VALIDATION', message, details: { extension: { label: 'Продлить период' } } } },
  }), { times: 1 })
  await button(planner.getByRole('group', { name: 'Действия с выбранными делами' }), 'Сегодня').click()
  await expect(page.getByText(message, { exact: true })).toBeVisible()
  await expect(row(planner, refs.task!).getByRole('checkbox')).toBeChecked()
})

test('Выбранным делам можно назначить дату и затем удалить их с подтверждением', async ({ app, page }) => {
  const day = today(timeZone).add({ days: 2 }).toString()
  const { refs } = await seedEntries(page, app, [
    { op: 'create', title: 'Собрать образцы', done: false, ref: 'first' },
    { op: 'create', title: 'Напечатать этикетки', done: false, ref: 'second' },
    { op: 'create', title: 'Сверка', ref: 'event' },
  ])
  const planner = await openTasks(page)
  const select = button(planner, 'Выбрать несколько')
  const toolbar = planner.getByRole('group', { name: 'Действия с выбранными делами' })
  await select.click()
  const event = row(planner, refs.event!).getByRole('checkbox', { name: 'Выбрать Сверка' })
  await event.click()
  await expect(button(toolbar, 'Готово')).toBeDisabled()
  await event.click()
  for (const id of [refs.first!, refs.second!]) {
    await row(planner, id).getByRole('checkbox', { name: /^Выбрать / }).click()
  }
  await button(toolbar, 'Дата').click()
  const chooser = page.getByRole('dialog', { name: 'Выбрать дату', exact: true })
  await chooser.getByLabel('Дата переноса').fill(day)
  await button(chooser, 'Перенести').click()
  await expect(select).toHaveAttribute('aria-pressed', 'false')
  await expect(group(planner, 'later').getByTestId('planner-row')).toHaveCount(2)

  await select.click()
  for (const id of [refs.first!, refs.second!]) {
    await row(planner, id).getByRole('checkbox', { name: /^Выбрать / }).click()
  }
  await button(toolbar, 'Удалить').click()
  const confirm = page.getByRole('dialog', { name: 'Удалить выбранные записи (2)?', exact: true })
  await expect(confirm).toBeVisible()
  await button(confirm, 'Отмена').click()
  await expect(group(planner, 'later').getByTestId('planner-row')).toHaveCount(2)
  await button(toolbar, 'Удалить').click()
  await button(confirm, 'Удалить').click()
  await expect(group(planner, 'later')).toBeHidden()
  await expect(row(group(planner, 'undated'), refs.event!)).toBeVisible()
})

test('Меню даты сохраняет время и позволяет убрать дату', async ({ app, page }) => {
  const local = today(timeZone)
  const { refs } = await seedEntries(page, app, [
    { op: 'create', title: 'Снять мерки', startAt: local + 'T09:30:00+03:00', endAt: local + 'T10:15:00+03:00', done: false, ref: 'task' },
  ])
  const planner = await openTasks(page)
  const groupRow = row(planner, refs.task!)
  const move = groupRow.getByRole('button', { name: /^Перенести «Снять мерки»/ })
  await expect(move).toHaveText('09:30–10:15')
  await move.click()
  const menu = page.getByRole('dialog', { name: 'Снять мерки', exact: true })
  await menu.getByRole('button', { name: /^Завтра/ }).click()
  await expect(row(group(planner, 'tomorrow'), refs.task!)).toBeVisible()
  await expect(move).toHaveText('09:30–10:15')
  await move.click()
  await button(menu, 'Выбрать дату и время').click()
  const manual = page.getByRole('dialog', { name: 'Дата и время', exact: true })
  await manual.getByLabel('Время начала').fill('12:45')
  await button(manual, 'Готово').click()
  await expect(move).toHaveText('12:45–13:30')
  await move.click()
  await button(menu, 'Убрать дату').click()
  await expect(row(group(planner, 'undated'), refs.task!)).toBeVisible()
  await expect(move).toHaveAccessibleName('Перенести «Снять мерки», Без даты')
})
