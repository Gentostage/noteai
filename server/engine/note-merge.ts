import { eq } from 'drizzle-orm'
import { maxCardTags } from '../../shared/boards'
import { entryTitleFrom, readEntryHeadings } from '../../shared/entry-headings'
import { entryFileTokens, entryMarkdown, entryTokens } from '../../shared/entry-links'
import { entrySourceSlice } from '../../shared/entry-source'
import type { NotebookCommand } from '../../shared/planner'
import type { Tx } from '../db'
import { entries, type Change, type PlannerEntry } from '../db/schema'
import { checkVersion } from './catalog'
import { syncEntryLinks } from './entry-links'
import { journalRow } from './entry-order'
import { EngineError } from './errors'
import { noteBindings, redirectBindings, redirectNoteSources } from './note-merge-sources'

type Selection = Extract<NotebookCommand, { op: 'extractNote' }>
type Merge = Extract<NotebookCommand, { op: 'mergeNotes' }>

function invalid(message: string, rule: string): never {
  throw new EngineError('VALIDATION', message, {}, `commands[], ${rule}`)
}

function checkBody(body: string) {
  if (body.length > 100_000 && Array.from(body).length > 100_000) {
    invalid('Текст заметки должен содержать не более 100 000 символов.', 'превышен предел текста')
  }
}

function splitsCharacter(text: string, at: number) {
  return /[\uD800-\uDBFF]/u.test(text[at - 1] ?? '') && /[\uDC00-\uDFFF]/u.test(text[at] ?? '')
}

function selectedText(body: string, { from, to }: Selection) {
  const text = body.replace(/\r\n?/gu, '\n')
  const selected = text.slice(from, to)
  if (to > text.length || to <= from || !selected.trim() || splitsCharacter(text, from) || splitsCharacter(text, to)) {
    invalid('Выберите непустой фрагмент на границах символов.', 'неверное выделение')
  }
  entryMarkdown.parse(text).iterate({
    from, to,
    enter(part) {
      if (part.name !== 'EntryLink' && part.name !== 'EntryFile') return
      if ((part.from < from && part.to > from) || (part.from < to && part.to > to)) {
        invalid('Включите ссылку или вложение в выделение целиком.', 'выделение разрывает ссылку или вложение')
      }
    },
  })
  return selected
}

function checkFiles(before: string[], after: string[]) {
  const names = (bodies: string[]) => bodies.flatMap(body => entryFileTokens(body).map(token => token.name)).sort()
  const previous = names(before)
  const next = names(after)
  if (previous.length !== next.length || previous.some((name, i) => name !== next[i])) {
    invalid('В этом фрагменте нельзя сохранить вложения. Проверьте границы разметки.', 'изменены вложения')
  }
}

function updateNote(tx: Tx, before: PlannerEntry, patch: Partial<PlannerEntry>, at: string) {
  return tx.update(entries).set({ ...patch, version: before.version + 1, updatedAt: at })
    .where(eq(entries.id, before.id)).returning().then(([after]) => after!)
}

async function extract(tx: Tx, section: string, before: PlannerEntry, cmd: Selection, at: string) {
  const selected = selectedText(before.body, cmd)
  const { title: fullTitle, heading } = entryTitleFrom(selected)
  if (heading && fullTitle.length > 300) {
    invalid('Сократите заголовок до 300 знаков или выделите текст под ним.', 'слишком длинный заголовок')
  }
  const title = fullTitle.slice(0, 300).replace(/[\uD800-\uDBFF]$/u, '').trimEnd()
  const skip = heading ? heading.to + Number(selected[heading.to] === '\n') : 0
  if (skip) {
    entryMarkdown.parse(selected.slice(0, skip)).iterate({
      enter({ name, node }) {
        if (name === 'EntryLink' || name === 'EntryFile' || name === 'Image'
          || (name === 'Link' && (node.getChild('URL') || node.getChild('LinkLabel')))) {
          invalid('Заголовок содержит ссылку или вложение. Выделите текст под заголовком.', 'ссылка в заголовке')
        }
      },
    })
  }
  const raw = entrySourceSlice(before.body)
  const body = raw(cmd.from + skip, cmd.to)
  // Подпись ссылки может быть упрощена: привязка всё равно хранит ID новой заметки.
  const linkName = title.replaceAll('[', '(').replaceAll(']', ')').replaceAll('|', '∣')
  const linkText = `[[${linkName}]]`
  const remainder = raw(0, cmd.from) + linkText + raw(cmd.to)
  if (!entryTokens(remainder).some(token => token.at === cmd.from && token.title === linkName)) {
    invalid('В выбранном месте не получится поставить ссылку. Выделите текст вне кода или разметки ссылки.', 'разметка не допускает ссылку')
  }
  checkBody(remainder)
  checkFiles([before.body], [body, remainder])

  const bindings = (await noteBindings(tx, [before.id])).get(before.id) ?? []
  const [created] = await tx.insert(entries).values({
    area: 'notes', parentId: before.parentId, labelSectionId: before.labelSectionId, title, body,
    createdAt: at, updatedAt: at, editedAt: at,
  }).returning()
  const current = created!
  const newBindings = bindings.filter(link => link.at >= cmd.from + skip && link.at < cmd.to)
    .map(link => ({ ...link, at: link.at - cmd.from - skip }))
  const remaining = bindings.filter(link => link.at < cmd.from || link.at >= cmd.to)
    .map(link => link.at < cmd.from ? link : { ...link, at: link.at + linkText.length + cmd.from - cmd.to })
  remaining.push({ at: cmd.from, targetId: current.id })
  await syncEntryLinks(tx, null, current, at, newBindings, undefined, true)
  const after = await updateNote(tx, before, { body: remainder }, at)
  await syncEntryLinks(tx, before, after, at, remaining, undefined, true)
  return { changes: [journalRow(section, null, current), journalRow(section, before, after)], refs: { extracted: current.id } }
}

async function merge(tx: Tx, section: string, before: PlannerEntry, cmd: Merge, at: string) {
  if (before.id === cmd.targetId) invalid('Выберите другую заметку для объединения.', 'та же заметка')
  const [target] = await tx.select().from(entries).where(eq(entries.id, cmd.targetId))
  if (!target || target.archived || target.area !== 'notes' || target.folder) {
    throw new EngineError('NOT_FOUND', 'Заметка для объединения не найдена или удалена.')
  }
  checkVersion(target, cmd.targetVersion)
  const tags = [...new Set([...target.tags, ...before.tags ?? []])]
  if (tags.length > maxCardTags) invalid(`У заметки может быть до ${maxCardTags} тегов, включая удалённые.`, 'превышен предел тегов')

  const eol = /\r\n?|\n/u.exec(target.body)?.[0] ?? '\n'
  const gap = eol + eol
  const heading = (before.title.trim() || 'Без названия').replace(/\r\n?|\n/gu, ' ').replace(/[!-/:-@[-`{-~]/gu, '\\$&')
  const leading = target.body ? target.body + gap : ''
  const joined = leading + '## ' + heading + gap
  const lengthLF = (text: string) => text.replace(/\r\n?/gu, '\n').length
  const body = joined + before.body
  checkBody(body)
  if (!readEntryHeadings(body).some(heading => heading.from === lengthLF(leading))) {
    invalid('Завершите разметку целевой заметки, чтобы добавить новый заголовок.', 'разметка поглощает заголовок')
  }
  checkFiles([target.body, before.body], [body])

  const bindings = await noteBindings(tx, [target.id, before.id])
  before.links = bindings.get(before.id) ?? []
  // На стыке одиночные CR и LF могут стать одним переводом строки.
  const offset = lengthLF(body) - lengthLF(before.body)
  const moved = before.links.map(link => ({ ...link, at: link.at + offset }))
  const nextLinks = redirectBindings([...(bindings.get(target.id) ?? []), ...moved], before.id, target.id)
  const after = await updateNote(tx, target, { body, tags }, at)
  await syncEntryLinks(tx, target, after, at, nextLinks, undefined, true)
  const archived = await updateNote(tx, before, { archived: true }, at)
  const external = await redirectNoteSources(tx, before.id, target.id, at)
  return {
    changes: [journalRow(section, before, { ...archived, links: before.links }), journalRow(section, target, after), ...external],
    refs: { merged: target.id },
  }
}

export function writeNoteSelection(tx: Tx, section: string, before: PlannerEntry, cmd: Selection | Merge, now: Date):
Promise<{ changes: Change[], refs: Record<string, string> }> {
  const at = now.toISOString()
  return cmd.op === 'extractNote' ? extract(tx, section, before, cmd, at) : merge(tx, section, before, cmd, at)
}
