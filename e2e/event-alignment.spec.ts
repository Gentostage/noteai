import { randomUUID } from 'node:crypto'
import type { Locator } from '@playwright/test'
import { applyPlan, changeWidgets, readOverview } from '../server/engine'
import { expect, test } from './server'

const timeZone = 'Europe/Moscow'
const now = new Date('2031-06-17T12:00:00Z')

async function expectBaseline(row: Locator, texts: string[]) {
  const baselines = await Promise.all(texts.map(text => row.getByText(text, { exact: true }).evaluate((element) => {
    // У пустого inline-block высотой 0 нижняя грань совпадает с базовой линией текста.
    const probe = document.createElement('span')
    probe.style.cssText = 'display:inline-block;width:0;height:0;vertical-align:baseline'
    element.prepend(probe)
    const baseline = probe.getBoundingClientRect().bottom
    probe.remove()
    return baseline
  })))
  expect(Math.max(...baselines) - Math.min(...baselines)).toBeLessThanOrEqual(1)
}

test('подписи, даты и суммы совпадают по базовой линии списков и полос', async ({ app, page }, testInfo) => {
  const context = () => ({ pool: app.pool, timeZone, clientId: randomUUID(), source: 'Тест строк обзора' })
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Мастерская', ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Материалы', ref: 'entries' },
    { op: 'addField', collectionId: '$entries', name: 'Название', type: 'text', ref: 'title' },
    { op: 'setTitleField', collectionId: '$entries', fieldId: '$title' },
    { op: 'addField', collectionId: '$entries', name: 'Дата', type: 'date', ref: 'day' },
    { op: 'addField', collectionId: '$entries', name: 'Сумма', type: 'money', ref: 'value' },
    { op: 'addField', collectionId: '$entries', name: 'Вид', type: 'choice', ref: 'group' },
    { op: 'addOption', fieldId: '$group', name: 'Листы', ref: 'paper' },
    { op: 'addOption', fieldId: '$group', name: 'Стойки', ref: 'wood' },
    { op: 'setEvent', collectionId: '$entries', event: { dateFieldId: '$day', valueFieldId: '$value' } },
    { op: 'createRecord', collectionId: '$entries', values: {
      $title: 'Бумага', $day: '2031-06-17', $value: { amount: '12.34', currency: 'RUB' }, $group: '$paper',
    } },
    { op: 'createRecord', collectionId: '$entries', values: {
      $title: 'Рейки', $day: '2031-06-19', $value: { amount: '27.50', currency: 'RUB' }, $group: '$wood',
    } },
  ], context())
  await changeWidgets([
    { op: 'create', sectionId: refs.section, title: 'Список материалов', template: 'list', bindings: {
      data: { kind: 'query', query: { collectionId: refs.entries, select: [
        { key: 'name', field: { fieldId: refs.title } }, { key: 'day', field: { fieldId: refs.day } },
        { key: 'value', field: { fieldId: refs.value } },
      ] } },
    } },
    { op: 'create', sectionId: refs.section, title: 'Суммы по видам', template: 'list', bindings: {
      data: { kind: 'query', query: { collectionId: refs.entries, timeline: 'all',
        groupBy: [{ key: 'group', field: { fieldId: refs.group } }],
        aggregates: [{ key: 'value', field: { fieldId: refs.value }, op: 'sum' }],
      } },
    } },
  ], context())
  await page.route(app.origin + '/api/overview*', async (route) => {
    const sectionId = new URL(route.request().url()).searchParams.get('sectionId') ?? undefined
    await route.fulfill({ json: await readOverview({ pool: app.pool, sectionId, now, timeZone }) })
  })
  await page.clock.setFixedTime(now)
  await page.goto(app.origin)
  await page.getByLabel('Пароль', { exact: true }).fill(app.password)
  await page.getByRole('button', { name: 'Войти', exact: true }).click()
  await page.getByRole('button', { name: 'Мастерская', exact: true }).click()

  const list = page.getByRole('article', { name: 'Список материалов', exact: true })
  const bars = page.getByRole('article', { name: 'Суммы по видам', exact: true })
  const current = list.getByRole('listitem').filter({ hasText: 'Бумага' })
  const planned = list.getByRole('listitem').filter({ hasText: 'Рейки' })
  await expect(current.getByRole('img', { name: 'План' })).toHaveCount(0)
  await expect(planned.getByRole('img', { name: 'План' })).toBeVisible()
  await page.evaluate(async () => { await document.fonts.ready })
  await expectBaseline(current, ['Бумага', 'Сегодня', '12,34 ₽'])
  await expectBaseline(planned, ['Рейки', '19 июня', '27,5 ₽'])
  await expectBaseline(bars.getByRole('listitem').filter({ hasText: 'Листы' }), ['Листы', '12,34 ₽'])
  await expectBaseline(bars.getByRole('listitem').filter({ hasText: 'Стойки' }), ['Стойки', '27,5 ₽'])

  const directory = `.data/screenshots/events-b/${testInfo.project.name}`
  await list.screenshot({ path: `${directory}/list.png`, animations: 'disabled' })
  await bars.screenshot({ path: `${directory}/bars.png`, animations: 'disabled' })
})
