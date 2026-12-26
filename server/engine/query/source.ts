import { and, eq, inArray, isNotNull, isNull, sql, type SQL } from 'drizzle-orm'
import type { QueryField } from '../../../shared/query'
import type { EventTable } from '../obligation-query'
import type { Tx } from '../../db'
import { collections, fields, sections } from '../../db/schema'
import { getCollection, getField, getRelation, listFields } from '../catalog'
import { EngineError } from '../errors'
import { column, currencyColumn, relationTable, table } from '../names'

type Field = Awaited<ReturnType<typeof listFields>>[number]
type Collection = Awaited<ReturnType<typeof getCollection>>

export type SourceField = {
  metadata: Field
  value: SQL
  currency?: SQL
}

export const baseAlias = sql.identifier('base')

export type ComputedSources = Map<string, EventTable>

// Метаданные сразу для всех вычислений страницы, включая поля фильтров через via.
export async function loadComputedSources(tx: Tx, ids: Set<string>) {
  const sources: ComputedSources = new Map()
  const sourceIds = tx.select({ id: fields.collectionId }).from(fields).where(inArray(fields.id, [...ids]))
  const rows = await tx.select({ field: fields, collection: collections })
    .from(fields)
    .innerJoin(collections, eq(fields.collectionId, collections.id))
    .innerJoin(sections, eq(collections.sectionId, sections.id))
    .where(and(inArray(fields.collectionId, sourceIds), eq(fields.archived, false),
      eq(collections.archived, false), eq(sections.archived, false), isNull(sections.builtin)))
  for (const { field, collection } of rows) {
    const source = sources.get(collection.id) ?? { meta: collection, fields: new Map<string, Field>() }
    source.fields.set(field.id, field)
    sources.set(collection.id, source)
  }
  return sources
}

export class QuerySource {
  readonly joins: SQL[] = []
  private readonly collections = new Map<string, Collection>()
  private readonly fieldLists = new Map<string, Map<string, Field>>()
  private readonly forwardJoins = new Map<string, { collectionId: string, alias: typeof baseAlias }>()

  constructor(private readonly tx: Tx, private readonly base: Collection, private readonly computed?: ComputedSources,
    private readonly movements = false) {
    this.collections.set(base.id, base)
  }

  private value(fieldId: string) {
    if (this.movements) {
      if (fieldId === this.base.event?.transfer?.fromFieldId) return sql`sides.owner_id`
      if (fieldId === this.base.event?.valueFieldId) return sql`sides.amount`
    }
    return sql`${baseAlias}.${column(fieldId)}`
  }

  private async collection(collectionId: string) {
    let collection = this.collections.get(collectionId) ?? this.computed?.get(collectionId)?.meta
    if (!collection) {
      collection = await getCollection(this.tx, collectionId)
      this.collections.set(collectionId, collection)
    }
    return collection
  }

  private async field(collectionId: string, fieldId: string) {
    let fields = this.fieldLists.get(collectionId) ?? this.computed?.get(collectionId)?.fields
    if (!fields) {
      await this.collection(collectionId)
      fields = new Map((await listFields(this.tx, collectionId)).map((field) => [field.id, field]))
      this.fieldLists.set(collectionId, fields)
    }

    const field = fields.get(fieldId)
    if (!field) {
      throw new EngineError('NOT_FOUND', 'Поле недоступно в выбранной коллекции', { collectionId, fieldId })
    }
    return field
  }

  async resolve(reference: QueryField, purpose: 'select' | 'expression' = 'expression'): Promise<SourceField> {
    let collectionId = this.base.id
    let alias = baseAlias

    if (reference.via) {
      let joined = this.forwardJoins.get(reference.via)
      if (!joined) {
        const link = await this.field(collectionId, reference.via)
        if (link.type !== 'link' || !link.targetCollectionId) {
          throw new EngineError('VALIDATION', 'Переход возможен только по полю-ссылке', { fieldId: link.id })
        }

        joined = {
          collectionId: link.targetCollectionId,
          alias: sql.identifier(`${this.movements ? 'side' : 'linked'}_${this.joins.length}`),
        }
        this.joins.push(sql`
          LEFT JOIN ${table(joined.collectionId)} AS ${joined.alias}
            ON ${joined.alias}.id = ${this.value(link.id)}
            AND ${joined.alias}.deleted = FALSE
        `)
        this.forwardJoins.set(reference.via, joined)
      }

      collectionId = joined.collectionId
      alias = joined.alias
    }

    const metadata = await this.field(collectionId, reference.fieldId)
    if (metadata.computed) {
      if (purpose !== 'select') {
        throw new EngineError('VALIDATION', 'Вычисляемый столбец доступен только в select. Фильтры, группировка и агрегаты по нему не поддерживаются.', { fieldId: metadata.id })
      }
      // Пока страница не выбрана, проецируем только идентификатор владельца значения.
      return { metadata, value: sql`${alias}.id` }
    }
    const rawCurrency = sql`${alias}.${currencyColumn(metadata.id)}`
    const side = !reference.via && this.movements && metadata.id === this.base.event?.valueFieldId
    return {
      metadata,
      value: reference.via ? sql`${alias}.${column(metadata.id)}` : this.value(metadata.id),
      currency: metadata.type === 'money' ? (side ? sql`sides.unit` : rawCurrency) : undefined,
    }
  }

  async excludeMarked() {
    // Только справочники своего раздела. Внешняя ссылка не может влиять
    // на состав выборки через недоступный чату признак.
    const links = await this.tx.select({
      link: fields.id, target: collections.id, flag: collections.excludeFromTotalsFieldId,
    }).from(fields).innerJoin(collections, eq(collections.id, fields.targetCollectionId))
      .where(and(eq(fields.collectionId, this.base.id), eq(fields.archived, false),
        eq(collections.sectionId, this.base.sectionId), eq(collections.archived, false),
        isNotNull(collections.excludeFromTotalsFieldId)))
    const result = links.map(({ link, target, flag }) => sql`NOT EXISTS (
      SELECT 1 FROM ${table(target)} mark WHERE mark.id = ${baseAlias}.${column(link)}
        AND NOT mark.deleted AND mark.${column(flag!)} IS TRUE
    )`)
    if (this.base.excludeFromTotalsFieldId) {
      result.push(sql`${baseAlias}.${column(this.base.excludeFromTotalsFieldId)} IS NOT TRUE`)
    }
    if (this.base.event?.transfer) result.push(sql`${baseAlias}.${column(this.base.event.transfer.toFieldId)} IS NULL`)
    return result
  }

  async titleField(collectionId: string, labelOnly = false) {
    const { titleFieldId } = await this.collection(collectionId)
    if (!titleFieldId) return null
    if (!labelOnly || this.computed?.has(collectionId)) return this.field(collectionId, titleFieldId)
    const field = await getField(this.tx, titleFieldId)
    if (field.collectionId !== collectionId) {
      throw new EngineError('NOT_FOUND', 'Поле названия недоступно в выбранной коллекции.', { collectionId, fieldId: titleFieldId })
    }
    return field
  }

  async relatedCount(link: { linkFieldId: string } | { relationId: string }): Promise<SQL> {
    if ('linkFieldId' in link) {
      const field = await getField(this.tx, link.linkFieldId)
      if (field.type !== 'link' || field.targetCollectionId !== this.base.id) {
        throw new EngineError('VALIDATION', 'Поле должно ссылаться на коллекцию запроса', { fieldId: field.id })
      }
      return sql`(
        SELECT count(*)
        FROM ${table(field.collectionId)} AS related
        WHERE related.${column(field.id)} = ${baseAlias}.id AND related.deleted = FALSE
      )`
    }

    const relation = await getRelation(this.tx, link.relationId)
    const outgoing = relation.sourceCollectionId === this.base.id
    if (!outgoing && relation.targetCollectionId !== this.base.id) {
      throw new EngineError('VALIDATION', 'Связь должна включать коллекцию запроса', { relationId: relation.id })
    }
    const relatedId = outgoing ? relation.targetCollectionId : relation.sourceCollectionId
    const baseIdColumn = sql.identifier(outgoing ? 'source_id' : 'target_id')
    const relatedIdColumn = sql.identifier(outgoing ? 'target_id' : 'source_id')

    return sql`(
      SELECT count(*)
      FROM ${relationTable(relation.id)} AS edge
      JOIN ${table(relatedId)} AS related ON related.id = edge.${relatedIdColumn} AND related.deleted = FALSE
      WHERE edge.${baseIdColumn} = ${baseAlias}.id AND edge.deleted = FALSE
    )`
  }
}
