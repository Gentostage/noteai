import { integer, jsonb, text, timestamp, uuid } from 'drizzle-orm/pg-core'
import { app } from '../server/db/schema'

// В INSERT Drizzle перечисляет даже столбцы со значением DEFAULT.
// До 0031 в группе не было имени и ID ключа агента.
export const groupsBefore0031 = app.table('change_groups', {
  id: uuid().primaryKey().defaultRandom(),
  clientId: text('client_id').notNull(),
  position: integer().generatedAlwaysAsIdentity(),
  messageId: uuid('message_id'),
  source: text().notNull(),
  schemaVersion: integer('schema_version').notNull(),
  refs: jsonb().$type<Record<string, string>>().notNull(),
  undoOf: uuid('undo_of'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})
