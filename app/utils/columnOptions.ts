import type { BoardColor } from '#shared/boards'
import type { Plan } from '#shared/commands'
import type { Catalog } from '#shared/model'

type Option = Catalog['options'][number]
export type ColumnOptionDraft = { key: string, original?: Option, name: string, color?: BoardColor }

export function columnOptions(options: Option[], fieldId?: string): ColumnOptionDraft[] {
  return options.filter(option => option.fieldId === fieldId && !option.archived)
    .map(option => ({ key: option.id, original: option, name: option.name, color: option.color }))
}

export function columnOptionCommands(fieldId: string, options: ColumnOptionDraft[]): Plan {
  const plan: Plan = []
  for (const { original, color, name: input } of options) {
    const name = input.trim()
    if (!original) {
      plan.push({ op: 'addOption', fieldId, name, ...(color && { color }) })
      continue
    }
    let version = original.version
    if (color && color !== original.color) {
      plan.push({ op: 'setOptionColor', optionId: original.id, color, expectedVersion: version++ })
    }
    if (name !== original.name) plan.push({ op: 'renameOption', optionId: original.id, name, expectedVersion: version })
  }
  return plan
}
