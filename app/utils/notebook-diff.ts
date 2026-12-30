import { diffArrays, diffLines, diffWordsWithSpace, type Change } from 'diff'
import {
  lineEdgesDiff, previewNotebookDiff, textLines, wholeTextDiff,
  type NotebookDiff, type NotebookDiffInput, type NotebookDiffPart,
} from './notebook-diff-preview'
import { showNotebookHeadings } from './notebook-diff-headings'

// Ограничение записи рассчитано в кодовых точках, JavaScript хранит до двух единиц на точку.
const maxTextUnits = 200_000
const maxWordUnits = 2_000
const maxParts = 500

function diffPart(change: Change): NotebookDiffPart {
  return { kind: change.removed ? 'removed' : change.added ? 'added' : 'same', text: change.value }
}

function wordParts(before: string, after: string, timeout: number) {
  if (!before || !after || before.length + after.length > maxWordUnits || timeout <= 0) return
  const options = { timeout, maxEditLength: 64 }
  // diffWordsWithSpace разбивает кириллицу на буквы. Сохраняем слова и пробелы целиком.
  const tokens = (text: string) => text.match(/[\p{L}\p{M}\p{N}_]+|\r?\n|[^\S\r\n]+|./gsu) ?? []
  const changes = /[\u0080-\u{10ffff}]/u.test(before + after)
    ? diffArrays(tokens(before), tokens(after), options)?.map(change => ({ ...change, value: change.value.join('') }))
    : diffWordsWithSpace(before, after, options)
  // Общий перенос строки между двумя совершенно разными строками не даёт полезной детализации.
  if (changes?.some(change => !change.added && !change.removed && change.value.trim())) {
    return changes.map(diffPart)
  }
}

function refineLines(before: string, after: string, deadline: number) {
  const oldLines = textLines(before)
  const newLines = textLines(after)
  if (oldLines.length === newLines.length) {
    return oldLines.flatMap((line, index) => {
      const current = newLines[index]!
      return wordParts(line, current, deadline - performance.now()) ?? wholeTextDiff(line, current)
    })
  }
  // Уточняем одиночную правку рядом с добавленными или убранными строками.
  if (Math.min(oldLines.length, newLines.length) !== 1 || Math.max(oldLines.length, newLines.length) > 8) return
  const added = oldLines.length === 1
  const candidates = added ? newLines : oldLines
  let best: { score: number, index: number, parts: NotebookDiffPart[] } | undefined
  for (const [index, line] of candidates.entries()) {
    const parts = wordParts(added ? before : line, added ? line : after, deadline - performance.now())
    if (!parts) continue
    const shared = parts.reduce((length, part) => length + (part.kind === 'same' ? part.text.trim().length : 0), 0)
    const score = shared / Math.max(line.trim().length, (added ? before : after).trim().length)
    if (score >= 0.4 && (!best || score > best.score)) best = { score, index, parts }
  }
  if (!best) return
  const kind = added ? 'added' : 'removed'
  return [
    { kind, text: candidates.slice(0, best.index).join('') },
    ...best.parts,
    { kind, text: candidates.slice(best.index + 1).join('') },
  ].filter((part): part is NotebookDiffPart => !!part.text)
}

function lineParts(before: string, after: string) {
  if (before === after || !before || !after) return wholeTextDiff(before, after)
  const changes = diffLines(before, after, { timeout: 55, maxEditLength: 240 })
  if (!changes) return lineEdgesDiff(before, after)
  const output: NotebookDiffPart[] = []
  const wordDeadline = performance.now() + 40
  for (let index = 0; index < changes.length; index++) {
    const change = changes[index]!
    const next = changes[index + 1]
    if (change.removed && next?.added && performance.now() < wordDeadline) {
      const refined = refineLines(change.value, next.value, wordDeadline)
      output.push(...(refined ?? [diffPart(change), diffPart(next)]))
      index++
    }
    else output.push(diffPart(change))
    if (output.length > maxParts) return changes.map(diffPart)
  }
  return output
}

export function diffNotebook(input: NotebookDiffInput): NotebookDiff {
  const { title, body, previous } = input
  if (Math.max(body.length, previous?.body.length ?? 0) > maxTextUnits) {
    return previewNotebookDiff(input)
  }
  return {
    title: !previous || title === previous.title
      ? wholeTextDiff(title, title)
      : wordParts(previous.title, title, 12) ?? wholeTextDiff(previous.title, title),
    body: showNotebookHeadings(body, previous?.body, lineParts(previous?.body ?? body, body)),
  }
}
