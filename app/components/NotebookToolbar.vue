<script setup lang="ts">
import type { EditorSelection } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import { applyInlineFormat, applyInsert, type EditorInsert, type InlineFormat } from '~/utils/editor-commands'
import { openSlashMenu } from '~/utils/editor-slash'
import '~/assets/css/editor-slash.css'

const props = defineProps<{
  view: EditorView, desktop: boolean, note: boolean, quick?: boolean, readOnly?: boolean, active: boolean
  selection: EditorSelection, extract?: (view: EditorView) => void
}>()
type Action = {
  label: string, icon?: string, symbol?: string, key?: string,
  run: (view: EditorView) => void,
}

function insert(kind: EditorInsert, label: string, icon: string, symbol?: string): Action {
  return { label, icon, symbol, run: view => applyInsert(view, kind) }
}
function format(kind: InlineFormat, label: string, icon: string, key?: string): Action {
  return { label, icon, key, run: view => { applyInlineFormat(view, kind) } }
}
const heading = insert('heading', 'Заголовок', 'i-lucide-heading', 'H')
const list = insert('list', 'Список', 'i-lucide-list', '•')
const task = insert('task', 'Дело', 'i-lucide-square-check', '☑')
const link = insert('link', 'Ссылка на запись', 'i-lucide-link', '[[ ]]')
const bold = format('bold', 'Жирный', 'i-lucide-bold', 'Control+B Meta+B')
const quickActions: Action[] = [
  link, task, list, heading, { ...bold, symbol: 'B' }, insert('quote', 'Цитата', 'i-lucide-quote', '❝'),
]
const insertActions: Action[] = [
  { label: 'Вставить', icon: 'i-lucide-plus', run: openSlashMenu },
  { ...heading, symbol: undefined }, { ...list, symbol: undefined }, { ...task, symbol: undefined },
  { ...link, symbol: undefined }, insert('table', 'Таблица', 'i-lucide-table-2'),
]
const selectionActions: Action[] = [
  bold,
  format('italic', 'Курсив', 'i-lucide-italic', 'Control+I Meta+I'),
  format('strike', 'Зачёркнутый', 'i-lucide-strikethrough'),
  format('highlight', 'Выделить цветом', 'i-lucide-highlighter'),
  format('inlineCode', 'Код', 'i-lucide-code'),
  insert('link', 'Ссылка', 'i-lucide-link'),
]

const selected = computed(() => !props.selection.main.empty)
const actions = computed(() => {
  if (props.quick) return quickActions
  if (!selected.value) return insertActions
  return props.note && props.extract ? [...selectionActions, {
    label: 'Вынести в новую заметку', icon: 'i-lucide-scissors', run: props.extract,
  }] : selectionActions
})
const visible = computed(() => props.active && !props.readOnly && (!props.desktop || (selected.value && !props.quick)))
const bar = useTemplateRef('bar')
const dialog = props.view.dom.closest<HTMLElement>('[role="dialog"]')
const position = shallowRef<{ left: string, top: string }>()

function place() {
  const { view } = props
  if (!visible.value || !props.desktop || !bar.value) return
  view.requestMeasure({
    key: bar.value,
    read: (editor) => {
      const { from, to } = editor.state.selection.main
      const start = editor.coordsAtPos(from, 1)
      const end = editor.coordsAtPos(to, -1) ?? start
      const element = bar.value
      if (!start || !end || !element) return
      const window = editor.dom.ownerDocument.defaultView!
      const bounds = dialog?.getBoundingClientRect()
      const viewport = bounds ?? editor.dom.closest('[data-entry-scroll]')?.getBoundingClientRect()
      const top = Math.max(0, viewport?.top ?? 0)
      const bottom = Math.min(window.innerHeight, viewport?.bottom ?? window.innerHeight)
      if (end.bottom < top || start.top > bottom) return
      const anchor = start.top < top ? end : start
      const { width, height } = element.getBoundingClientRect()
      const x = Math.max((bounds?.left ?? 0) + 8, Math.min(anchor.left, (bounds?.right ?? window.innerWidth) - width - 8))
      const y = anchor.top - height - 6 >= top ? anchor.top - height - 6 : Math.min(anchor.bottom + 6, bottom - height)
      return { left: x - (bounds?.left ?? 0) + 'px', top: y - (bounds?.top ?? 0) + 'px' }
    },
    write: value => { position.value = value },
  })
}

watch([() => props.selection, visible, () => props.desktop, bar], place, { flush: 'post' })
onMounted(() => {
  window.addEventListener('scroll', place, { capture: true, passive: true })
  window.addEventListener('resize', place)
  place()
})
onBeforeUnmount(() => {
  window.removeEventListener('scroll', place, true)
  window.removeEventListener('resize', place)
})
</script>

<template>
  <Teleport defer :to="desktop ? dialog ?? 'body' : '#entry-toolbar'">
    <div
      v-if="visible" ref="bar" role="toolbar" aria-label="Оформление" class="notebook-toolbar"
      :class="{ 'notebook-toolbar-floating': desktop, 'notebook-toolbar-dialog': desktop && dialog }" :style="desktop ? position : undefined"
      :data-positioned="!desktop || !!position"
    >
      <UButton
        v-for="item in actions" :key="item.label" type="button" variant="ghost" color="neutral"
        :aria-label="item.label" :title="item.label" :aria-keyshortcuts="item.key" :icon="item.symbol ? undefined : item.icon"
        :class="item.symbol === 'B' && 'font-bold'"
        @pointerdown.prevent @click="item.run(view)"
      >{{ item.symbol }}</UButton>
    </div>
  </Teleport>
</template>

<style scoped>
.notebook-toolbar {
  display: flex;
  justify-content: space-around;
  border-top: 1px solid var(--ui-border);
  background: var(--ui-bg);
}
.notebook-toolbar > button {
  width: 44px;
  height: 44px;
  padding: 0;
  justify-content: center;
  color: var(--ui-text-muted);
}
.notebook-toolbar > button:hover { color: var(--ui-text-highlighted); }
.notebook-toolbar-floating {
  position: fixed;
  z-index: 60;
  padding: 3px;
  border: 1px solid var(--ui-border-accented);
  border-radius: .65rem;
  box-shadow: var(--shadow-lg);
}
.notebook-toolbar-floating[data-positioned="false"] { visibility: hidden; }
.notebook-toolbar-dialog { position: absolute; }
.notebook-toolbar-floating > button { width: 34px; height: 34px; min-width: 34px; min-height: 34px; }
</style>
