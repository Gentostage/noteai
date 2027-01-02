<script setup lang="ts">
import { acceptCompletion, closeCompletion, completionKeymap, completionStatus, currentCompletions, startCompletion } from '@codemirror/autocomplete'
import { defaultKeymap, history, historyKeymap, isolateHistory } from '@codemirror/commands'
import { Annotation, Compartment, EditorState, Prec, Transaction } from '@codemirror/state'
import { EditorView, keymap, placeholder, type ViewUpdate } from '@codemirror/view'
import type { FormulaDocument, FormulaHint, FormulaProblem, FormulaScope } from '#shared/formula-text/types'
import { editorChanges } from '~/utils/editor-changes'
import { editorFormula, formulaContentAttributes, formulaProblem, formulaScope, insertFormulaHint } from '~/utils/editor-formula'
import { formulaRefIndex, formulaRefs, readFormula, sameFormulaRefs } from '~/utils/editor-formula-refs'

const props = withDefaults(defineProps<{
  scope: FormulaScope, label?: string, problem?: FormulaProblem, result?: string, loading?: boolean, disabled?: boolean
}>(), { label: 'Формула', problem: undefined, result: undefined })
const doc = defineModel<FormulaDocument>({ required: true })
const emit = defineEmits<{ blur: [] }>()
const editor = useTemplateRef('editor')
const menu = useTemplateRef('menu')
const inputId = useId()
const statusId = `${inputId}-status`
const find = useFormulaChoices()
// Ответ просмотра создаёт новый объект даже при прежних источниках. Перезапуск
// подсказок в этот момент отключал Enter у уже видимого выбранного пункта.
const choices = computed<FormulaScope>((previous) => {
  const next = props.scope
  if (!previous || previous.catalog !== next.catalog || previous.sectionId !== next.sectionId
    || previous.collectionId !== next.collectionId || previous.fieldId !== next.fieldId
    || previous.currency !== next.currency || previous.originalColumn !== next.originalColumn
    || JSON.stringify(previous.records) !== JSON.stringify(next.records)
    || JSON.stringify(previous.original?.inputs) !== JSON.stringify(next.original?.inputs)) return next
  return previous
})
const external = Annotation.define<boolean>()
const mode = new Compartment()
const completionKeys = completionKeymap.map(binding => binding.key === 'Escape' ? { ...binding, stopPropagation: true } : binding)
const suggestions = ref(false)
const problem = computed(() => suggestions.value ? undefined : props.problem)
const menuHeight = ref<number>()
let instance: EditorView | undefined
let viewport: VisualViewport | null = null
let finishingComposition = false

function focus() { if (!props.disabled) instance?.focus() }
defineExpose({ focus })

function refreshChoices(view: EditorView) {
  queueMicrotask(() => {
    if (instance === view && view.hasFocus && !view.compositionStarted && !view.state.readOnly && view.state.selection.main.empty) {
      startCompletion(view)
    }
  })
}

function onUpdate(update: ViewUpdate) {
  const { view, state, startState } = update
  suggestions.value = view.hasFocus && currentCompletions(state).length > 0
  const fromOutside = update.transactions.some(tr => tr.annotation(external))
  if (!fromOutside && (update.docChanged || startState.field(formulaRefIndex) !== state.field(formulaRefIndex))) doc.value = readFormula(state)
  if (update.focusChanged && !view.hasFocus) emit('blur')
  else if (update.focusChanged || (!fromOutside && (update.selectionSet || update.docChanged) && !update.transactions.some(tr => tr.isUserEvent('input.type') || tr.isUserEvent('input.complete')))) {
    refreshChoices(view)
  }
}

function accessMode() {
  return [EditorState.readOnly.of(props.disabled), EditorView.editable.of(!props.disabled)]
}

function keepMenuVisible() {
  const view = instance
  if (!view?.hasFocus || !viewport || window.innerHeight - viewport.height < 100) {
    menuHeight.value = undefined
    return
  }
  const maxHeight = Math.max(50, Math.round(viewport.height * .4))
  if (menuHeight.value !== maxHeight) menuHeight.value = maxHeight
  if (!suggestions.value || !menu.value) return
  const rect = menu.value.getBoundingClientRect()
  const caret = view.coordsAtPos(view.state.selection.main.head)
  if (!caret) return
  let distance = Math.min(rect.top + Math.min(rect.height, maxHeight) - viewport.offsetTop - viewport.height + 8, caret.top - viewport.offsetTop - 8)
  // Достаточно места для списка и курсора внутри прокручиваемого окна.
  for (let parent = menu.value.parentElement; distance > 1 && parent; parent = parent.parentElement) {
    if (!/auto|scroll/.test(getComputedStyle(parent).overflowY)) continue
    const before = parent.scrollTop
    parent.scrollTop += distance
    distance -= parent.scrollTop - before
  }
}

function choose(hint: FormulaHint) {
  const view = instance
  if (!view || !problem.value) return
  insertFormulaHint(view, problem.value, hint)
  focus()
}

function syncDocument(incoming: FormulaDocument) {
  const view = instance
  if (!view || view.compositionStarted || finishingComposition) return false
  const current = readFormula(view.state)
  if (incoming.text === current.text && sameFormulaRefs(incoming.refs, current.refs)) return false
  const changes = editorChanges(view.state.doc, incoming.text, view.state.selection.main.head)
  view.dispatch({
    changes, effects: formulaRefs.of(incoming.refs), filter: false,
    annotations: [external.of(true), Transaction.addToHistory.of(false), isolateHistory.of('full')],
  })
  refreshChoices(view)
  return true
}

function finishComposition(view: EditorView) {
  finishingComposition = true
  // CodeMirror на Android дочитывает введённый текст в ближайшем кадре.
  queueMicrotask(() => requestAnimationFrame(() => {
    if (instance !== view) return
    finishingComposition = false
    if (!syncDocument(doc.value)) refreshChoices(view)
  }))
}

onMounted(() => {
  const view = new EditorView({
    parent: editor.value!,
    state: EditorState.create({
      doc: doc.value.text,
      extensions: [
        history(), editorFormula(doc.value, () => choices.value, find, menu.value!), mode.of(accessMode()),
        EditorView.contentAttributes.of(current => formulaContentAttributes(inputId, statusId, current.state)),
        placeholder(props.scope.collectionId ? 'Цена * Количество' : 'СУММ(Таблица.Столбец)'),
        Prec.highest(keymap.of([...completionKeys, { key: 'Tab', run: acceptCompletion }, { key: 'Enter', shift: () => true, run: () => true }])),
        keymap.of([...defaultKeymap, ...historyKeymap]),
        EditorView.domEventHandlers({ compositionend: (_event, current) => finishComposition(current) }),
        EditorView.updateListener.of(onUpdate),
      ],
    }),
  })
  instance = view
  view.dispatch({ effects: formulaProblem.of(problem.value) })
  viewport = window.visualViewport
  viewport?.addEventListener('resize', keepMenuVisible)
})

watch(doc, syncDocument)

watch(choices, (scope) => {
  if (!instance) return
  instance.dispatch({ effects: formulaScope.of(scope) })
  if (completionStatus(instance.state)) refreshChoices(instance)
})
watch(() => props.disabled, (disabled) => {
  if (!instance) return
  if (disabled) closeCompletion(instance)
  instance.dispatch({ effects: mode.reconfigure(accessMode()) })
})
watch(problem, (value) => instance?.dispatch({ effects: formulaProblem.of(value) }))
watch(suggestions, keepMenuVisible, { flush: 'post' })

onBeforeUnmount(() => {
  viewport?.removeEventListener('resize', keepMenuVisible)
  instance?.destroy()
  instance = undefined
})
</script>

<template>
  <div class="formula-field">
    <label :for="inputId" class="formula-label" @click="focus">{{ label }}</label>
    <div ref="editor" class="formula-editor" />
    <div v-show="suggestions" ref="menu" class="formula-menu" :style="{ '--formula-menu-height': menuHeight ? `${menuHeight}px` : undefined }" />
    <div :id="statusId" class="formula-status" role="status" :aria-busy="loading || undefined">
      <p v-if="problem" class="formula-error">{{ problem.message }}</p>
      <p v-else-if="loading">Считаем…</p>
      <p v-else-if="result !== undefined">= <strong>{{ result }}</strong></p>
    </div>
    <div v-if="problem?.choices?.length" class="formula-choices" role="group" aria-label="Варианты формулы">
      <button v-for="(hint, index) in problem.choices" :key="hint.ref?.id ?? index" type="button" :disabled="disabled" @mousedown.prevent @click="choose(hint)">
        <span>{{ hint.label }}</span><small v-if="hint.detail">{{ hint.detail }}</small>
      </button>
    </div>
  </div>
</template>

<style scoped>
.formula-field { min-width: 0; }
.formula-label { display: block; margin-bottom: .25rem; color: var(--ui-text-muted); font-size: .875rem; }
.formula-editor { min-width: 0; }
.formula-editor :deep(.cm-formula-currency) { color: var(--ui-text-muted); cursor: text; }
.formula-editor :deep(.cm-editor) {
  min-height: 48px; border: 1px solid var(--ui-border); border-radius: 10px;
  background: var(--ui-bg); color: var(--ui-text-highlighted);
}
.formula-editor :deep(.cm-editor.cm-focused) { border-color: var(--ui-primary); outline: 1px solid var(--ui-primary); }
.formula-editor :deep(.cm-scroller) { max-height: 11rem; overflow: auto; font: inherit; }
.formula-editor :deep(.cm-content) { padding: .75rem; line-height: 1.5; caret-color: var(--ui-text-highlighted); }
.formula-editor :deep(.cm-line) { padding: 0; }
.formula-editor :deep(.cm-placeholder) { color: var(--ui-text-muted); }
.formula-editor :deep(.cm-formula-block) {
  border-radius: .25rem; background: var(--ui-bg-elevated); color: var(--ui-text);
  box-decoration-break: clone;
}
.formula-editor :deep(.cm-formula-problem) { text-decoration: underline wavy var(--ui-error); text-underline-offset: .15em; }
.formula-editor :deep([aria-disabled=true]) { opacity: .6; }
.formula-menu :deep(.cm-tooltip.cm-tooltip-autocomplete), .formula-choices {
  margin-top: 4px; border: 1px solid var(--ui-border); border-radius: 10px; overflow: hidden;
  background: var(--ui-bg); color: var(--ui-text-highlighted);
}
/* Список занимает место под полем и прокручивается вместе с окном. */
.formula-menu :deep(.cm-tooltip.cm-tooltip-autocomplete) { position: static !important; height: auto !important; }
.formula-menu :deep(.cm-tooltip.cm-tooltip-autocomplete > ul) {
  position: static; min-width: 0; max-width: none; max-height: var(--formula-menu-height, min(14.25rem, 38dvh));
  font: inherit; white-space: normal; overscroll-behavior: contain;
}
.formula-menu :deep(.cm-tooltip.cm-tooltip-autocomplete > ul > li), .formula-choices button {
  display: flex; align-items: center; justify-content: space-between; gap: .625rem;
  min-height: 38px; padding: .375rem .75rem; font-size: .9375rem; text-align: start;
  overflow-wrap: anywhere;
}
.formula-choices button { width: 100%; }
.formula-menu :deep(.cm-tooltip.cm-tooltip-autocomplete > ul > li:is([aria-selected], :hover)), .formula-choices button:is(:hover, :focus-visible) {
  background: color-mix(in srgb, var(--ui-primary) 14%, var(--ui-bg)); color: var(--ui-text-highlighted);
}
.formula-menu :deep(.cm-completionDetail), .formula-choices small {
  margin: 0; color: var(--ui-text-muted); font: inherit; font-size: .8125rem;
  font-variant-numeric: tabular-nums; text-align: end;
}
.formula-status { color: var(--ui-text-muted); font-size: .875rem; }
.formula-status p { margin: .5rem .125rem 0; overflow-wrap: anywhere; }
.formula-status strong { color: var(--ui-text-highlighted); font-weight: 600; font-variant-numeric: tabular-nums; }
.formula-error { color: var(--ui-error); }
@media (pointer: coarse) {
  .formula-editor :deep(.cm-content) { font-size: 16px; }
  .formula-menu :deep(.cm-tooltip.cm-tooltip-autocomplete > ul > li), .formula-choices button { min-height: 44px; }
}
</style>
