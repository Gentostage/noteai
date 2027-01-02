import { randomUUID } from 'node:crypto'
import type { Locator, Page } from '@playwright/test'
import { applyPlan, describeCatalog } from '../server/engine'
import { expect, openApp, openPanel, openSection, test } from './server'

const button = (parent: Page | Locator, name: string) => parent.getByRole('button', { name, exact: true })
const dialog = (page: Page, name: string) => page.getByRole('dialog', { name, exact: true })
const formula = (editor: Locator) => editor.getByRole('textbox', { name: 'Формула', exact: true })

test('Раздел и первая таблица с формулой создаются из панели и обзора без чата', async ({ app, page }) => {
  await openApp(page, app)
  await button(await openPanel(page), 'Создать раздел').click()
  const section = dialog(page, 'Новый раздел')
  await section.getByRole('textbox', { name: 'Название раздела' }).fill('Каталог')
  await button(section, 'Создать').click()
  await button(page, 'Создать таблицу').click()
  const table = dialog(page, 'Новая таблица')
  await table.getByRole('textbox', { name: 'Название таблицы' }).fill('Макеты')
  const type = table.getByRole('combobox', { name: 'Вид столбца' })
  await expect(type.first().locator('[value="formula"], [value="link"]')).toHaveCount(0)
  for (const [label, kind] of [['Длина', 'decimal'], ['Ширина', 'decimal'], ['Площадь', 'formula']] as const) {
    await button(table, 'Столбец').click()
    await table.getByRole('textbox', { name: 'Название столбца' }).last().fill(label)
    await type.last().selectOption(kind)
  }
  await formula(table).click()
  await page.keyboard.insertText('Длина * Ширина')
  await expect(table).toContainText('Нет записей')
  await button(table, 'Создать').click()
  await expect(page.getByRole('tab', { name: 'Макеты' })).toHaveAttribute('aria-selected', 'true')
  const { fields, collections } = await describeCatalog({ pool: app.pool })
  const created = collections.find(c => c.name === 'Макеты')!
  const id = (name: string) => fields.find(f => f.collectionId === created.id && f.name === name)!.id
  expect(created.titleFieldId).toBe(id('Название'))
  expect(fields.find(f => f.id === id('Площадь'))?.computed).toEqual({
    op: 'multiply', left: { op: 'field', fieldId: id('Длина') }, right: { op: 'field', fieldId: id('Ширина') },
  })
  await button(page, 'Действия с таблицей').click()
  await page.getByRole('menuitem', { name: 'Новая таблица', exact: true }).click()
  await expect(table).toBeVisible()
  await button(table, 'Отмена').click()
  await expect(table).toBeHidden()
  expect((await describeCatalog({ pool: app.pool })).collections).toEqual(collections)
})

test('У связи можно задать состав, перенести главную дату и посчитать связанные записи в столбце', async ({ app, page }) => {
  const { pool } = app
  const { refs: r } = await applyPlan([
    { op: 'createSection', name: 'Заказы', ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Листы', ref: 'a' },
    { op: 'addField', collectionId: '$a', name: 'Имя', type: 'text', ref: 'title' },
    { op: 'addField', collectionId: '$a', name: 'Запас', type: 'decimal', ref: 'more' },
    { op: 'createRecord', collectionId: '$a', values: { $title: 'Картон', $more: '5' }, ref: 'item' },
    { op: 'createCollection', sectionId: '$s', name: 'Партии', ref: 'b' },
    { op: 'addField', collectionId: '$b', name: 'Лист', type: 'link', targetCollectionId: '$a', ref: 'link' },
    { op: 'addField', collectionId: '$b', name: 'Вид', type: 'choice', ref: 'type' },
    { op: 'addField', collectionId: '$b', name: 'Номер', type: 'integer', ref: 'order' },
    { op: 'addField', collectionId: '$b', name: 'Объём', type: 'decimal', ref: 'n' },
    { op: 'addField', collectionId: '$b', name: 'Заказано', type: 'date', ref: 'date' },
    { op: 'addField', collectionId: '$b', name: 'Выполнено', type: 'date', ref: 'ready' },
    { op: 'setEvent', collectionId: '$b', event: { dateFieldId: '$date', valueFieldId: '$n', labelFieldId: '$link' } },
    { op: 'createRecord', collectionId: '$b', values: { $link: '$item', $n: '15', $ready: '2021-01-03', $date: '2021-01-02' } },
  ], { pool, clientId: randomUUID(), source: 'Тест столбцов' })
  await openApp(page, app)
  await openSection(page, 'Заказы')
  const columns = dialog(page, 'Столбцы')
  async function settings(tab: string) {
    await page.getByRole('tab', { name: tab, exact: true }).click()
    await button(page, 'Действия с таблицей').click()
    await page.getByRole('menuitem', { name: 'Столбцы', exact: true }).click()
  }
  await settings('Партии')
  await button(columns, 'Лист').click()
  const editor = dialog(page, 'Столбец')
  await editor.getByRole('checkbox', { name: 'Показывать строками внутри записи' }).check()
  await editor.getByRole('combobox', { name: 'Группа' }).selectOption({ label: 'Вид' })
  await editor.getByRole('combobox', { name: 'Порядок' }).selectOption({ label: 'Номер' })
  await button(editor, 'Сохранить').click()
  await expect(editor).toBeHidden()
  expect((await describeCatalog({ pool })).fields.find(f => f.id === r.link)?.inside).toEqual({ groupFieldId: r.type, orderFieldId: r.order })
  await button(columns, 'Выполнено').click()
  await editor.getByRole('checkbox', { name: 'Главная дата' }).check()
  await button(editor, 'Сохранить').click()
  await expect(editor).toBeHidden()
  expect((await describeCatalog({ pool })).collections.find(c => c.id === r.b)?.event)
    .toEqual({ dateFieldId: r.ready, valueFieldId: r.n, labelFieldId: r.link })
  await page.keyboard.press('Escape')
  await expect(columns).toBeHidden()
  await settings('Листы')
  await button(columns, 'Столбец').click()
  const create = dialog(page, 'Новый столбец')
  await create.getByLabel('Название', { exact: true }).fill('Всего')
  await button(create, 'Расчёт').click()
  await formula(create).click()
  await page.keyboard.insertText('СУММ(Партии.Объём) + Запас')
  await expect(create.locator('strong')).toHaveText('20')
  await button(create, 'Создать').click()
  await button(columns, 'Всего').click()
  await expect(formula(editor)).toHaveText('СУММ(Партии.Объём) + Запас')
  await expect(editor.locator('strong')).toHaveText('20')
})
