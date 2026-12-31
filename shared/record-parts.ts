import type { RecordRow } from './model'

export const partPageSize = 200

export type PartPreview = { recordId: string, fieldId: string, value: string[] | number }

export type RecordPartGroup = {
  fieldId: string
  groupId: string | null
  maximum: number | null
  lastId: string
  filled: string[]
}

export type RecordParts = {
  total: number
  revision: string
  version: number
  rows: { fieldId: string, row: RecordRow }[]
  groups: RecordPartGroup[]
}

export type ExpectedParts = {
  collectionId: string
  recordId: string
  expectedVersion: number
  revision: string
}
