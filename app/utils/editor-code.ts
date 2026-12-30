import { syntaxTree } from '@codemirror/language'
import { StateEffect, StateField, type EditorState, type Extension, type Range } from '@codemirror/state'
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from '@codemirror/view'
import type { SyntaxNode } from '@lezer/common'
import { codeLanguage, codeParser } from './editor-code-languages'
import { codeContents, codeSyntax, highlightCode, isCodeBlock } from './editor-code-source'
import { searchOverlaps, searchState } from './editor-find'

function blockAt(view: EditorView, rowStart: number) {
  const { state } = view
  const row = state.doc.lineAt(rowStart)
  let node: SyntaxNode | null = syntaxTree(state).resolve(row.to, -1)
  while (node && !isCodeBlock(node.name)) node = node.parent
  return node && node.from >= row.from ? node : null
}

class CodeControls extends WidgetType {
  override get estimatedHeight() { return 8 }

  toDOM(view: EditorView) {
    const doc = view.dom.ownerDocument
    const toolbar = doc.createElement('div')
    toolbar.className = 'md-code-controls'
    const button = toolbar.appendChild(doc.createElement('button'))
    button.className = 'md-code-copy'
    button.type = 'button'
    button.textContent = 'Скопировать'
    const status = toolbar.appendChild(doc.createElement('span'))
    status.className = 'sr-only'
    status.setAttribute('role', 'status')
    // Указатель не переносит фокус из текста и не меняет позицию курсора.
    button.addEventListener('mousedown', event => event.preventDefault())

    let copying = false
    let reset: ReturnType<typeof setTimeout> | undefined
    button.addEventListener('click', async () => {
      if (copying) return
      const block = blockAt(view, view.posAtDOM(toolbar))
      if (!block) return
      clearTimeout(reset)
      status.textContent = ''
      copying = true
      let result: string
      try {
        await doc.defaultView!.navigator.clipboard.writeText(codeContents(view.state.doc, block))
        result = 'Скопировано'
      }
      catch {
        result = 'Не удалось скопировать'
      }
      finally {
        copying = false
      }
      if (!toolbar.isConnected) return
      button.textContent = status.textContent = result
      reset = setTimeout(() => {
        button.textContent = 'Скопировать'
        status.textContent = ''
      }, 2500)
    })
    return toolbar
  }
}

const controls = Decoration.widget({ widget: new CodeControls(), block: true, side: -1 })
const collapsedMarker = Decoration.replace({})
const fenceSpace = Decoration.line({ class: 'md-code-fence-space' })
const blockEnd = Decoration.line({ class: 'md-code-end' })
const focusChange = StateEffect.define<boolean>()

function layout(state: EditorState, focused: boolean) {
  const { doc, selection } = state
  const ranges: Range<Decoration>[] = []
  syntaxTree(state).iterate({
    enter({ name, from, to, node }) {
      if (!isCodeBlock(name)) return
      const first = doc.lineAt(from)
      ranges.push(controls.range(first.from), blockEnd.range(doc.lineAt(to).from))
      if (name === 'FencedCode') {
        for (const fence of node.getChildren('CodeMark')) {
          const row = doc.lineAt(fence.from)
          if (focused && selection.ranges.some(range => range.from <= row.to && range.to >= row.from)) continue
          if (searchOverlaps(state, fence.from, row.to)) continue
          ranges.push(collapsedMarker.range(fence.from, row.to))
          if (!doc.sliceString(row.from, fence.from).trim()) ranges.push(fenceSpace.range(row.from))
        }
      }
      return false
    },
  })
  return Decoration.set(ranges, true)
}

const codeLayout = StateField.define<{ focused: boolean, decorations: DecorationSet }>({
  create: state => ({ focused: false, decorations: layout(state, false) }),
  update(value, tr) {
    const focused = tr.effects.find(effect => effect.is(focusChange))?.value ?? value.focused
    const { state, startState } = tr
    const query = state.field(searchState, false)?.query
    if (!tr.docChanged && !tr.selection && focused === value.focused && state.readOnly === startState.readOnly
      && syntaxTree(state) === syntaxTree(startState)
      && query === startState.field(searchState, false)?.query) return value
    return { focused, decorations: layout(state, focused && !state.readOnly) }
  },
  provide: field => EditorView.decorations.from(field, value => value.decorations),
})

const languageReady = StateEffect.define<null>()

const codeColors = ViewPlugin.fromClass(class {
  decorations = Decoration.none
  private readonly parsed = new Map<number, ReturnType<typeof codeSyntax>>()
  private readonly waiting = new Set<string>()
  private destroyed = false

  constructor(private readonly view: EditorView) {
    this.paint()
  }

  update(update: ViewUpdate) {
    const treeChanged = syntaxTree(update.state) !== syntaxTree(update.startState)
    if (update.docChanged || treeChanged) this.parsed.clear()
    if (update.docChanged || treeChanged || update.viewportChanged
      || update.transactions.some(tr => tr.effects.some(effect => effect.is(languageReady)))) this.paint()
  }

  private paint() {
    const { state, viewport } = this.view
    const ranges: Range<Decoration>[] = []
    syntaxTree(state).iterate({
      from: viewport.from,
      to: viewport.to,
      enter: ({ name, node, from }) => {
        if (name !== 'FencedCode') return
        let syntax = this.parsed.get(from)
        if (!this.parsed.has(from)) {
          const info = node.getChild('CodeInfo')
          const language = info && codeLanguage(state.doc.sliceString(info.from, info.to))
          if (!language) return false
          const load = codeParser(language)
          if (!load.parser) {
            if (!this.waiting.has(language)) {
              this.waiting.add(language)
              void load.ready.then(parser => {
                if (parser && !this.destroyed) this.view.dispatch({ effects: languageReady.of(null) })
              })
            }
            return false
          }
          // При отказе грамматики исходный текст остаётся доступен для правки.
          try { syntax = codeSyntax(state.doc, node, load.parser) }
          catch { syntax = undefined }
          this.parsed.set(from, syntax)
        }
        if (syntax) highlightCode(syntax, viewport.from, viewport.to, (start, end, css) => {
          ranges.push(Decoration.mark({ class: css }).range(start, end))
        })
        return false
      },
    })
    this.decorations = Decoration.set(ranges, true)
  }

  destroy() { this.destroyed = true }
}, { decorations: value => value.decorations })

export const editorCode: Extension = [
  codeLayout, codeColors,
  EditorView.focusChangeEffect.of((_, focused) => focusChange.of(focused)),
  EditorView.editorAttributes.compute(['selection'], state => ({
    class: state.selection.ranges.some(range => !range.empty) ? 'md-code-selecting' : '',
  })),
]
