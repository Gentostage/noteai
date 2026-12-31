import { applyPlan, describeCatalog } from '../../server/engine'
import { ok, onlySectionChat, type DialogueScenario } from './dialogues'

export const recordPartsScenario: DialogueScenario = {
  dialogue: 'record-parts', name: 'Строки внутри записи',
  phrases: [
    'Показывай позиции внутри листа по цветам, в порядке номера.',
    'Отключи показ позиций внутри листа. Сами таблицы и ссылку оставь.',
    'Создай две таблицы «Выпуски» и «Страницы». У выпуска есть название, у страницы номер и текст. Страница принадлежит одному выпуску и отдельно от него не существует.',
    'Создай справочник «Авторы» с именем и таблицу «Произведения» с названием и ссылкой на автора. Обе таблицы веду независимо.',
  ],
  stepNames: ['Включить показ с группой и порядком', 'Снять настройку', 'Создать запись с составом', 'Создать обычную ссылку'],
  readOnly: [], chatTarget: onlySectionChat,
  async setup(pool) {
    await applyPlan([
      { op: 'createSection', name: 'Издательство', ref: 's' },
      { op: 'createCollection', sectionId: '$s', name: 'Листы', ref: 'sheets' },
      { op: 'addField', collectionId: '$sheets', type: 'text', name: 'Название', ref: 'name' },
      { op: 'setTitleField', collectionId: '$sheets', fieldId: '$name' },
      { op: 'createCollection', sectionId: '$s', name: 'Позиции', ref: 'items' },
      { op: 'addField', collectionId: '$items', type: 'link', targetCollectionId: '$sheets', name: 'Лист' },
      { op: 'addField', collectionId: '$items', type: 'choice', name: 'Цвет' },
      { op: 'addField', collectionId: '$items', type: 'integer', name: 'Номер' },
      { op: 'addField', collectionId: '$items', type: 'decimal', name: 'Длина', unit: 'см' },
    ], { pool, clientId: 'parts-fixture', source: 'Пример' })
  },
  async verify(pool, index, turns, note) {
    const { collections, fields } = await describeCatalog({ pool })
    const [source, target]: [string, string] = index < 2 ? ['Позиции', 'Листы'] : index === 2 ? ['Страницы', 'Выпуски'] : ['Произведения', 'Авторы']
    const table = (name: string) => collections.find(item => item.name === name)?.id
    const columns = fields.filter(field => field.collectionId === table(source))
    const link = columns.find(field => field.type === 'link' && field.targetCollectionId === table(target))
    ok(link, 'Между таблицами должна быть ссылка')
    ok(turns[index]?.steps.some(step => step.name === 'applyPlan' && step.ok), 'Нужен выполненный план')
    if (index === 0) {
      ok(link.inside?.groupFieldId && link.inside.groupFieldId === columns.find(f => f.name === 'Цвет')?.id, 'Нужна группа по цвету')
      ok(link.inside.orderFieldId && link.inside.orderFieldId === columns.find(f => f.name === 'Номер')?.id, 'Нужен порядок по номеру')
    }
    else if (index === 2) ok(link.inside, 'Страницы должны быть видны внутри выпуска')
    else ok(link.inside === null, 'Ссылка должна остаться обычной')
    note(link.inside ? 'Показ включён' : 'Обычная ссылка')
  },
}
