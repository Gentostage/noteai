import { createReadStream } from 'node:fs'
import { stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { getTableColumns, sql, type SQL } from 'drizzle-orm'
import type { PgTable } from 'drizzle-orm/pg-core'
import type { Tx } from '../db'
import { ExportPaths } from './paths'
import type { ZipEntry } from './zip'

export class Staging {
  readonly paths = new ExportPaths()
  readonly parts: ZipEntry[] = []
  private number = 0

  constructor(private readonly root: string, readonly signal: AbortSignal) {}

  directory(path: string) {
    this.parts.push({ path: path + '/', size: 0 })
    return path
  }

  async write(path: string, contents: string | AsyncIterable<string>) {
    this.signal.throwIfAborted()
    // Временные файлы имеют только номера. Имена из базы остаются внутри ZIP.
    const name = join(this.root, String(++this.number))
    await writeFile(name, contents, { flag: 'wx', mode: 0o600, signal: this.signal })
    this.parts.push({ path, size: (await stat(name)).size, open: async () => createReadStream(name) })
  }
}

// Один курсор за раз, без растущего OFFSET и без загрузки всей таблицы в Node.
export async function* pages<T extends Record<string, unknown>>(
  tx: Tx, signal: AbortSignal, query: SQL, size = 128,
) {
  signal.throwIfAborted()
  await tx.execute(sql`declare export_batch no scroll cursor for ${query}`)
  for (;;) {
    signal.throwIfAborted()
    const { rows } = await tx.execute<T>(sql`fetch forward ${sql.raw(String(size))} from export_batch`)
    if (rows.length) yield rows
    if (rows.length < size) break
  }
  await tx.execute(sql`close export_batch`)
}

// Страницу с длинными текстами отдаём частями. Большая промежуточная
// строка и её копия в UTF-8 иначе удерживаются до полной сборки мусора.
export function* chunks<T>(batch: T[], format: (row: T) => string) {
  let text = ''
  for (const row of batch) {
    text += format(row)
    if (text.length >= 32 * 1024) {
      yield text
      text = ''
    }
  }
  if (text) yield text
}

export async function* array(name: string, batches: AsyncIterable<unknown[]>) {
  yield `,\n"${name}":[`
  let first = true
  for await (const batch of batches) {
    yield* chunks(batch, (value) => {
      const prefix = first ? '' : ',\n'
      first = false
      return prefix + JSON.stringify(value)
    })
  }
  yield ']'
}

// Имена свойств как в приложении. to_json сохраняет локальные даты без
// преобразования через Date и микросекунды отметок времени PostgreSQL.
export function selectColumns<T extends PgTable>(source: T, keys: (keyof T['$inferSelect'] & string)[]) {
  const columns = getTableColumns(source)
  return sql`select ${sql.join(keys.map(key =>
    sql`to_json(${columns[key]}) as ${sql.identifier(key)}`), sql`, `)} from ${source}`
}
