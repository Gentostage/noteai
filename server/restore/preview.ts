import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { link, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { Pool } from 'pg'
import type { RestorePreview } from '../../shared/restore'
import { EngineError } from '../engine/errors'
import { queryCalendar } from '../engine/query/filters'
import { filesDirectory, localFiles } from '../files/storage'
import { header, invalid, latestFormatVersion, rows, type Attachment, type Kind } from './format'
import { readManifest } from './manifest'
import { unpackArchive } from './zip'

const oldOptional = new Set(['computed', 'reminders', 'messageFiles', 'photoPlans'])
const missing = 'В архиве отсутствуют вложения. Сделайте полную выгрузку и попробуйте ещё раз.'

async function inspectFile(file: Attachment, source: string, store: ReturnType<typeof localFiles>, signal: AbortSignal) {
  const hash = createHash('sha256')
  async function* input() {
    for await (const chunk of createReadStream(source, { signal })) {
      hash.update(chunk)
      yield chunk as Buffer
    }
  }
  // Тип, размеры и отсутствие геоданных проверяем тем же кодом, что при загрузке.
  // Хеш исходных байтов нужен ещё и до очистки изображения.
  const actual = await store.write(file.id, input(), signal)
  if (hash.digest('hex') !== file.sha256 || actual.sha256 !== file.sha256 || actual.size !== file.size) {
    invalid('Не совпадает размер или SHA-256 вложения. Архив повреждён.')
  }
  if (actual.type !== file.type || actual.width !== file.width || actual.height !== file.height) {
    invalid('Тип или размеры вложения не совпадают с описанием.')
  }
  await rm(source)
}

export async function inspectArchive(source: AsyncIterable<Uint8Array>, signal: AbortSignal, pool?: Pool) {
  const root = filesDirectory(pool)
  await mkdir(root, { recursive: true, mode: 0o700 })
  const directory = await mkdtemp(join(root, '.incoming-'))
  const dispose = () => rm(directory, { recursive: true, force: true })
  try {
    const { manifest, files } = await unpackArchive(source, directory, signal)
    const store = localFiles(join(directory, 'files'))
    const attachments = new Map<string, string>()
    const props: Record<string, unknown> = Object.create(null)
    const found = new Set<string>()
    const counts = { tables: 0, records: 0, links: 0, notes: 0, tasks: 0, files: 0, chats: 0 }
    let attachmentBytes = 0
    let oldFields = false
    let missingBoardFields = false
    let missingTableFields = false
    let hasRecordFiles = false
    let missingImportant = false
    let hasPlannerFlags = false
    let missingNoteFields = false
    let hasNoteFeatures = false
    for await (const part of readManifest(manifest, signal)) {
      const key = part.key
      if ('value' in part) {
        if (key === 'formatVersion' && typeof part.value === 'number' && part.value > latestFormatVersion) {
          invalid('Эта версия архива новее приложения. Обновите NoteAI.')
        }
        props[key] = part.value
        continue
      }
      if (!Object.hasOwn(rows, key)) invalid()
      found.add(key)
      const schema = rows[key as Kind]
      for (const row of part.rows) {
        if (!schema.safeParse(row).success) invalid(`Ошибка в noteai.json. Проверьте раздел «${key}».`)
        switch (key) {
          case 'missingFiles': return invalid(missing)
          case 'files': {
            const file = row as Attachment
            const path = file.path && files.get(file.path)
            if (!file.path || !path) invalid(missing)
            if (attachments.has(file.id)) invalid('Повторяется идентификатор вложения.')
            await inspectFile(file, path, store, signal)
            files.delete(file.path)
            attachments.set(file.id, file.sha256)
            attachmentBytes += file.size
            counts.files++
            break
          }
          case 'collections':
            counts.tables++
            missingTableFields ||= !('columns' in row)
            break
          case 'options': missingTableFields ||= !('color' in row); break
          case 'records':
            counts.records++
            hasRecordFiles ||= 'fileIds' in row
            break
          case 'chats': counts.chats++; break
          case 'relations': counts.links++; break
          case 'fields': if (row.type === 'link' || row.computed) counts.links++; break
          case 'entries':
            if (row.area === 'planner') counts.tasks++
            else if (row.area === 'notes' && !row.folder) counts.notes++
            oldFields ||= !('reminderVersion' in row && 'reminder' in row && 'reminderSetAt' in row)
            missingBoardFields ||= !('tags' in row && 'dueDate' in row && 'shelvedAt' in row && 'color' in row)
            missingImportant ||= !('important' in row)
            hasPlannerFlags ||= row.important === true || (row.area === 'planner' && Array.isArray(row.tags) && row.tags.length > 0)
            missingNoteFields ||= !('template' in row)
            hasNoteFeatures ||= row.template === true || (row.area === 'notes' && Array.isArray(row.tags) && row.tags.length > 0)
            break
          case 'entryLinks':
            missingNoteFields ||= !('headingAt' in row)
            hasNoteFeatures ||= typeof row.headingAt === 'number'
            break
          case 'messages': oldFields ||= !('needsNewChat' in row); break
          case 'photoPlans':
            oldFields ||= !row.id || !('pending' in row)
            if ('pending' in row && !!row.pending !== (row.status === 'pending')) invalid()
            break
          case 'forwardedMessages': oldFields ||= !('error' in row); break
        }
      }
    }

    const parsed = header.safeParse(props)
    if (!parsed.success) invalid()
    const info = parsed.data
    if (files.size) invalid('В архиве есть вложения без описания в noteai.json.')
    for (const name of Object.keys(rows)) {
      if (found.has(name) || name === 'sidebarGroups') continue
      if (info.formatVersion === 1 && oldOptional.has(name)) continue
      if (info.formatVersion < 3 && name === 'tags') continue
      if (info.formatVersion < 4 && name === 'tableFilters') continue
      invalid()
    }
    if (oldFields && info.formatVersion !== 1) invalid()
    if (missingBoardFields && info.formatVersion >= 3) invalid('Проверьте теги, сроки, архив и цвета записей в noteai.json.')
    if (missingTableFields && info.formatVersion >= 4) invalid('Проверьте настройки столбцов и цвета вариантов в noteai.json.')
    if (hasRecordFiles && info.formatVersion < 5) invalid('Вложения записей поддерживаются с версии 5 архива.')
    if (missingImportant && info.formatVersion >= 7) invalid('Проверьте признак важности записей в noteai.json.')
    if (hasPlannerFlags && info.formatVersion < 7) invalid('Важность и теги ежедневника поддерживаются с версии 7 архива.')
    if (missingNoteFields && info.formatVersion >= 8) invalid('Проверьте признаки шаблонов и позиции заголовков ссылок в noteai.json.')
    if (hasNoteFeatures && info.formatVersion < 8) invalid('Шаблоны, теги заметок и ссылки на заголовки поддерживаются с версии 8 архива.')
    queryCalendar(info.timeZone, new Date(info.exportedAt))
    signal.throwIfAborted()
    const preview: RestorePreview = { id: randomUUID(), exportedAt: info.exportedAt, counts }
    return { root, manifest, info, preview, hasSidebarGroups: found.has('sidebarGroups'), attachments, attachmentBytes, store, dispose }
  }
  catch (error) {
    await dispose()
    signal.throwIfAborted()
    if (error instanceof EngineError) throw error
    throw new EngineError('VALIDATION', 'Не удалось прочитать архив. Проверьте файл и свободное место на сервере.')
  }
}
export type Prepared = Awaited<ReturnType<typeof inspectArchive>>

// Обе папки на одном томе. Файлы неизменяемы: даже при совпадении UUID
// старый файл не перезаписываем. До COMMIT новые имена недоступны через API.
export async function publishFiles(archive: Prepared, added: string[]) {
  const current = localFiles(archive.root)
  for (const [id, sha] of archive.attachments) {
    try {
      await link(archive.store.path(id), current.path(id))
      added.push(id)
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      const hash = createHash('sha256')
      for await (const chunk of await current.read(id)) hash.update(chunk)
      if (hash.digest('hex') !== sha) invalid('Вложение с таким идентификатором имеет другое содержимое.')
    }
  }
}
