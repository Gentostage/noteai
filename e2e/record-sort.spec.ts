import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import { applyPlan, changeWidgets } from '../server/engine'
import type { Command } from '../shared/commands'
import { headers } from './entries'
import { expect, openApp, openSection, test, type App } from './server'

async function change(page: Page, app: App, ...commands: Command[]) {
  const response = await page.request.post(app.origin + '/api/plan', { headers, data: { clientId: randomUUID(), commands } })
  await expect(response).toBeOK()
}

function table(page: Page, mobile: boolean) {
  const records = page.getByTestId('records')
  const rows = records.getByTestId(mobile ? 'record' : 'record-actions')
  const header = (name: string) => records.getByRole('columnheader', { name, exact: true })
  async function sortMenu() {
    await page.getByRole('button', { name: 'Действия с таблицей', exact: true }).tap()
    await page.getByRole('menuitem', { name: 'Порядок', exact: true }).tap()
  }
  return {
    tab: (name: string) => page.getByRole('tab', { name, exact: true }).click(),
    async titles(expected: string[]) {
      await expect(rows).toHaveCount(expected.length)
      await expect(rows).toContainText(expected)
    },
    async active(name?: string, ascending = false) {
      if (mobile) {
        await sortMenu()
        const label = name ? name + (ascending ? ' ↑' : ' ↓') : 'Сначала новые'
        await expect(page.getByRole('menuitemcheckbox', { checked: true })).toHaveText(label)
        await page.keyboard.press('Escape')
        await page.keyboard.press('Escape')
      }
      else if (name) {
        await expect(header(name)).toHaveAttribute('aria-sort', ascending ? 'ascending' : 'descending')
        await expect(header(name).getByRole('button', { name, exact: true, pressed: true })).toBeVisible()
      }
      else await expect(records.getByRole('button', { pressed: true })).toHaveCount(0)
    },
    async ascending(name: string) {
      if (!mobile) return header(name).getByRole('button', { name, exact: true }).click()
      await sortMenu()
      await page.getByRole('menuitemcheckbox', { name: name + ' ↑', exact: true }).tap()
    },
  }
}

test('таблица открывается по дате, сохраняет выбор при обновлении и догружает совпадающие даты без потерь', async ({ app, page, isMobile }) => {
  const context = () => ({ pool: app.pool, clientId: randomUUID(), source: 'Тест порядка строк' })
  const batch = Array.from({ length: 31 }, (_, i) => 'Набросок ' + String(i + 1).padStart(2, '0'))
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Мастерская', ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Эскизы', ref: 'c' },
    { op: 'addField', collectionId: '$c', name: 'Работа', type: 'text', ref: 'label' },
    { op: 'setTitleField', collectionId: '$c', fieldId: '$label' },
    { op: 'addField', collectionId: '$c', name: 'Начало', type: 'date', ref: 'when' },
    { op: 'createRecord', collectionId: '$c', values: { $label: 'Завершение', $when: '2021-06-03' } },
    ...batch.map($label => ({ op: 'createRecord', collectionId: '$c', values: { $label, $when: '2021-06-02' } })),
    { op: 'createRecord', collectionId: '$c', values: { $label: 'Подготовка', $when: '2021-06-01' } },
    { op: 'createRecord', collectionId: '$c', values: { $label: 'Без срока' } },
    { op: 'createCollection', sectionId: '$s', name: 'Кисти', ref: 'plain' },
    { op: 'addField', collectionId: '$plain', name: 'Вид', type: 'text', ref: 'kind' },
    { op: 'createRecord', collectionId: '$plain', values: { $kind: 'Круглая' } },
    { op: 'createRecord', collectionId: '$plain', values: { $kind: 'Плоская' } },
  ], context())
  const field = { fieldId: refs.label! }
  await changeWidgets([{
    op: 'create', sectionId: refs.s, title: 'По названию', template: 'list',
    bindings: { data: { kind: 'query', query: {
      collectionId: refs.c, select: [{ key: 'name', field }], filters: [{ field, op: 'contains', value: 'Набросок' }],
      orderBy: [{ key: 'name', direction: 'asc' }], limit: 3,
    } } },
  }, {
    op: 'create', sectionId: refs.s, title: 'Хронология', template: 'list',
    bindings: { data: { kind: 'query', query: {
      collectionId: refs.c, select: [{ key: 'name', field }, { key: 'day', field: { fieldId: refs.when } }],
      orderBy: [{ key: 'day', direction: 'asc' }, { key: 'name', direction: 'asc' }], limit: 3,
    } } },
  }], context())
  await openApp(page, app)
  await openSection(page, 'Мастерская')
  const { tab, titles, ascending, active } = table(page, isMobile)
  await tab('Эскизы')
  const ordered = ['Завершение', ...batch.toReversed(), 'Подготовка', 'Без срока']
  await titles(ordered.slice(0, 30))
  await active('Начало')
  await page.getByRole('button', { name: 'Загрузить ещё' }).click()
  await titles(ordered)
  await ascending('Начало')
  await titles(['Подготовка', ...batch.toReversed()].slice(0, 30))
  await change(page, app, {
    op: 'createRecord', collectionId: refs.c!, values: { [refs.label!]: 'Идея', [refs.when!]: '2021-05-30' },
  })
  await titles(['Идея', 'Подготовка', ...batch.toReversed()].slice(0, 30))
  await active('Начало', true)
  await tab('Кисти')
  await titles(['Плоская', 'Круглая'])
  await active()
  await tab('Обзор')
  await page.getByRole('article', { name: 'По названию', exact: true }).getByTestId('widget-open').click()
  await titles(batch.slice(0, 30))
  await active('Работа', true)
  await page.getByRole('button', { name: 'Убрать источник «По названию»', exact: true }).click()
  await titles(ordered.slice(0, 30))
  await active('Начало')
  await tab('Обзор')
  await page.getByRole('article', { name: 'Хронология', exact: true }).getByTestId('widget-open').click()
  await titles(['Идея', 'Подготовка', ...batch].slice(0, 30))
  await expect(page.getByTestId('table-source-chip')).toHaveCount(0)
  await active('Начало', true)
})

test('две даты без роли, смена даты действия и архив выбранного столбца', async ({ app, page, isMobile }) => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Площадка', ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Заезды', ref: 'c' },
    { op: 'addField', collectionId: '$c', name: 'Цвет', type: 'text', ref: 'label' },
    { op: 'setTitleField', collectionId: '$c', fieldId: '$label' },
    { op: 'addField', collectionId: '$c', name: 'Заявка', type: 'date', ref: 'date' },
    { op: 'addField', collectionId: '$c', name: 'Старт', type: 'datetime', ref: 'at' },
    { op: 'createRecord', collectionId: '$c', values: { $label: 'Синий', $date: '2022-05-03', $at: '2022-05-07T08:30:00Z' } },
    { op: 'createRecord', collectionId: '$c', values: { $label: 'Белый', $date: '2022-05-01', $at: '2022-05-07T10:00:00Z' } },
    { op: 'createRecord', collectionId: '$c', values: { $label: 'Серый', $date: '2022-05-02', $at: '2022-05-06T09:00:00Z' } },
  ], { pool: app.pool, clientId: randomUUID(), source: 'Тест смены даты' })
  const role = (dateFieldId: string): Command => ({
    op: 'setEvent', collectionId: refs.c!, event: { dateFieldId, labelFieldId: refs.label! },
  })
  await openApp(page, app)
  await openSection(page, 'Площадка')
  const { tab, titles, ascending, active } = table(page, isMobile)
  await tab('Заезды')
  await titles(['Серый', 'Белый', 'Синий'])
  await active()
  await change(page, app, role(refs.date!))
  await titles(['Синий', 'Серый', 'Белый'])
  await active('Заявка')
  await ascending('Заявка')
  await titles(['Белый', 'Серый', 'Синий'])
  await change(page, app, role(refs.at!))
  await titles(['Белый', 'Синий', 'Серый'])
  await active('Старт')
  await ascending('Заявка')
  await titles(['Белый', 'Серый', 'Синий'])
  await change(page, app, { op: 'archiveField', fieldId: refs.date! })
  await titles(['Белый', 'Синий', 'Серый'])
  await active('Старт')
  await ascending('Старт')
  await titles(['Серый', 'Синий', 'Белый'])
  await change(page, app, { op: 'setEvent', collectionId: refs.c!, event: null })
  await titles(['Белый', 'Синий', 'Серый'])
  await active('Старт')
})
