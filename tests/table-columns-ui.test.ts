import { describe, expect, it } from 'vitest'
import type { FieldMeta } from '../shared/model'
import { moveTableColumn, tableColumnLayout } from '../app/utils/collectionColumns'

function field(id: string, position: number): FieldMeta {
  return {
    id, position, version: 1, archived: false, name: id, collectionId: 'table', type: 'text',
    aggregates: [], targetCollectionId: null, unit: null,
  }
}

const [title, date, sum, notes, category] = [
  field('Название', 1), field('Дата', 2), field('Сумма', 3), field('Комментарий', 4), field('Категория', 5),
] as const

describe('Настройки столбцов таблицы', () => {
  it('при первой настройке сохраняет текущий отбор, закрепляет название и оставляет остальные столбцы скрытыми', () => {
    expect(tableColumnLayout([title, date, sum, notes], [sum, date], null, title.id)).toEqual([
      { fieldId: title.id }, { fieldId: sum.id }, { fieldId: date.id }, { fieldId: notes.id, hidden: true },
    ])
  })

  it('после настройки использует сохранённый порядок и ширину, добавляет новый столбец в конец', () => {
    const saved = [
      { fieldId: date.id, width: 240 }, { fieldId: notes.id, hidden: true }, { fieldId: title.id, hidden: true }, { fieldId: sum.id },
    ]
    expect(tableColumnLayout([title, date, notes, category], [title], saved, title.id)).toEqual([
      { fieldId: title.id }, { fieldId: date.id, width: 240 }, { fieldId: notes.id, hidden: true }, { fieldId: category.id },
    ])
  })

  it('переставляет выбранный столбец с его настройками и сохраняет закреплённое название первым', () => {
    const layout = [{ fieldId: title.id }, { fieldId: date.id }, { fieldId: sum.id, width: 180, hidden: true }]
    expect(moveTableColumn(layout, sum.id, date.id, false, title.id)).toEqual([layout[0], layout[2], layout[1]])
    expect(moveTableColumn(layout, date.id, title.id, false, title.id)).toBe(layout)
    expect(moveTableColumn(layout, date.id, title.id, true, title.id)).toBe(layout)
    expect(moveTableColumn(layout, title.id, date.id, true, title.id)).toBe(layout)
  })
})
