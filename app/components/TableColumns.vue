<script setup lang="ts">
import type { useTableColumns } from '~/composables/useTableColumns'
import { useArrangeGesture } from '~/composables/useArrangeGesture'
import { workspaceViewport } from '~/composables/useWorkspaceViewport'
import TableColumnEditor from './TableColumnEditor.vue'

const props = defineProps<{ columns: ReturnType<typeof useTableColumns>, desktop: boolean }>()
const { page, list, titleId, busy, error, settings } = props.columns
const { wide, size } = inject(workspaceViewport)!
const body = useTemplateRef<HTMLElement>('body')
const heading = useTemplateRef<HTMLElement>('heading')
const editor = useTemplateRef<InstanceType<typeof TableColumnEditor>>('editor')
const rows = useTemplateRef<HTMLElement>('rows')
const actionField = ref<string>()
let lastFieldId: string | undefined
const headingText = computed(() => page.value === 'new' ? 'Новый столбец' : page.value === 'list' ? 'Столбцы' : 'Столбец')
const modalContent = computed(() => ({
  onOpenAutoFocus: openModal,
  onCloseAutoFocus: props.columns.restoreFocus,
  style: wide.value ? undefined : size.value ?? { top: '0px', height: '100dvh' },
}))

function focusPage() {
  if (editor.value) {
    if (body.value) body.value.scrollTop = 0
    editor.value.focus()
  }
  else {
    const last = lastFieldId && rows.value?.querySelector<HTMLButtonElement>(`[data-column-row="${CSS.escape(lastFieldId)}"] [data-column-settings]`)
    if (last) last.focus()
    else {
      if (body.value) body.value.scrollTop = 0
      heading.value?.focus({ preventScroll: true })
    }
  }
}

function openModal(event: Event) {
  event.preventDefault()
  void nextTick(focusPage)
}

watch(page, (next, previous) => {
  if (next && previous) focusPage()
  if (!next) {
    lastFieldId = undefined
    actionField.value = undefined
  }
}, { flush: 'post' })

watch(size, (viewport) => {
  const field = document.activeElement
  if (viewport && field && body.value?.contains(field)) field.scrollIntoView({ block: 'nearest' })
}, { flush: 'post' })

function showList(fieldId?: string) {
  lastFieldId = fieldId
  settings('list')
}

function back() {
  const field = page.value
  showList(typeof field === 'object' ? field.id : undefined)
}

function toggleActions(fieldId: string) {
  actionField.value = actionField.value === fieldId ? undefined : fieldId
}

async function shift(index: number, offset: -1 | 1, event: Event) {
  const source = list.value[index]
  const target = list.value[index + offset]
  if (!source || !target) return
  const control = event.currentTarget
  if (!await props.columns.move(source.fieldId, target.fieldId, offset > 0)) {
    await nextTick()
    if (control instanceof HTMLElement) control.focus({ preventScroll: true })
    return
  }
  actionField.value = undefined
  await nextTick()
  rows.value?.querySelector<HTMLButtonElement>(`[data-column-grip="${CSS.escape(source.fieldId)}"]`)?.focus()
}

async function toggleHidden(fieldId: string, hidden: boolean, event: Event) {
  const control = event.currentTarget
  await props.columns.setHidden(fieldId, hidden)
  await nextTick()
  if (control instanceof HTMLElement) control.focus({ preventScroll: true })
}

const drop = shallowRef<{ id: string, after: boolean }>()
useArrangeGesture(rows, (target, input) => {
  const grip = target instanceof Element ? target.closest<HTMLElement>('[data-column-grip]') : undefined
  const fieldId = grip?.dataset.columnGrip
  if (!grip || !fieldId || input === 'touch' || busy.value) return
  const initial = props.columns.snapshot()
  const scroller = rows.value?.closest<HTMLElement>('[data-slot=body]')
  return {
    activation: 'move',
    source: grip,
    lift: () => { actionField.value = undefined },
    move: ({ x, y }) => {
      const row = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-column-row]')
      const id = row?.dataset.columnRow
      drop.value = undefined
      if (!id || id === fieldId || !row || !rows.value?.contains(row)) return
      const bounds = row.getBoundingClientRect()
      const after = y >= bounds.top + bounds.height / 2
      if (id !== initial.titleId || after) drop.value = { id, after }
    },
    scroll: scroller ? () => [{ element: scroller, axis: 'y', edge: 34, speed: 9 }] : undefined,
    finish: (commit) => {
      const end = drop.value
      drop.value = undefined
      if (commit && end) void props.columns.move(fieldId, end.id, end.after, initial)
    },
  }
})
</script>

<template>
  <UModal
    :open="!!page" :title="headingText" :dismissible="!busy" :fullscreen="!wide"
    :content="modalContent"
    :ui="{
      content: [
        'overflow-hidden shadow-none ring-0 divide-none',
        wide ? 'top-9 max-w-[470px] sm:max-h-[calc(100dvh-4.5rem)] translate-y-0 rounded-2xl' : 'rounded-none',
      ],
    }"
    @update:open="!$event && settings(undefined)"
  >
    <template #content>
      <header class="flex min-h-14 shrink-0 items-center gap-1 px-4 pt-1.5 sm:px-5">
        <UButton
          v-if="page !== 'list'" icon="i-lucide-arrow-left" aria-label="К столбцам" variant="ghost" color="neutral"
          class="-ms-2 size-11 justify-center" :disabled="busy" @click="back"
        />
        <p ref="heading" tabindex="-1" class="min-w-0 flex-1 text-lg font-semibold outline-none">{{ headingText }}</p>
        <UButton
          icon="i-lucide-x" aria-label="Закрыть" variant="ghost" color="neutral"
          class="-me-2 size-11 justify-center" :disabled="busy" @click="settings(undefined)"
        />
      </header>
      <div ref="body" data-slot="body" class="min-h-0 overflow-y-auto overscroll-contain px-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:px-5 sm:pb-5">
        <template v-if="page === 'list'">
          <div ref="rows">
            <div
              v-for="({ field, fieldId, hidden }, index) in list" :key="fieldId" :data-column-row="fieldId"
              :data-column-drop="drop?.id === fieldId ? drop.after ? 'after' : 'before' : undefined"
              class="column-row border-b border-default"
            >
              <div class="flex min-h-11 items-center gap-1">
                <button
                  v-if="fieldId !== titleId" type="button" :data-column-grip="fieldId"
                  :aria-label="`Переставить «${field.name}»`" :aria-expanded="actionField === fieldId" :disabled="busy"
                  class="grid size-11 shrink-0 touch-pan-y cursor-grab place-items-center rounded text-muted outline-primary hover:bg-elevated"
                  @click="toggleActions(fieldId)"
                >
                  <UIcon name="i-lucide-grip-vertical" class="size-4" />
                </button>
                <span v-else class="grid size-11 shrink-0 place-items-center text-muted" title="Закреплённый столбец">
                  <UIcon name="i-lucide-pin" class="size-3.5" />
                </span>
                <button
                  data-column-settings type="button" :disabled="busy || (!desktop && field.collectionId !== columns.collection.value.id)"
                  class="min-h-11 min-w-0 flex-1 rounded text-start wrap-anywhere outline-primary hover:text-primary"
                  :class="{ 'text-muted': hidden }" @click="settings(field)"
                >
                  <InlineText :text="field.name" />
                </button>
                <UButton
                  v-if="fieldId !== titleId" :icon="hidden ? 'i-lucide-eye-off' : 'i-lucide-eye'"
                  :aria-label="`${hidden ? 'Показать' : 'Скрыть'} «${field.name}»`"
                  variant="ghost" color="neutral" class="size-11 shrink-0 justify-center" :disabled="busy"
                  @click="toggleHidden(fieldId, !hidden, $event)"
                />
              </div>
              <div v-if="actionField === fieldId" class="flex flex-wrap gap-2 pb-1 ps-11">
                <UButton
                  label="Выше" icon="i-lucide-arrow-up" variant="ghost" color="neutral" class="min-h-11"
                  :disabled="busy || index < (titleId ? 2 : 1)" @click="shift(index, -1, $event)"
                />
                <UButton
                  label="Ниже" icon="i-lucide-arrow-down" variant="ghost" color="neutral" class="min-h-11"
                  :disabled="busy || index >= list.length - 1" @click="shift(index, 1, $event)"
                />
              </div>
            </div>
          </div>
          <UButton
            type="button" label="Столбец" icon="i-lucide-plus" variant="link" class="mt-1 min-h-11 px-0"
            :disabled="busy" @click="settings('new')"
          />
        </template>
        <TableColumnEditor
          v-else-if="page" :key="typeof page === 'object' ? page.id : 'new'" ref="editor"
          :field="typeof page === 'object' ? page : undefined" :columns="columns" :desktop="desktop" @done="showList"
        />
        <p v-if="error" role="alert" class="py-2 text-sm text-error wrap-anywhere">{{ error }}</p>
      </div>
    </template>
  </UModal>
</template>

<style scoped>
.column-row[data-column-drop='before'] {
  box-shadow: inset 0 2px var(--ui-primary);
}

.column-row[data-column-drop='after'] {
  box-shadow: inset 0 -2px var(--ui-primary);
}
</style>
