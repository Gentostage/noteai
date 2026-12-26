import { describe, expect, it } from 'vitest'
import { smallDirectories } from '../server/assistant/directories'
import { applyPlan, describeCatalog } from '../server/engine'
import { withTemporaryDatabase } from './temp-db'

const timeZone = 'Europe/Moscow'

describe('контекст небольших справочников', () => {
  it('передаёт счета и категории с UUID, сохраняя одинаковые подписи', async () => {
    await withTemporaryDatabase(async (pool) => {
      const { refs } = await applyPlan([
        { op: 'createSection', name: 'Пробный учёт', ref: 'section' },
        { op: 'createCollection', sectionId: '$section', name: 'Счета', ref: 'accounts' },
        { op: 'createCollection', sectionId: '$section', name: 'Категории', ref: 'categories' },
        { op: 'createCollection', sectionId: '$section', name: 'Операции', ref: 'operations' },
        { op: 'addField', collectionId: '$accounts', name: 'Заметка', type: 'text', ref: 'note' },
        { op: 'addField', collectionId: '$accounts', name: 'Вывеска', type: 'text', ref: 'label' },
        { op: 'setTitleField', collectionId: '$accounts', fieldId: '$label' },
        { op: 'addField', collectionId: '$categories', name: 'Название', type: 'text', ref: 'categoryName' },
        { op: 'addField', collectionId: '$operations', name: 'Счёт', type: 'link', targetCollectionId: '$accounts' },
        { op: 'addField', collectionId: '$operations', name: 'Счёт назначения', type: 'link', targetCollectionId: '$accounts' },
        { op: 'addField', collectionId: '$operations', name: 'Категория', type: 'link', targetCollectionId: '$categories' },
        {
          op: 'createRecord', collectionId: '$accounts', ref: 'firstCard',
          values: { $note: 'Иная заметка', $label: ' Карта ' },
        },
        { op: 'createRecord', collectionId: '$accounts', ref: 'secondCard', values: { $label: 'Карта' } },
        { op: 'createRecord', collectionId: '$accounts', ref: 'dollar', values: { $label: 'Долларовый' } },
        { op: 'createRecord', collectionId: '$accounts', ref: 'deleted', values: { $label: 'Удалённый' } },
        { op: 'deleteRecord', collectionId: '$accounts', recordId: '$deleted' },
        { op: 'createRecord', collectionId: '$categories', ref: 'cafe', values: { $categoryName: 'Кафе' } },
        { op: 'createRecord', collectionId: '$categories', ref: 'other', values: { $categoryName: 'Разное' } },
      ], { pool, clientId: 'directory-accounts', source: 'Тестовые справочники' })

      const directories = await smallDirectories(pool, await describeCatalog({ pool }), timeZone)
      expect(Object.keys(directories)).toEqual([refs.accounts, refs.categories])
      expect(directories[refs.accounts!]).toHaveLength(3)
      expect(directories[refs.accounts!]).toEqual(expect.arrayContaining([
        { id: refs.firstCard, label: 'Карта' },
        { id: refs.secondCard, label: 'Карта' },
        { id: refs.dollar, label: 'Долларовый' },
      ]))
      expect(directories[refs.categories!]).toHaveLength(2)
      expect(directories[refs.categories!]).toEqual(expect.arrayContaining([
        { id: refs.cafe, label: 'Кафе' },
        { id: refs.other, label: 'Разное' },
      ]))
    })
  })

  it('включает все 30 записей и пропускает большие, пустые, неполные и архивные справочники', async () => {
    await withTemporaryDatabase(async (pool) => {
      const { refs } = await applyPlan([
        { op: 'createSection', name: 'Набор размеров', ref: 'section' },
        { op: 'createCollection', sectionId: '$section', name: 'Ссылки', ref: 'owner' },
        ...['limit', 'large', 'empty', 'unreadable', 'archived'].flatMap(ref => [
          { op: 'createCollection', sectionId: '$section', name: ref, ref },
          { op: 'addField', collectionId: `$${ref}`, name: 'Название', type: 'text', ref: `${ref}Title` },
          {
            op: 'addField', collectionId: '$owner', name: ref,
            type: 'link', targetCollectionId: `$${ref}`, ref: `${ref}Link`,
          },
        ]),
        ...Array.from({ length: 30 }, (_, index) => ({
          op: 'createRecord', collectionId: '$limit', values: { $limitTitle: `Номер ${index + 1}` },
        })),
        ...Array.from({ length: 31 }, (_, index) => ({
          op: 'createRecord', collectionId: '$large', values: { $largeTitle: `Номер ${index + 1}` },
        })),
        { op: 'createRecord', collectionId: '$unreadable', values: { $unreadableTitle: 'Читаемая запись' } },
        { op: 'createRecord', collectionId: '$unreadable', values: { $unreadableTitle: '\u200b' } },
        { op: 'createRecord', collectionId: '$archived', values: { $archivedTitle: 'Старая категория' } },
        { op: 'archiveField', fieldId: '$archivedLink' },
        { op: 'archiveCollection', collectionId: '$archived' },
      ], { pool, clientId: 'directory-sizes', source: 'Справочники разных размеров' })

      const directories = await smallDirectories(pool, await describeCatalog({ pool }), timeZone)
      expect(Object.keys(directories)).toEqual([refs.limit])
      expect(directories[refs.limit!]?.map(entry => entry.label)).toEqual(
        Array.from({ length: 30 }, (_, index) => `Номер ${30 - index}`),
      )
    })
  })

  it('использует активный вариант выбора как настроенную подпись', async () => {
    await withTemporaryDatabase(async (pool) => {
      const { refs } = await applyPlan([
        { op: 'createSection', name: 'Настроенные подписи', ref: 'section' },
        { op: 'createCollection', sectionId: '$section', name: 'Помещения', ref: 'rooms' },
        { op: 'createCollection', sectionId: '$section', name: 'Бронирования', ref: 'bookings' },
        { op: 'addField', collectionId: '$rooms', type: 'choice', name: 'Стиль', ref: 'style' },
        { op: 'addOption', fieldId: '$style', name: 'Зелёный', ref: 'green' },
        { op: 'setTitleField', collectionId: '$rooms', fieldId: '$style' },
        { op: 'addField', collectionId: '$bookings', type: 'link', targetCollectionId: '$rooms', name: 'Помещение' },
        { op: 'createRecord', collectionId: '$rooms', ref: 'room', values: { $style: '$green' } },
      ], { pool, clientId: 'directory-choice-title', source: 'Отображение варианта выбора' })

      expect(await smallDirectories(pool, await describeCatalog({ pool }), timeZone)).toEqual({
        [refs.rooms!]: [{ id: refs.room, label: 'Зелёный' }],
      })
    })
  })

  it('учитывает байты общего контекста и добавляет справочники только целиком', async () => {
    await withTemporaryDatabase(async (pool) => {
      const { refs } = await applyPlan([
        { op: 'createSection', name: 'Ограничение контекста', ref: 'section' },
        { op: 'createCollection', sectionId: '$section', name: 'Источники ссылок', ref: 'source' },
        ...['first', 'second', 'short'].flatMap(ref => [
          { op: 'createCollection', sectionId: '$section', name: ref, ref },
          { op: 'addField', collectionId: `$${ref}`, name: 'Название', type: 'text', ref: `${ref}Title` },
          { op: 'addField', collectionId: '$source', name: ref, type: 'link', targetCollectionId: `$${ref}` },
        ]),
        ...['first', 'second'].flatMap(ref => Array.from({ length: 30 }, () => ({
          op: 'createRecord', collectionId: `$${ref}`, values: { [`$${ref}Title`]: 'А'.repeat(150) },
        }))),
        { op: 'createRecord', collectionId: '$short', ref: 'shortEntry', values: { $shortTitle: 'Малый' } },
      ], { pool, clientId: 'directory-budget', source: 'Ограниченный объём заголовков' })

      const directories = await smallDirectories(pool, await describeCatalog({ pool }), timeZone)
      expect(Object.keys(directories)).toEqual([refs.first, refs.short])
      expect(directories[refs.first!]).toHaveLength(30)
      expect(directories[refs.short!]).toEqual([{ id: refs.shortEntry, label: 'Малый' }])
    })
  })
})
