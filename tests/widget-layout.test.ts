import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { querySchema } from '../shared/query'
import {
  widgetBlockSchema, widgetBlocks, widgetCommandSchema, widgetDefinitionSchema, widgetLimits,
  widgetPlanSchema, widgetSlots, widgetTemplates, type WidgetBlock,
} from '../shared/widgets'
import { builtIn, createDefinition, editDefinition } from '../server/engine/widget-layout'

const binding = { kind: 'record', collectionId: randomUUID(), recordId: randomUUID(), fieldId: randomUUID() } as const
const value = { id: 'value', kind: 'value', slot: 'amount' } as const
const style = builtIn('number').style
const card = { sectionId: randomUUID(), title: 'Пробег', bindings: { amount: binding } }
const widget = {
  ...card, root: { id: 'root', kind: 'stack', children: [value, { id: 'title', kind: 'title' }] } as WidgetBlock,
  style, version: 1, position: 1, pinned: false, id: randomUUID(),
}
const edit = { op: 'edit', sectionId: widget.sectionId, widgetId: widget.id, expectedVersion: 1 } as const

it.each(widgetTemplates)('шаблон %s собирается из проверяемых блоков без привязки к таблицам', (template) => {
  const view = builtIn(template)
  const slots = widgetSlots(view.root)
  const data = { kind: 'query', query: querySchema.parse({
    collectionId: binding.collectionId, aggregates: [{ op: 'count', key: 'total' }],
  }) } as const
  const bindings = Object.fromEntries([...slots].map(k => [k, k === 'data' ? data : binding]))
  const definition = createDefinition({ op: 'create', ...card, template, bindings })
  expect(definition).toEqual({ ...view, bindings })
  expect(JSON.stringify(view)).not.toContain(binding.recordId)
})

it.each(Object.entries(widgetLimits))('ограничивает число блоков в размере %s', (size, limit) => {
  const children: WidgetBlock[] = [value]
  for (let i = 0; i < limit - 2; i++) children.push({ kind: 'title', id: 'title' + i })
  const spec = { style: { ...style, size }, root: { id: 'root', kind: 'stack', children }, bindings: card.bindings }
  expect(widgetDefinitionSchema.safeParse(spec).success).toBe(true)
  children.push({ kind: 'title', id: 'extra' })
  expect(widgetDefinitionSchema.safeParse(spec).success).toBe(false)
})

it('ограничивает рекурсию до обхода глубокого дерева и запрещает циклы патча', () => {
  let tree: WidgetBlock = value
  for (let i = 0; i < 10_000; i++) tree = { id: 't' + i, kind: 'stack', children: [tree] }
  expect(widgetBlockSchema.safeParse(tree).success).toBe(false)
  const nested = { ...widget, root: { id: 'parent', kind: 'stack' as const, children: [widget.root] } }
  expect(() => editDefinition(nested, { ...edit, patches: [{ op: 'move', id: 'root', parentId: 'root' }] }))
    .toThrow('внутрь самого себя')
  expect(() => editDefinition(nested, { ...edit, patches: [{ op: 'swap', id: 'root', withId: 'value' }] }))
    .toThrow('вложенный блоки')
})

it('проверяет закрытые токены, формат источников, ограничения компоновки и уникальность имён', () => {
  const good = { style, root: value, bindings: card.bindings }
  for (const change of [
    { style: { ...style, background: '#ff00ff' } }, { style: { ...style, color: 'white' } },
    { root: { ...value, class: 'invisible' } }, { root: { ...value, css: 'display:none' } },
    { root: { ...value, html: '<b>0</b>' } }, { root: { ...value, id: '__proto__' } },
    { root: { id: 'a', kind: 'stack', children: [value, value] } },
    { root: { id: 'a', kind: 'columns', children: [value] } },
    { root: { id: 'a', kind: 'row', children: [{ ...value, size: 'xl' }] } },
    { root: { id: 'graph', kind: 'chart', chartType: 'line', slot: 'amount' }, style: { ...style, pattern: 'waves' } },
    { root: { id: 'a', kind: 'stack', children: [value, { id: 'icon', kind: 'icon', name: 'custom:logo' }] } },
    { bindings: {} }, { bindings: { ...card.bindings, extra: binding } }, { bindings: { amount: { kind: 'constant', value: 7 } } },
  ]) expect(widgetDefinitionSchema.safeParse({ ...good, ...change }).success).toBe(false)
  expect(widgetCommandSchema.safeParse({ op: 'create', ...card, title: 'x'.repeat(201), root: value }).success).toBe(false)
  expect(widgetPlanSchema.safeParse(Array(13).fill({ ...edit, title: 'Новый' })).success).toBe(false)
})

it('переставляет блоки, меняет только нужные свойства и проверяет конечный результат патча', () => {
  const { root } = editDefinition(widget, { ...edit, patches: [
    { op: 'swap', id: 'value', withId: 'title' },
    { op: 'set', id: 'value', props: { size: 'lg' } },
  ] })
  expect(widgetBlocks(root).map(b => b.id)).toEqual(['root', 'title', 'value'])
  expect(widgetBlocks(widget.root).map(b => b.id)).toEqual(['root', 'value', 'title'])
  expect(() => editDefinition(widget, { ...edit, patches: [{ op: 'remove', id: 'value' }] })).toThrow('с данными')
  expect(() => editDefinition(widget, { ...edit, patches: [{ op: 'set', id: 'value', props: { slot: 'missing' } }] }))
    .toThrow('bindings.missing')
})
