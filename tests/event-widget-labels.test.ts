import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { applyPlan, changeWidgets, readOverview } from '../server/engine'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const context = () => ({ pool, clientId: randomUUID(), source: 'Тест подписей записей' })

it('берёт название или описание, а для остальных строк выбирает различающие подписи', async () => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Читательский клуб', ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Встречи', ref: 'meetings' },
    { op: 'createCollection', sectionId: '$section', name: 'Места', ref: 'places' },
    { op: 'addField', collectionId: '$places', name: 'Место', type: 'text', ref: 'placeName' },
    { op: 'setTitleField', collectionId: '$places', fieldId: '$placeName' },
    { op: 'createRecord', collectionId: '$places', ref: 'hall', values: { $placeName: 'Читальный зал' } },
    { op: 'addField', collectionId: '$meetings', name: 'Место', type: 'link', targetCollectionId: '$places', ref: 'place' },
    { op: 'addField', collectionId: '$meetings', name: 'Описание', type: 'text', ref: 'description' },
    { op: 'addField', collectionId: '$meetings', name: 'Название', type: 'text', ref: 'title' },
    { op: 'setTitleField', collectionId: '$meetings', fieldId: '$title' },
    { op: 'addField', collectionId: '$meetings', name: 'Жанр', type: 'choice', ref: 'genre' },
    { op: 'addOption', fieldId: '$genre', name: 'Поэзия', ref: 'poetry' },
    { op: 'addOption', fieldId: '$genre', name: 'Роман', ref: 'novel' },
    { op: 'addOption', fieldId: '$genre', name: 'Рассказ', ref: 'short' },
    { op: 'createRecord', collectionId: '$meetings', ref: 'named', values: {
      $place: '$hall', $description: 'Начало в полдень', $title: 'Открытие сезона',
    } },
    { op: 'createRecord', collectionId: '$meetings', ref: 'described', values: {
      $place: '$hall', $description: 'Встреча с автором', $genre: '$poetry',
    } },
    { op: 'createRecord', collectionId: '$meetings', ref: 'poems', values: { $place: '$hall', $genre: '$poetry' } },
    { op: 'createRecord', collectionId: '$meetings', ref: 'books', values: { $place: '$hall', $genre: '$novel' } },
    { op: 'createRecord', collectionId: '$meetings', ref: 'stories', values: { $place: '$hall', $genre: '$short' } },
  ], context())
  await changeWidgets([{
    op: 'create', sectionId: refs.section, title: 'Последние встречи', template: 'list', bindings: {
      data: { kind: 'query', query: { collectionId: refs.meetings, select: [{ key: 'place', field: { fieldId: refs.place } }] } },
    },
  }], context())

  const { items: [widget] } = await readOverview({ pool, sectionId: refs.section })
  expect(widget?.listLabels).toEqual({
    [refs.named!]: 'Открытие сезона',
    [refs.described!]: 'Встреча с автором',
    [refs.poems!]: 'Поэзия',
    [refs.books!]: 'Роман',
    [refs.stories!]: 'Рассказ',
  })
  expect(widget?.data.data?.rows.map(row => row.place)).toEqual(
    Array.from({ length: 5 }, () => ({ id: refs.hall, label: 'Читальный зал' })),
  )
})

it('учитывает повторяющиеся ссылки и у тех строк, где название заполнено', async () => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Сцена', ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Показы', ref: 'c' },
    { op: 'addField', collectionId: '$c', type: 'text', name: 'Описание', ref: 'text' },
    { op: 'addField', collectionId: '$c', type: 'choice', name: 'Место', ref: 'place' },
    { op: 'addOption', fieldId: '$place', name: 'Зал', ref: 'hall' },
    { op: 'addField', collectionId: '$c', type: 'choice', name: 'Тип', ref: 'kind' },
    { op: 'addOption', fieldId: '$kind', name: 'Премьера', ref: 'first' },
    { op: 'createRecord', collectionId: '$c', values: { $text: 'Вечер памяти', $place: '$hall' } },
    { op: 'createRecord', collectionId: '$c', values: { $place: '$hall', $kind: '$first' }, ref: 'missing' },
  ], context())
  await changeWidgets([{
    op: 'create', sectionId: refs.s, title: 'Показы', template: 'list', bindings: {
      data: { kind: 'query', query: { collectionId: refs.c, select: [{ key: 'name', field: { fieldId: refs.text } }] } },
    },
  }], context())
  expect((await readOverview({ pool, sectionId: refs.s })).items[0]?.listLabels).toEqual({ [refs.missing!]: 'Премьера' })
})
