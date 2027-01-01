import type { z } from 'zod'

type Schema = z.core.$ZodType
type Definition = z.core.$ZodTypes['_zod']['def']
type Issue = z.core.$ZodIssue
type Location = { path: string, rule: string, depth: number, schemas: Schema[] }

const rules = {
  invalid_type: 'неверный тип',
  invalid_format: 'неверный формат',
  invalid_value: 'недопустимое значение',
  invalid_union: 'недопустимое значение',
  too_small: 'меньше допустимого',
  too_big: 'больше допустимого',
  not_multiple_of: 'нарушено условие кратности',
  unrecognized_keys: 'неизвестный параметр',
  invalid_key: 'недопустимый ключ',
  invalid_element: 'недопустимый элемент',
  custom: 'не выполнено условие',
} satisfies Record<Issue['code'], string>

function definitions(schema: Schema): Definition[] {
  const def = schema._zod.def as Definition
  switch (def.type) {
    case 'optional':
    case 'nullable':
    case 'default': return definitions(def.innerType)
    case 'pipe': return [...definitions(def.in), ...definitions(def.out)]
    case 'lazy': return definitions((schema as z.core.$ZodLazy)._zod.innerType)
    default: return [def]
  }
}

// null обозначает произвольный ключ. Даже при совпадении с полем другой ветви его нельзя сохранить.
function children(def: Definition, segment: PropertyKey): (Schema | null)[] {
  switch (def.type) {
    case 'object':
      if (typeof segment === 'string' && Object.hasOwn(def.shape, segment)) return [def.shape[segment]!]
      return def.catchall && def.catchall._zod.def.type !== 'never' ? [null] : []
    case 'array': return typeof segment === 'number' ? [def.element] : []
    case 'tuple': {
      const item = typeof segment === 'number' ? def.items[segment] ?? def.rest : undefined
      return item ? [item] : []
    }
    case 'record': return [null]
    case 'union': return def.options.flatMap(option => definitions(option).flatMap(item => children(item, segment)))
    default: return []
  }
}

function locate(schemas: Schema[], issue: Issue, path: string): Location {
  const rule = rules[issue.code]
  for (const [depth, segment] of issue.path.entries()) {
    const next = [...new Set(schemas.flatMap(definitions).flatMap(def => children(def, segment)))]
    if (next.includes(null)) return { path, rule, depth, schemas: [] }
    if (!next.length || typeof segment === 'symbol') return { path, rule: rules.unrecognized_keys, depth, schemas: [] }
    path = typeof segment === 'number' ? `${path}[]` : [path, segment].filter(Boolean).join('.')
    schemas = next.filter(schema => schema !== null)
  }
  return { path, rule, depth: issue.path.length, schemas }
}

function reason(issue: Issue, location: Location): Location {
  if (issue.code !== 'invalid_union' || !issue.errors.length) return location
  const unions = [...new Set(location.schemas.flatMap(definitions))].filter(def => def.type === 'union')
  const union = unions.length === 1 ? unions[0] : undefined
  if (union?.options.length !== issue.errors.length) return location

  // Сравниваем только подтверждённые схемой пути. Во вложенный union спускаемся после выбора ветви.
  let selected: { issue: Issue, location: Location, count: number } | undefined
  for (const [index, errors] of issue.errors.entries()) {
    const first = errors[0]
    if (!first || selected && errors.length > selected.count) continue
    const candidate = locate([union.options[index]!], first, location.path)
    if (!selected || errors.length < selected.count || candidate.depth > selected.location.depth) {
      selected = { issue: first, location: candidate, count: errors.length }
    }
  }
  return selected ? reason(selected.issue, selected.location) : location
}

export function describeValidation(schema: Schema, issue: Issue, prefix: string): string {
  const { path, rule } = reason(issue, locate([schema], issue, prefix))
  return path ? `${path}, ${rule}` : rule
}
