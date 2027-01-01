<script setup lang="ts">
import type { Catalog } from '#shared/model'
import type { TableCell } from '~/composables/useTableCell'
import { isNumericField } from '~/composables/useRecordPreview'

const props = defineProps<{ cell: TableCell, catalog: Catalog, label: string }>()
const emit = defineEmits<{ accept: [step?: 'next' | 'previous' | 'down', focus?: boolean], cancel: [] }>()
const root = useTemplateRef('root')
const input = useTemplateRef('input')
const picker = useTemplateRef('picker')
const errorId = useId()
const { field, row, edit } = props.cell
const draft = edit.draft[field.id]!
const pick = field.type === 'choice' || field.type === 'link'
const inputType = field.type === 'date' ? 'date' : field.type === 'datetime' ? 'datetime-local' : 'text'

function focus(event?: Event) {
  event?.preventDefault()
  if (pick) return picker.value?.focusSearch()
  input.value?.focus({ preventScroll: true })
}

function choose(id: string, label: string | undefined, keyboard: boolean) {
  draft.value = id
  draft.label = label
  emit('accept', keyboard ? 'down' : undefined, true)
}

function create(name: string, keyboard: boolean) {
  choose('$option', name, keyboard)
}

// Пока сервер подтверждает предыдущую ячейку, клавиатура всё ещё направлена в неё.
// Ввод после Enter или Tab относится уже к следующей ячейке.
function following() {
  const { ahead, saving } = props.cell
  if (!saving || !ahead) return
  if (!ahead.length || ahead.at(-1)?.step) ahead.push({})
  return ahead.at(-1)!
}

function typeAhead(event: InputEvent) {
  if (props.cell.saving) event.preventDefault()
  const next = following()
  if (!next) return
  if (event.inputType.startsWith('delete')) next.text = (next.text ?? '').slice(0, -1)
  else if (event.data) next.text = (next.text ?? '') + event.data
}

function key(event: KeyboardEvent) {
  if (event.isComposing || !['Tab', 'Escape', 'Enter'].includes(event.key)) return
  event.preventDefault()
  event.stopPropagation()
  const step = event.key === 'Escape' ? 'cancel' : event.key === 'Enter' ? 'down' : event.shiftKey ? 'previous' : 'next'
  const next = following()
  if (next) next.step = step
  else if (step === 'cancel') emit('cancel')
  else emit('accept', step)
}

function validateDate(event: Event) {
  if (!(event.target instanceof HTMLInputElement) || inputType === 'text') return
  if (event.target.validity.badInput) edit.incompleteDates.add(field.id)
  else edit.incompleteDates.delete(field.id)
}

function blur(event: FocusEvent) {
  if (pick || props.cell.saving || root.value?.contains(event.relatedTarget as Node | null)) return
  emit('accept')
}

onMounted(() => {
  root.value?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  focus()
  if (inputType === 'text' && field.type !== 'boolean' && props.cell.buffered?.text === undefined) input.value?.select()
})
watch(picker, (value) => {
  const { buffered } = props.cell
  if (buffered?.text) value?.resumeSearch(buffered.text, buffered.step === 'down')
}, { once: true })
watch(() => props.cell.error, (error) => {
  if (error) void nextTick(() => focus())
})
</script>

<template>
  <div ref="root" data-testid="table-cell-editor" class="min-w-0 p-1" @keydown="key" @focusout="blur">
    <template v-if="pick">
      <span class="block min-h-9 truncate rounded-md bg-elevated px-2 py-2 text-start ring-2 ring-primary">{{ draft.label || label }}</span>
      <UPopover
        v-if="root" open :reference="root" :dismissible="!cell.saving"
        :content="{ align: 'start', onOpenAutoFocus: focus, onCloseAutoFocus: e => e.preventDefault(), onEscapeKeyDown: () => emit('cancel') }"
        :ui="{ content: 'w-72 max-h-(--reka-popover-content-available-height) overflow-auto rounded-xl p-1.5 overscroll-contain' }"
        @update:open="!$event && emit('accept')"
      >
        <template #content>
          <div @keydown="key" @beforeinput="typeAhead">
            <RecordValuePicker
              ref="picker" :field="field" :catalog="catalog" :time-zone="cell.timeZone" :selected="draft.value && draft.value !== '$option' ? [draft.value] : []"
              :current="row[field.id]" :allow-empty="!field.required" :allow-create="field.type === 'choice'" :disabled="cell.saving"
              @select="choose" @create="create" @accept="emit('accept', 'down')"
            />
            <UButton v-if="cell.error" label="Повторить" variant="ghost" @click="emit('accept')" />
          </div>
        </template>
      </UPopover>
    </template>
    <div v-else class="flex min-h-9 items-center gap-1 rounded-md bg-default px-2 ring-2" :class="cell.error ? 'ring-error' : 'ring-primary'">
      <input
        v-if="field.type === 'boolean'" ref="input" v-model="draft.value" type="checkbox" true-value="true" false-value="false"
        :aria-label="field.name" :disabled="cell.saving" class="size-4 min-h-0! min-w-0! accent-primary" @change="emit('accept', undefined, true)"
      >
      <input
        v-else ref="input" v-model="draft.value" :type="inputType" :aria-label="field.name" :readonly="cell.saving && (!cell.ahead || inputType !== 'text')"
        :aria-invalid="!!cell.error" :aria-describedby="cell.error ? errorId : undefined" :aria-required="field.required"
        :inputmode="isNumericField(field) ? 'decimal' : undefined" :step="field.type === 'datetime' ? 1 : undefined"
        class="h-9 w-0 min-w-0! flex-1 bg-transparent outline-none" :class="{ 'text-end': isNumericField(field) }"
        @beforeinput="typeAhead" @input="validateDate"
      >
      <span
        v-if="field.type === 'money' || field.unit" class="shrink-0 truncate text-xs text-muted"
        :class="{ 'max-w-1/3': field.type !== 'money' }"
      >
        {{ field.type === 'money' ? draft.currency : field.unit }}
      </span>
    </div>
    <p v-if="cell.error" :id="errorId" role="alert" class="mt-1 px-1 text-start text-sm text-error wrap-anywhere">{{ cell.error }}</p>
  </div>
</template>
