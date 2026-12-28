<script setup lang="ts">
import { entryDirty, entryValidation, type EntryDraft, type EntryFields } from '~/composables/useEntryDrafts'

const props = defineProps<{
  draft: EntryDraft
  online: boolean
  moving: boolean
  focusOnOpen: boolean
  conflictRemote: EntryDraft['conflict']
}>()
const emit = defineEmits<{
  edit: [patch: Partial<EntryFields>]
  retry: []
  resolve: [keepLocal: boolean]
  transfer: [target: 'planner' | 'notes' | 'archive']
}>()

const fields = useTemplateRef('fields')
const dirty = computed(() => entryDirty(props.draft))
const validation = computed(() => dirty.value ? entryValidation(props.draft.values) : '')
const bodyParts = computed(() => props.draft.values.body.split(/(\r\n?|\n)/))
const lines = computed(() => {
  let index = 0
  const checked = new Set(props.draft.values.checkedLines)
  return bodyParts.value.flatMap((text, part) => {
    if (part % 2) return []
    const point = text.trim() ? index++ : undefined
    return [{ part, text, point, checked: point !== undefined && checked.has(point) }]
  })
})

function focusLine(part: number, position?: number) {
  const field = fields.value?.querySelector<HTMLTextAreaElement>(`[data-line="${part}"]`)
  if (!field) return
  field.focus({ preventScroll: true })
  const caret = position ?? field.value.length
  field.setSelectionRange(caret, caret)
}

onMounted(() => {
  if (props.focusOnOpen && !props.draft.conflict) focusLine(0)
})

watch(bodyParts, async (parts) => {
  const field = document.activeElement
  if (!(field instanceof HTMLTextAreaElement) || !fields.value?.contains(field)) return
  const part = Number(field.dataset.line)
  if (parts[part] === field.value) return
  const { selectionStart, selectionEnd, selectionDirection } = field
  await nextTick()
  if (document.activeElement === field) field.setSelectionRange(selectionStart, selectionEnd, selectionDirection)
  else if (!field.isConnected && document.activeElement === document.body) focusLine(parts.length - 1, selectionStart)
})

function editLine(part: number, value: string, removeCount = 1) {
  const fragments = value.split(/(\r\n?|\n)/)
  const parts = [...bodyParts.value]
  parts.splice(part, removeCount, ...fragments)
  const checkedParts = new Set(lines.value.filter(line => line.checked).map(line => line.part))
  let point = 0
  const nextChecked = parts.flatMap((text, index) => {
    if (index % 2 || !text.trim()) return []
    const previousPart = index <= part ? index : index < part + fragments.length ? -1 : index - fragments.length + removeCount
    const checked = checkedParts.has(previousPart)
    const current = point++
    return checked ? [current] : []
  })
  emit('edit', {
    body: parts.join(''),
    checkedLines: point > 1 || props.draft.values.checkedLines ? nextChecked : null,
  })
}

function input(part: number, event: Event) {
  if ((event as InputEvent).isComposing) return
  const field = event.target as HTMLTextAreaElement
  const { value, selectionStart } = field
  if (value === bodyParts.value[part]) return
  const before = value.slice(0, selectionStart).split('\n')
  editLine(part, value)
  if (value.includes('\n')) {
    void nextTick(() => focusLine(part + (before.length - 1) * 2, before.at(-1)?.length))
  }
}

function addLine(part: number, event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229 || lines.value.length === 1) return
  event.preventDefault()
  const line = lines.value[part / 2]
  if (!line) return
  editLine(part, line.text + (bodyParts.value[1] ?? '\n'))
  void nextTick(() => focusLine(part + 2, 0))
}

function joinLine(part: number, event: KeyboardEvent) {
  const field = event.target as HTMLTextAreaElement
  if (!part || event.isComposing || event.keyCode === 229 || field.selectionStart || field.selectionEnd) return
  const previous = bodyParts.value[part - 2]
  if (previous === undefined) return
  event.preventDefault()
  editLine(part - 2, previous + field.value, 3)
  void nextTick(() => focusLine(part - 2, previous.length))
}

function mark(index: number | undefined, checked: boolean) {
  if (index === undefined) return
  const selected = new Set(props.draft.values.checkedLines)
  if (checked) selected.add(index)
  else selected.delete(index)
  emit('edit', { checkedLines: [...selected].sort((a, b) => a - b) })
}

function snapshot(value: { title: string, body: string, checkedLines: number[] | null }) {
  const marked = value.checkedLines?.length
  return { title: value.title, text: value.body, details: marked ? [`Отмечено пунктов ${marked}`] : [] }
}
</script>

<template>
  <DocumentConflict
    v-if="draft.conflict"
    :local="snapshot(draft.values)" :remote="conflictRemote?.remote ? snapshot(conflictRemote.remote) : null"
    :busy="draft.busy || moving" :error="draft.error || validation"
    deleted-message="Эта быстрая заметка больше недоступна. Черновик можно сохранить отдельно."
    @resolve="emit('resolve', $event)"
  />
  <template v-else>
    <div ref="fields">
      <UInput
        v-if="draft.base.title || draft.values.title" :model-value="draft.values.title" :readonly="moving"
        variant="none" aria-label="Заголовок" class="w-full"
        :ui="{ base: 'min-h-9 px-0 font-medium focus-visible:outline-2 focus-visible:outline-primary max-[820px]:text-base' }"
        @update:model-value="emit('edit', { title: String($event) })"
      />
      <div
        v-for="line in lines" :key="line.part"
        class="flex min-h-[34px] items-center gap-2.5 max-[820px]:min-h-11"
      >
        <TaskCheck
          v-if="lines.length > 1 && line.point !== undefined"
          class="quick-check -mx-3" :model-value="line.checked" :locked="moving"
          :aria-label="'Готово, ' + line.text" @update:model-value="mark(line.point, $event)"
        />
        <textarea
          :data-line="line.part" :value="line.text" :readonly="moving" rows="1"
          :aria-label="lines.length === 1 ? 'Текст заметки' : `Пункт ${line.part / 2 + 1}`"
          class="min-w-0 flex-1 resize-none rounded-sm py-1.5 outline-none [field-sizing:content] focus-visible:outline-2 focus-visible:outline-primary max-[820px]:text-base"
          :class="line.checked ? 'text-muted line-through' : 'text-highlighted'"
          @input="input(line.part, $event)" @compositionend="input(line.part, $event)"
          @keydown.enter="!moving && addLine(line.part, $event)" @keydown.backspace="!moving && joinLine(line.part, $event)"
        />
      </div>
    </div>
    <DocumentStatus
      v-if="dirty || draft.busy || draft.error"
      :draft="draft" :dirty="dirty" :validation="validation" :online="online" @retry="emit('retry')"
    />
    <div class="-mx-2 flex flex-wrap">
      <UButton type="button" variant="ghost" class="min-h-8 max-[820px]:min-h-11" :disabled="moving || draft.busy" @click="emit('transfer', 'planner')">
        В дела
      </UButton>
      <UButton type="button" variant="ghost" class="min-h-8 max-[820px]:min-h-11" :disabled="moving || draft.busy" @click="emit('transfer', 'notes')">
        В заметки
      </UButton>
      <UButton
        type="button" variant="ghost" color="neutral" class="ms-auto min-h-8 max-[820px]:min-h-11"
        :disabled="moving || draft.busy" @click="emit('transfer', 'archive')"
      >Убрать</UButton>
    </div>
  </template>
</template>

<style scoped>
@media (min-width: 821px) and (pointer: fine) {
  .quick-check :deep([data-slot="container"]),
  .quick-check :deep([data-slot="base"]) {
    height: 34px;
    min-height: 34px;
  }
}
</style>
