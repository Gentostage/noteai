import { boolean, integer, jsonb, text, uuid } from 'drizzle-orm/pg-core'
import { app } from '../server/db/schema'

// До 0032 у коллекции нет columns. Drizzle перечисляет все поля и при INSERT.
export const collectionsBefore0032 = app.table('collections', {
  id: uuid().primaryKey().defaultRandom(),
  name: text().notNull(),
  position: integer().generatedAlwaysAsIdentity(),
  archived: boolean().notNull().default(false),
  version: integer().notNull().default(1),
  sectionId: uuid('section_id').notNull(),
  titleFieldId: uuid('title_field_id'),
  excludeFromTotalsFieldId: uuid('exclude_from_totals_field_id'),
  event: jsonb(),
})
