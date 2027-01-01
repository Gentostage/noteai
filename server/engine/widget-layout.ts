import { isDeepStrictEqual } from 'node:util'
import type { ChartMeta } from '../../shared/model'
import {
  widgetBlocks, widgetDefinitionSchema, widgetInputs, widgetSlots, widgetTemplates,
  type WidgetBinding, type WidgetBlock, type WidgetCommand, type WidgetLayout, type WidgetMeta, type WidgetPatch,
} from '../../shared/widgets'
import { EngineError, parse } from './errors'

type CreateWidget = Extract<WidgetCommand, { op: 'create' }>
type EditWidget = Extract<WidgetCommand, { op: 'edit' }>
type Builtin = typeof widgetTemplates[number]
type Definition = Pick<WidgetMeta, 'root' | 'style' | 'bindings'>
type Container = Extract<WidgetBlock, { children: WidgetBlock[] }>

export function invalid(message: string, validationReason?: string): never {
  throw new EngineError('VALIDATION', message, {}, validationReason)
}

export function isBuiltIn(template: string): template is Builtin {
  return widgetTemplates.some(t => t === template)
}

export function builtIn(
  template: Builtin, slots: string[] = [], chartType: ChartMeta['type'] = 'line',
): WidgetLayout {
  const title: WidgetBlock = { id: 'title', kind: 'title', ...(slots.includes('name') ? { slot: 'name' } : {}) }
  const value: WidgetBlock = { id: 'value', kind: 'value', slot: 'value', size: template === 'card' ? 'lg' : 'md' }
  const extra: WidgetBlock[] = slots.includes('caption') ? [{ id: 'caption', kind: 'caption', slot: 'caption' }] : []
  const style = { background: 'surface', pattern: 'none', accent: 'blue' } as const
  if (template === 'chart') return {
    style: { ...style, size: 'full' }, root: { id: 'chart', kind: 'chart', slot: 'data', chartType },
  }
  if (template === 'card') return {
    style: { ...style, size: 'medium', background: 'blue' },
    root: { id: 'root', kind: 'stack', align: 'between', gap: 'md', children: [
      title, { id: 'body', kind: 'stack', gap: 'xs', children: [value, ...extra] },
    ] },
  }
  const children: WidgetBlock[] = [title]
  if (template === 'list') children.push({ id: 'list', kind: 'list', slot: 'data' })
  else {
    children.push(value)
    if (template === 'progress') children.push({ id: 'progress', kind: 'progress', slot: 'value', limit: 'limit' })
    children.push(...extra)
  }
  return {
    style: { ...style, size: template === 'list' ? 'full' : 'small' },
    root: { kind: 'stack', id: 'root', gap: 'sm', children },
  }
}

export function createDefinition(command: CreateWidget, saved?: WidgetLayout): Definition {
  const { template, root, chartType, bindings, style } = command
  if (Boolean(template) === Boolean(root)) {
    invalid('Выберите один вариант: template или собственное дерево root.', 'commands[], нужен ровно один из template и root')
  }
  if (chartType && template !== 'chart') {
    invalid('chartType задаётся только для шаблона chart.', 'commands[].chartType, допустим только для шаблона графика')
  }
  const layout = saved ?? (template && isBuiltIn(template) ? builtIn(template, Object.keys(bindings), chartType)
    : { root, style: { background: 'surface', size: 'medium', accent: 'blue', pattern: 'none' } })
  return parse(widgetDefinitionSchema, { root: layout.root, style: { ...layout.style, ...style }, bindings })
}

function patchBlock(root: WidgetBlock, patch: WidgetPatch): WidgetBlock {
  const blocks = widgetBlocks(root)
  function find(id: string, field: 'id' | 'parentId' | 'withId') {
    return blocks.find(b => b.id === id) ?? invalid(`Блок «${id}» не найден. Запросите актуальное дерево.`,
      `commands[].patches[].${field}, блок не найден`)
  }
  function parent(id: string) {
    const container = blocks.find((b): b is Container => 'children' in b && b.children.some(child => child.id === id))
    return container ?? invalid('Корневой блок нельзя перемещать или удалять. Замените его целиком или измените дочерние блоки.',
      'commands[].patches[], действие недоступно для корневого блока')
  }
  function insert(item: WidgetBlock, parentId: string, beforeId?: string) {
    const container = find(parentId, 'parentId')
    if (!('children' in container)) {
      invalid('Для вставки выберите stack, row или columns в parentId.', 'commands[].patches[].parentId, нужен контейнер')
    }
    const index = beforeId ? container.children.findIndex(b => b.id === beforeId) : container.children.length
    if (index < 0) {
      invalid('Блок beforeId должен находиться в выбранном контейнере.', 'commands[].patches[].beforeId, блок вне контейнера')
    }
    container.children.splice(index, 0, item)
  }
  if (patch.op === 'insert') {
    if (widgetBlocks(patch.block).some(b => blocks.some(old => old.id === b.id))) {
      invalid('Задайте новым блокам уникальные ID.', 'commands[].patches[].block, повторяется идентификатор блока')
    }
    insert(structuredClone(patch.block), patch.parentId, patch.beforeId)
    return root
  }
  const current = find(patch.id, 'id')
  if (patch.op === 'set') {
    Object.assign(current, patch.props)
    return root
  }
  if (patch.op === 'replace' && current === root) return structuredClone(patch.block)
  const siblings = parent(current.id).children
  const index = siblings.indexOf(current)
  if (patch.op === 'swap') {
    const other = find(patch.withId, 'withId')
    if (widgetBlocks(current).includes(other) || widgetBlocks(other).includes(current)) {
      invalid('Нельзя поменять местами родительский и вложенный блоки.', 'commands[].patches[], блоки совпадают или один вложен в другой')
    }
    const target = parent(other.id).children
    const targetIndex = target.indexOf(other)
    siblings[index] = other
    target[targetIndex] = current
  }
  else if (patch.op === 'replace') siblings[index] = structuredClone(patch.block)
  else {
    siblings.splice(index, 1)
    if (patch.op === 'move') {
      if (widgetBlocks(current).includes(find(patch.parentId, 'parentId'))) {
        invalid('Блок нельзя переместить внутрь самого себя.', 'commands[].patches[].parentId, контейнер совпадает с блоком или вложен в него')
      }
      insert(current, patch.parentId, patch.beforeId)
    }
  }
  return root
}

export function editDefinition(widget: WidgetMeta, command: EditWidget): Definition {
  let root = structuredClone(widget.root)
  for (const patch of command.patches ?? []) root = patchBlock(root, patch)
  // Удаление последнего блока со слотом снимает и зависимость от источника.
  const slots = widgetSlots(root)
  const kept = Object.entries(widget.bindings).filter(([id]) => slots.has(id))
  const result = parse(widgetDefinitionSchema, {
    root, style: { ...widget.style, ...command.style }, bindings: { ...Object.fromEntries(kept), ...command.bindings },
  })
  if ((!command.title || command.title === widget.title) && isDeepStrictEqual(result, {
    root: widget.root, style: widget.style, bindings: widget.bindings,
  })) invalid('Виджет уже выглядит так. Укажите отличающееся свойство.', 'commands[], виджет не изменился')
  return result
}

// При копировании заменяем ссылку на исходную запись в привязках и фильтрах.
export function copyBindings(bindings: Record<string, WidgetBinding>, recordId: string) {
  const inputs = Object.values(bindings).flatMap(widgetInputs)
  const sourceIds = new Set(inputs.flatMap(input => input.kind === 'record' ? [input.recordId] : input.query.recordIds ?? []))
  if (sourceIds.size !== 1) {
    invalid('Для копии у виджета должна быть одна основная запись. Для других данных сохраните шаблон и задайте bindings.',
      'commands[].widgetId, для копии нужна одна основная запись')
  }
  const [original] = sourceIds
  const sameRecord = (value: unknown) => typeof value === 'string' && value.toLowerCase() === original
  const copy = structuredClone(bindings)
  for (const input of Object.values(copy).flatMap(widgetInputs)) {
    if (input.kind === 'record') input.recordId = recordId
    else {
      const { query } = input
      if (query.recordIds) query.recordIds = query.recordIds.map(id => id === original ? recordId : id)
      if (query.sinceLast && query.sinceLast.markerValue === original) query.sinceLast.markerValue = recordId
      for (const filter of query.filters) {
        if (filter.op === 'in') filter.value = filter.value.map(v => sameRecord(v) ? recordId : v)
        else if ('value' in filter && sameRecord(filter.value)) filter.value = recordId
      }
    }
  }
  return copy
}
