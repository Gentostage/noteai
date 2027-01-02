import { fieldTypeLabels, type FieldType } from '#shared/fields'

export type ColumnKind = FieldType | 'formula'

export const columnKindLabels: Record<ColumnKind, string> = {
  ...fieldTypeLabels,
  formula: 'Расчёт',
}

export const columnKinds = Object.keys(columnKindLabels) as ColumnKind[]
export const columnKindLabel = (kind: ColumnKind) => columnKindLabels[kind]
