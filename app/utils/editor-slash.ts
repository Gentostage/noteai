import { closeCompletion, currentCompletions, pickedCompletion, startCompletion, type Completion, type CompletionContext, type CompletionResult } from '@codemirror/autocomplete'
import { isolateHistory } from '@codemirror/commands'
import { syntaxTree } from '@codemirror/language'
import { EditorState, Transaction, type Extension } from '@codemirror/state'
import { Decoration, EditorView } from '@codemirror/view'
import { applyInsert, type EditorInsert } from './editor-commands'

type Settings = {
  note: () => boolean
  hasTemplates?: () => boolean
  pickFiles?: () => void
  chooseTemplate?: (from: number, to: number) => void
}

const items: { kind: EditorInsert | 'file' | 'template', icon: string, label: string, detail?: string, keywords?: string }[] = [
  { kind: 'heading', icon: 'i-lucide-heading', label: 'Заголовок', detail: '##' },
  { kind: 'list', icon: 'i-lucide-list', label: 'Список', detail: '-', keywords: 'маркированный' },
  { kind: 'task', icon: 'i-lucide-square-check', label: 'Галочка', detail: '- [ ]', keywords: 'дело задача чек' },
  { kind: 'table', icon: 'i-lucide-table-2', label: 'Таблица' },
  { kind: 'file', icon: 'i-lucide-image', label: 'Картинка или файл', keywords: 'фото изображение вложение' },
  { kind: 'link', icon: 'i-lucide-link', label: 'Ссылка на запись', detail: '[[', keywords: 'заметка' },
  { kind: 'callout', icon: 'i-lucide-lightbulb', label: 'Выноска', keywords: 'совет внимание важно' },
  { kind: 'quote', icon: 'i-lucide-quote', label: 'Цитата', detail: '>' },
  { kind: 'code', icon: 'i-lucide-code', label: 'Код', detail: '```' },
  { kind: 'rule', icon: 'i-lucide-minus', label: 'Линия', detail: '---', keywords: 'разделитель' },
  { kind: 'template', icon: 'i-lucide-file-text', label: 'Шаблон' },
]

const protectedNodes = new Set([
  'InlineCode', 'FencedCode', 'CodeBlock', 'Link', 'Autolink', 'URL', 'Image', 'EntryLink', 'EntryFile', 'Escape', 'HTMLTag',
])
const trigger = /(?:^|[ \t])\/([\p{L}\p{N}-]*)$/u
const completionType = 'notebook-slash'

function protectedPosition(state: EditorState, from: number) {
  for (let node = syntaxTree(state).resolveInner(from, 1);; node = node.parent) {
    if (protectedNodes.has(node.name) && node.from <= from && from < node.to) return true
    if (!node.parent) break
  }
  // Пока разметка незакончена, Markdown ещё не создаёт для неё узел.
  const before = state.doc.sliceString(state.doc.lineAt(from).from, from)
  let backticks = 0
  let wiki = false
  let address = false
  for (const [part] of before.matchAll(/\\.|\x60+|\[\[|\]\]|\]\(|\)/g)) {
    if (part.startsWith('`')) {
      if (!backticks) backticks = part.length
      else if (backticks === part.length) backticks = 0
    }
    else if (!backticks) {
      if (part === '[[') wiki = true
      else if (part === ']]') wiki = false
      else if (part === '](') address = true
      else if (part === ')') address = false
    }
  }
  return backticks > 0 || wiki || address
}

const fold = (text: string) => text.toLowerCase().replaceAll('ё', 'е')

export function slashCompletion(settings: Settings) {
  const complete = ({ state, pos, explicit }: CompletionContext): CompletionResult | null => {
    if (state.readOnly || !state.selection.main.empty) return null
    const line = state.doc.lineAt(pos)
    const match = trigger.exec(state.doc.sliceString(line.from, pos))
    if (!match && !explicit) return null
    const query = fold(match?.[1] ?? '')
    const from = match ? pos - query.length - 1 : pos
    if (protectedPosition(state, from)) return null
    const options: Completion[] = []
    for (const item of items) {
      const { kind, label, detail, keywords } = item
      if (kind === 'file' && !settings.pickFiles) continue
      if (kind === 'template' && (!settings.note() || !settings.chooseTemplate || !settings.hasTemplates?.())) continue
      if (query && !fold(label + ' ' + (keywords ?? '')).split(/\s+/).some(word => word.startsWith(query))) continue
      options.push({
        label, detail, type: completionType,
        apply(view, completion, start, end) {
          if (view.state.readOnly) return
          if (kind === 'template') {
            closeCompletion(view)
            settings.chooseTemplate?.(start, end)
            return
          }
          if (kind !== 'file') {
            applyInsert(view, kind, start, end, completion)
            return
          }
          view.dispatch({
            changes: { from: start, to: end }, scrollIntoView: true,
            annotations: [pickedCompletion.of(completion), Transaction.userEvent.of('input.complete'), isolateHistory.of('full')],
          })
          settings.pickFiles?.()
        },
      })
    }
    if (!options.length) return null
    return {
      from, to: pos, options, filter: false,
      update: (_, __, ___, ctx) => complete(ctx),
    }
  }
  return complete
}

export function openSlashMenu(view: EditorView) {
  if (view.state.readOnly || protectedPosition(view.state, view.state.selection.main.head)) return
  view.focus()
  startCompletion(view)
}

export function slashIcon(completion: Completion) {
  return completion.type === completionType ? items.find(item => item.label === completion.label)?.icon : undefined
}

export function slashTooltipClass(state: EditorState) {
  return currentCompletions(state).some(option => option.type === completionType) ? 'notebook-slash-menu' : ''
}

export function slashPlaceholder(desktop: () => boolean): Extension {
  return EditorView.decorations.compute(['doc', 'selection', EditorState.readOnly], (state) => {
    if (state.readOnly || !state.selection.main.empty) return Decoration.none
    const line = state.doc.lineAt(state.selection.main.head)
    if (line.length || protectedPosition(state, line.from)) return Decoration.none
    return Decoration.set(Decoration.line({ class: 'notebook-slash-empty', attributes: {
      'data-slash-placeholder': desktop() ? 'Напишите или нажмите /' : 'Напишите или нажмите +',
    } }).range(line.from))
  })
}
