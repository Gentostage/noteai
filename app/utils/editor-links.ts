import { autocompletion, pickedCompletion, type Completion, type CompletionContext } from '@codemirror/autocomplete'
import { invertedEffects } from '@codemirror/commands'
import { syntaxTree } from '@codemirror/language'
import { Facet, MapMode, StateEffect, StateField, Transaction, type EditorState, type Text } from '@codemirror/state'
import { WidgetType, type EditorView } from '@codemirror/view'
import { entryToken, entryTokens, type EntryToken } from '#shared/entry-links'
import type { EntryBinding, EntryLink, EntrySuggestion, EntrySuggestions } from '#shared/planner'
import { editorChanges } from './editor-changes'

export type FollowLink = EntryToken & { targetId?: string | null, area?: EntryLink['area'] }
type Navigation = {
  open: (link: FollowLink) => void
  find: (query: string, signal: AbortSignal) => Promise<EntrySuggestions>
}

const navigation = Facet.define<Navigation, Navigation>({ combine: values => values[0]! })
export const refreshLinks = StateEffect.define<EntryLink[]>()
const selected = StateEffect.define<EntryLink>()
const rewind = StateEffect.define<{ before: Text, after: Text, restore: EntryLink[], remove: EntryLink[] }>()

function tokenTitle(doc: Text, at: number) {
  return /^\[\[([^[\]|\n]+)(?:\||\]\])/.exec(doc.sliceString(at, at + 305))?.[1]?.trim()
}

export const linkIndex = StateField.define<ReadonlyMap<number, EntryLink>>({
  create: () => new Map(),
  update(prev, tr) {
    const incoming = tr.effects.find(e => e.is(refreshLinks))
    if (incoming) return new Map(incoming.value.map(link => [link.at, link]))
    const past = tr.effects.filter(e => e.is(rewind))
    const choice = tr.effects.find(e => e.is(selected))?.value
    if (!choice && !past.length && (!tr.docChanged || !prev.size)) return prev
    const next = new Map<number, EntryLink>()
    for (const [pos, link] of prev) {
      const at = tr.changes.mapPos(pos, 1, MapMode.TrackAfter)
      const title = tokenTitle(tr.startState.doc, pos)
      if (at !== null && title && title === tokenTitle(tr.newDoc, at)) next.set(at, { ...link, at })
    }
    if (past.length) {
      const text = tr.newDoc.toString()
      for (const { value: { before, after, restore, remove } } of past) {
        if (remove.length) {
          const changes = editorChanges(after, text, remove[0]!.at)
          for (const link of remove) {
            const at = changes.mapPos(link.at, 1, MapMode.TrackAfter)
            if (at !== null && next.get(at)?.targetId === link.targetId
              && tokenTitle(after, link.at) === tokenTitle(tr.newDoc, at)) next.delete(at)
          }
        }
        if (restore.length) {
          const changes = editorChanges(before, text, restore[0]!.at)
          for (const link of restore) {
            const at = changes.mapPos(link.at, 1, MapMode.TrackAfter)
            if (at !== null && !next.get(at)?.targetId && tokenTitle(before, link.at) === tokenTitle(tr.newDoc, at)) {
              next.set(at, { ...link, at })
            }
          }
        }
      }
    }
    if (choice) next.set(choice.at, choice)
    return next
  },
})

// Undo и Redo возвращают только изменённые привязки. Позиции вычисляем
// по итоговому тексту, в котором уже есть правки с другого устройства.
const linkHistory = invertedEffects.of((tr) => {
  if (!tr.docChanged && !tr.effects.some(e => e.is(selected) || e.is(rewind))) return []
  const { doc: before } = tr.startState
  const after = tr.newDoc
  const prev = tr.startState.field(linkIndex)
  const next = tr.state.field(linkIndex)
  if (prev === next) return []
  const restore: EntryLink[] = []
  const remove: EntryLink[] = []
  for (const link of prev.values()) {
    const at = tr.changes.mapPos(link.at, 1, MapMode.TrackAfter)
    if (link.targetId && (at === null || next.get(at)?.targetId !== link.targetId)) restore.push(link)
  }
  const inverse = tr.changes.invertedDesc
  for (const link of next.values()) {
    const at = inverse.mapPos(link.at, 1, MapMode.TrackAfter)
    const title = tokenTitle(after, link.at)
    if (link.targetId && at !== null && title && title === tokenTitle(before, at) && prev.get(at)?.targetId !== link.targetId) {
      remove.push(link)
    }
  }
  return restore.length || remove.length ? [rewind.of({ before, after, restore, remove })] : []
})

export function bindingsIn(state: EditorState) {
  const links: EntryBinding[] = []
  for (const { at, targetId } of state.field(linkIndex).values()) {
    if (targetId) links.push({ at, targetId })
  }
  if (!links.length) return links
  const active = new Set(entryTokens(state.doc.toString()).map(token => token.at))
  return links.filter(link => active.has(link.at)).sort((a, b) => a.at - b.at)
}

class InlineLink extends WidgetType {
  constructor(readonly token: EntryToken, readonly link?: EntryLink) { super() }
  override eq(other: InlineLink) {
    return this.token.at === other.token.at && this.token.title === other.token.title
      && this.token.alias === other.token.alias && this.link?.title === other.link?.title
      && this.link?.targetId === other.link?.targetId && this.link?.area === other.link?.area
  }
  toDOM(view: EditorView) {
    const item = document.createElement('button')
    item.type = 'button'
    item.setAttribute('role', 'link')
    item.textContent = this.token.alias || this.link?.title || this.token.title
    item.className = this.link?.area ? 'md-link' : 'md-link md-missing'
    item.title = this.link?.title || this.token.title
    item.addEventListener('click', () => view.state.facet(navigation).open({
      ...this.token, targetId: this.link?.targetId, area: this.link?.area,
    }))
    return item
  }
}

export function linkAt(state: EditorState, from: number, to: number) {
  return new InlineLink(entryToken(state.doc.sliceString(from, to), from), state.field(linkIndex).get(from))
}

function option(title: string, item?: EntrySuggestion): Completion {
  return {
    label: item ? title : `Создать «${title}»`,
    detail: item && [item.area === 'notes' ? 'Заметки' : 'Ежедневник', ...item.path].join(' / '),
    apply(view, completion, from, to) {
      if (view.state.readOnly) return
      const at = from - 2
      const end = view.state.doc.sliceString(to, to + 2) === ']]' ? to + 2 : to
      const insert = title + ']]'
      view.dispatch({
        changes: { from, to: end, insert },
        effects: item ? selected.of({ at, area: item.area, title, targetId: item.id }) : [],
        selection: { anchor: from + insert.length }, scrollIntoView: true,
        annotations: [pickedCompletion.of(completion), Transaction.userEvent.of('input.complete')],
      })
      if (!item) view.state.facet(navigation).open({ at, title })
    },
  }
}

async function completeLink(ctx: CompletionContext) {
  if (ctx.state.readOnly) return null
  const found = ctx.matchBefore(/\[\[[^[\]\n|]*/)
  if (!found || found.text.length > 302 || (found.from && ctx.state.doc.sliceString(found.from - 1, found.from) === '!')) return null
  const { state } = ctx
  for (let node = syntaxTree(state).resolveInner(found.from, 1);; node = node.parent) {
    if (['Escape', 'InlineCode', 'FencedCode', 'CodeBlock', 'Image'].includes(node.name)) return null
    if (!node.parent) break
  }
  const query = found.text.slice(2).trim()
  const controller = new AbortController()
  ctx.addEventListener('abort', () => controller.abort(), { onDocChange: true })
  try {
    const { items } = await state.facet(navigation).find(query, controller.signal)
    const options = items.filter(item => !/[\n\r[\]|]/.test(item.title)).map(item => option(item.title, item))
    if (query && !items.some(item => item.title.toLowerCase() === query.toLowerCase())) options.push(option(query))
    return { from: found.from + 2, options, filter: false }
  }
  catch { return null }
}

export function editorLinks(options: Navigation, links: EntryLink[]) {
  return [
    navigation.of(options), linkIndex.init(() => new Map(links.map(item => [item.at, item]))), linkHistory,
    autocompletion({ override: [completeLink], icons: false, activateOnTypingDelay: 100, maxRenderedOptions: 21 }),
  ]
}
