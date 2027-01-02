import { sql } from 'drizzle-orm'
import { maxRecordFiles } from '../../shared/files'
import type { Tx } from '../db'
import type { Field, Relation } from '../db/schema'
import { fieldTypes } from './field-types'
import { column, currencyColumn, relationTable, table } from './names'

const systemColumns = sql`
  id uuid primary key default gen_random_uuid(),
  version integer not null default 1,
  deleted boolean not null default false`

export async function createTable(tx: Tx, collectionId: string) {
  await tx.execute(sql`create table ${table(collectionId)} (
    ${systemColumns},
    created_at timestamptz not null default clock_timestamp(),
    updated_at timestamptz not null default clock_timestamp(),
    file_ids uuid[] not null default '{}'::uuid[] constraint record_file_ids check (
      case
        when cardinality(file_ids) = 0 then true
        when cardinality(file_ids) <= ${sql.raw(String(maxRecordFiles))} and array_ndims(file_ids) = 1
          then array_lower(file_ids, 1) = 1 and array_position(file_ids, null) is null
        else false
      end
    )
  )`)
}

export async function addColumn(tx: Tx, field: Field) {
  const c = column(field.id)
  const type = fieldTypes[field.type].sqlType
  const ddl = sql`alter table ${table(field.collectionId)} add column ${c} ${type}`
  if (field.type === 'link') {
    ddl.append(sql` references ${table(field.targetCollectionId!)}(id)`)
  }
  if (field.type === 'choice') {
    ddl.append(sql` references app.options(id)`)
  }
  if (field.type === 'money') {
    const currency = currencyColumn(field.id)
    ddl.append(sql`, add column ${currency} text check (${currency} ~ '^[A-Z]{3}$'),
      add check ((${c} is null) = (${currency} is null))`)
  }
  await tx.execute(ddl)
  if (field.type === 'link') {
    await tx.execute(sql`create index on ${table(field.collectionId)} (${c}) where not deleted`)
  }
}

export async function createRelationTable(tx: Tx, relation: Relation) {
  const target = relationTable(relation.id)
  await tx.execute(sql`create table ${target} (
    ${systemColumns},
    source_id uuid not null references ${table(relation.sourceCollectionId)}(id),
    target_id uuid not null references ${table(relation.targetCollectionId)}(id)
  )`)
  await tx.execute(sql`create unique index on ${target} (source_id, target_id) where not deleted`)
  await tx.execute(sql`create index on ${target} (target_id) where not deleted`)
}
