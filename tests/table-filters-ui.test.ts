import { describe, expect, it } from 'vitest'
import type { Catalog, FieldMeta, TableFilterMeta } from '../shared/model'
import type { TableCondition } from '../shared/query'
import { conditionField, conditionLabel, matchingTableFilter, visibleTableFilters } from '../app/utils/tableFilters'

const entity = { position: 0, version: 1, archived: false }
const field = (id: string, type: FieldMeta['type'], name = id, collectionId = 'tasks'): FieldMeta => ({
  ...entity, id, type, collectionId, name, aggregates: [], targetCollectionId: null, unit: null,
})
const status = field('status', 'choice', 'Состояние')
const project = { ...field('project', 'link', 'Проект'), targetCollectionId: 'projects' }
const company = { ...field('company', 'link', 'Организация', 'projects'), targetCollectionId: 'companies' }
const done = field('done', 'boolean', 'Готово')
const catalog: Catalog = {
  schemaVersion: 1, sections: [], relations: [], options: [],
  fields: [status, project, company, done],
  collections: ['tasks', 'projects', 'companies'].map(id => ({ ...entity, id, name: id, sectionId: 'workspace', titleFieldId: null })),
}
const save = (id: string, filter: TableCondition[], groupBy: string | null = null): TableFilterMeta => ({
  ...entity, collectionId: 'tasks', id, name: id, filter, groupBy,
})
const selected: TableCondition = { field: { fieldId: status.id }, op: 'in', values: ['a', 'b'], empty: true }
const onlyDone: TableCondition = { field: { fieldId: done.id }, op: 'eq', value: true }
const linked: TableCondition = { field: { fieldId: company.id, via: project.id }, op: 'eq', value: 'studio' }

describe('Сохранённые отборы', () => {
  it('сопоставляет условия и значения независимо от порядка, учитывает группировку и «Пусто»', () => {
    const first = save('first', [selected, onlyDone], status.id)
    const same = save('same', [onlyDone, { ...selected, values: ['b', 'a', 'b'] }], status.id)
    const saved = [first, same]
    expect(matchingTableFilter(saved, same.filter, status.id, catalog.fields, same.id)).toBe(same)
    expect(matchingTableFilter(saved, same.filter, undefined, catalog.fields)).toBeUndefined()
    expect(matchingTableFilter(saved, [onlyDone, { ...selected, empty: false }], status.id, catalog.fields)).toBeUndefined()
  })

  it('сопоставляет чипы из виджета с теми же условиями из редактора', () => {
    const single = save('single', [{ field: linked.field, op: 'in', values: ['studio'] }, { field: selected.field, op: 'in', values: [], empty: true }])
    const fromWidget: TableCondition[] = [{ field: selected.field, op: 'isNull' }, linked]
    expect(matchingTableFilter([single], fromWidget, undefined, catalog.fields)).toBe(single)
    expect(matchingTableFilter([single], [fromWidget[0]!, { ...linked, field: { fieldId: company.id } }], undefined, catalog.fields)).toBeUndefined()
  })

  it('скрывает весь отбор при архивировании поля условия, ссылки или поля группировки', () => {
    const byCompany = save('linked', [linked])
    const grouped = save('grouped', [onlyDone], project.id)
    const byStatus = save('choices', [selected])
    const views = { ...catalog, tableFilters: [byCompany, grouped, byStatus] }
    expect(visibleTableFilters(views, 'tasks')).toEqual([byCompany, grouped, byStatus])
    const archivedLink = { ...views, fields: [status, { ...project, archived: true }, company, done] }
    expect(visibleTableFilters(archivedLink, 'tasks')).toEqual([byStatus])
    const archivedStatus = { ...views, fields: [{ ...status, archived: true }, project, company, done] }
    expect(visibleTableFilters(archivedStatus, 'tasks')).toEqual([byCompany, grouped])
  })

  it('показывает путь и подпись связи, сохраняя значение архивного варианта', () => {
    expect(conditionField(linked.field, 'tasks', catalog)?.name).toBe('Проект → Организация')
    const label = (id: string) => id === 'studio' ? 'Студия' : 'Запись недоступна'
    expect(conditionLabel(linked, company, catalog, 'Europe/Moscow', label)).toBe('Студия')
    expect(conditionLabel({ ...selected, values: ['a'] }, status, catalog, 'Europe/Moscow', label)).toBe('Архивный вариант, Пусто')
    expect(conditionLabel({ field: onlyDone.field, op: 'isNull' }, done, catalog, 'Europe/Moscow', label)).toBe('Пусто')
  })

  it('показывает время точного равенства в часовом поясе пользователя с дробной секундой', () => {
    const time = field('time', 'datetime', 'Создано')
    const condition = { field: { fieldId: time.id }, op: 'eq', value: '2027-01-01T22:04:06.123456Z' } as const
    const label = conditionLabel(condition, time, catalog, 'Europe/Moscow', () => '')
    expect(label).toContain('2 янв.')
    expect(label).toContain('01:04:06,123456')
  })
})
