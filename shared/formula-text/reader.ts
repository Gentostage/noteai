import { entityHint, fail, scanName, type Name } from './names'
import { normalizeName } from './syntax'
import type { FormulaCompletions, FormulaDocument, FormulaHint, FormulaRange, FormulaRef } from './types'

export class Completion extends Error {
  constructor(readonly result: FormulaCompletions) {
    super()
  }
}

export const tokenHint = (label: string, insert = label): FormulaHint => ({ label, insert })

export class FormulaReader {
  readonly text: string
  private at = 0
  private readonly used = new Set<FormulaRef>()

  constructor(readonly document: FormulaDocument, readonly cursor?: number) {
    this.text = cursor === undefined ? document.text : document.text.slice(0, cursor)
    if (cursor === undefined) {
      let end = 0
      for (const ref of document.refs.toSorted((a, b) => a.from - b.from)) {
        if (!Number.isInteger(ref.from) || !Number.isInteger(ref.to) || ref.from < end
          || ref.from >= ref.to || ref.to > document.text.length) {
          fail({ from: 0, to: document.text.length }, 'Позиции выбранных имён в формуле недействительны.')
        }
        end = ref.to
      }
    }
  }

  get position() {
    while (/\s/u.test(this.text[this.at] ?? '')) this.at++
    return this.at
  }

  get end() {
    return this.position === this.text.length
  }

  peek() {
    return this.text[this.position] ?? ''
  }

  match(pattern: RegExp) {
    const from = this.position
    const value = pattern.exec(this.text.slice(from))?.[0]
    if (!value) return
    this.at = from + value.length
    return { from, to: this.at, text: value }
  }

  accept(token: string) {
    const from = this.position
    if (!this.text.startsWith(token, from)) return false
    this.at = from + token.length
    return true
  }

  expect(token: string, message: string, items = [tokenHint(token)]) {
    if (this.accept(token)) return
    this.suggestTokens(items)
    fail(this.point(), message)
  }

  point(): FormulaRange {
    const from = this.position
    const width = (this.text.codePointAt(from) ?? 0) > 0xffff ? 2 : 1
    return { from, to: Math.min(this.text.length, from + width) }
  }

  name(delimiter?: RegExp) {
    return scanName(this.text, this.position, delimiter)
  }

  takeName(token: Name, message: string, allowEmpty = false) {
    if (!token.closed) fail(token, 'Закройте имя квадратной скобкой «]».')
    if (token.from === token.to || !allowEmpty && !token.text) fail(this.point(), message)
    this.at = token.to
    return token
  }

  ref(range: FormulaRange, kind: FormulaRef['kind']): FormulaRef | undefined {
    const ref = this.document.refs.find(item => item.from === range.from && item.to === range.to && item.kind === kind)
    if (ref) this.used.add(ref)
    return ref
  }

  finish() {
    if (!this.end) fail(this.point(), 'Здесь ожидался знак действия.')
    if (this.cursor !== undefined) return
    const unused = this.document.refs.find(ref => !this.used.has(ref))
    if (unused) fail(unused, 'Выбранный объект находится вне своего имени в формуле.')
  }

  suggestNames<T extends { id: string, name: string, detail?: string }>(
    token: Name, kind: Parameters<typeof entityHint>[0], entities: T[],
    { extra = [], search, delimiter }: { extra?: FormulaHint[], search?: string, delimiter?: RegExp } = {},
  ) {
    if (this.cursor === undefined || !this.atCursor(token.to) || this.ref(token, kind)) return
    const term = normalizeName(token.text)
    const exact = !token.quoted || token.closed
    const matches = entities.filter(entity => normalizeName(entity.name).includes(term))
    // У полностью набранного однозначного имени подсказка уже относится к следующему аргументу.
    if (exact && !search && matches.filter(entity => normalizeName(entity.name) === term).length === 1) return
    this.suggest(
      { from: token.from, to: scanName(this.document.text, token.from, delimiter).to },
      [...matches.map(entity => entityHint(kind, entity, entities)), ...extra.filter(item =>
        normalizeName(item.label).includes(term) || normalizeName(item.detail ?? '').startsWith(term),
      )],
      search ? { collectionId: search, term: token.text } : undefined,
    )
  }

  atCursor(to: number) {
    return this.cursor !== undefined && !this.text.slice(to).trim()
  }

  suggestTokens(items: FormulaHint[]) {
    if (this.cursor === undefined || !this.end) return
    const next = this.document.text.slice(this.cursor).trimStart()[0]
    this.suggest({ from: this.cursor, to: this.cursor }, items.filter(item => item.insert.trim() !== next))
  }

  suggest(range: FormulaRange, items: FormulaHint[], search?: FormulaCompletions['search']): never {
    throw new Completion({ from: range.from, to: range.to, items, ...(search && { search }) })
  }
}
