import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { applyPlan, describeCatalog, undoGroup } from '../server/engine'
import { useTestDatabase } from './database'

const pool = useTestDatabase()
const context = () => ({ pool, clientId: randomUUID(), source: 'Тест каталога' })

async function fixture(name: string) {
  return applyPlan([
    { op: 'createSection', name, ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Занятия', ref: 'one' },
    { op: 'createCollection', sectionId: '$s', name: 'Виды спорта', ref: 'two' },
    { op: 'addField', collectionId: '$one', name: 'Дата', type: 'date', ref: 'first' },
    { op: 'addField', collectionId: '$one', name: 'Зал', type: 'choice', ref: 'second' },
    { op: 'addOption', fieldId: '$second', name: 'Центр', ref: 'a' },
    { op: 'addOption', fieldId: '$second', name: 'Восток', ref: 'b' },
    { op: 'createRelation', sourceCollectionId: '$one', targetCollectionId: '$two', name: 'Категории', ref: 'rel' },
  ], context())
}

it('сохраняет позиции объектов при переименовании, выдаёт их по позиции', async () => {
  const { refs } = await fixture('Порядок')
  const before = await describeCatalog({ pool })
  await applyPlan([
    { op: 'renameSection', sectionId: refs.s, name: 'Я' },
    { op: 'renameCollection', collectionId: refs.one, name: 'Я' },
    { op: 'renameField', fieldId: refs.first, name: 'Я' },
    { op: 'renameOption', optionId: refs.a, name: 'Я' },
  ], context())
  const after = await describeCatalog({ pool })
  for (const items of ['sections', 'collections', 'fields', 'options'] as const) {
    const positions = after[items].map(row => row.position)
    expect(positions.every(Number.isInteger)).toBe(true)
    expect(positions).toEqual([...positions].sort((a, b) => a - b))
    expect(positions).toEqual(before[items].map(row => row.position))
    expect(after[items].map(row => row.id)).toEqual(before[items].map(row => row.id))
  }
})

it('сравнивает все активные имена без учёта регистра, после архива разрешает такое же имя', async () => {
  const { refs } = await fixture('Регистр')
  for (const command of [
    { op: 'createSection', name: 'РЕГИСТР' },
    { op: 'createCollection', sectionId: refs.s, name: 'занятия' },
    { op: 'addField', collectionId: refs.one, name: 'дата', type: 'date' },
    { op: 'addOption', fieldId: refs.second, name: 'центр' },
    { op: 'createRelation', sourceCollectionId: refs.one, targetCollectionId: refs.two, name: 'категории' },
  ]) {
    await expect(applyPlan([command], context())).rejects.toMatchObject({ code: 'CONFLICT' })
  }
  await applyPlan([
    { op: 'archiveField', fieldId: refs.first },
    { op: 'addField', collectionId: refs.one, name: 'дата', type: 'date' },
  ], context())
})

it('защищает поле-название, разрешает смену и отмену, отклоняет поле чужой коллекции', async () => {
  const { refs } = await fixture('Заголовок')
  const set = (fieldId: string | null) => ({ op: 'setTitleField', collectionId: refs.one, fieldId })
  await applyPlan([set(refs.first!)], context())
  await expect(applyPlan([{ op: 'archiveField', fieldId: refs.first }], context())).rejects.toMatchObject({ code: 'DEPENDENCY' })
  await expect(applyPlan([{ ...set(refs.first!), collectionId: refs.two }], context())).rejects.toMatchObject({ code: 'VALIDATION' })
  const replacement = await applyPlan([set(refs.second!)], context())
  await undoGroup(replacement.groupId, context())
  const catalog = await describeCatalog({ pool })
  expect(catalog.collections.find(c => c.id === refs.one)?.titleFieldId).toBe(refs.first)
  await applyPlan([set(null), { op: 'archiveField', fieldId: refs.first }], context())
})

it('переименовывает вариант и связь, архивирует только неиспользуемый вариант и отменяет группу', async () => {
  const { refs } = await fixture('Справочники')
  const group = await applyPlan([
    { op: 'renameOption', optionId: refs.a, name: 'Север' },
    { op: 'archiveOption', optionId: refs.b },
    { op: 'renameRelation', relationId: refs.rel, name: 'Дисциплины' },
  ], context())
  const after = await describeCatalog({ pool })
  expect(after.options.find(o => o.id === refs.a)?.name).toBe('Север')
  expect(after.options.find(o => o.id === refs.b)).toBeUndefined()
  expect(after.relations.find(r => r.id === refs.rel)?.name).toBe('Дисциплины')
  await undoGroup(group.groupId, context())
  const before = await describeCatalog({ pool })
  expect(before.options.find(o => o.id === refs.a)?.name).toBe('Центр')
  expect(before.options.find(o => o.id === refs.b)?.name).toBe('Восток')
  expect(before.relations.find(r => r.id === refs.rel)?.name).toBe('Категории')
  await applyPlan([{ op: 'createRecord', collectionId: refs.one, values: { [refs.second!]: refs.b } }], context())
  await expect(applyPlan([{ op: 'archiveOption', optionId: refs.b }], context())).rejects.toMatchObject({ code: 'DEPENDENCY' })
})

it('даёт целостный каталог версии до или после параллельной архивации раздела', async () => {
  const { refs, schemaVersion } = await fixture('Снимок')
  const [snapshot, archive] = await Promise.all([
    describeCatalog({ pool }),
    applyPlan([{ op: 'archiveSection', sectionId: refs.s }], context()),
  ])
  const visible = (catalog: typeof snapshot) => [
    catalog.sections.some(o => o.id === refs.s), catalog.collections.some(o => o.id === refs.one),
    catalog.fields.some(o => o.id === refs.second), catalog.options.some(o => o.id === refs.a),
    catalog.relations.some(o => o.id === refs.rel),
  ]
  expect([schemaVersion, archive.schemaVersion]).toContain(snapshot.schemaVersion)
  expect(visible(snapshot)).toEqual(Array(5).fill(snapshot.schemaVersion === schemaVersion))
  const final = await describeCatalog({ pool })
  expect(final.schemaVersion).toBe(archive.schemaVersion)
  expect(visible(final)).toEqual(Array(5).fill(false))
})
