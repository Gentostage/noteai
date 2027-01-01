<script setup lang="ts">
import type { BoardColor } from '#shared/boards'
import type { Catalog, CellValue, FieldMeta } from '#shared/model'
import { useRecordChoices, type RecordChoice } from '~/composables/useRecordChoices'
import { formatRecordReference } from '~/utils/recordLabels'

type Choice = RecordChoice & { color?: BoardColor }
const props = withDefaults(defineProps<{
  field: FieldMeta
  catalog: Catalog
  timeZone: string
  selected: readonly string[]
  current?: CellValue
  labels?: ReadonlyMap<string, string>
  multiple?: boolean
  allowCreate?: boolean
  allowEmpty?: boolean
  disabled?: boolean
}>(), { allowEmpty: true, current: undefined, labels: undefined })
const emit = defineEmits<{
  select: [id: string, label: string | undefined, fromKeyboard: boolean]
  create: [name: string, fromKeyboard: boolean]
  accept: []
}>()
const root = useTemplateRef('root')
const input = useTemplateRef('input')
const { source, search, results, remoteSearch, failed, loading, hasMore, load } = useRecordChoices(props, () => props.field.type === 'link')
const term = computed(() => search.value.trim())
const normalized = computed(() => term.value.toLocaleLowerCase('ru'))
const options = computed<Choice[]>(() => props.field.type === 'link' ? results.value
  : props.catalog.options.filter(option => option.fieldId === props.field.id && !option.archived)
    .map(option => ({ value: option.id, label: option.name, color: option.color })))
const selectedIds = computed(() => new Set(props.selected))
const selectedChoices = computed<Choice[]>(() => props.selected.flatMap((id) => {
  if (!id || options.value.some(option => option.value === id)) return []
  const current = props.current
  const reference = current && typeof current === 'object' && 'label' in current && current.id === id ? current : undefined
  if (props.field.type === 'choice') {
    const option = props.catalog.options.find(option => option.fieldId === props.field.id && option.id === id)
    return [{ value: id, label: option?.name ?? reference?.label ?? 'Архивный вариант', color: option?.color }]
  }
  const currentLabel = reference
    ? formatRecordReference(reference, source.value?.configuredTitle, props.timeZone)
    : undefined
  return [{ value: id, label: props.labels?.get(id) ?? currentLabel ?? 'Название записи недоступно' }]
}))
const choices = computed(() => [...selectedChoices.value, ...options.value].filter(option => !normalized.value
  || remoteSearch.value && results.value.includes(option)
  || [option.label, option.description].some(text => text?.toLocaleLowerCase('ru').includes(normalized.value))))
const exact = computed(() => options.value.find(option => option.label.toLocaleLowerCase('ru') === normalized.value))
const createName = computed(() => props.field.type === 'choice' && props.allowCreate
  && term.value.length > 0 && term.value.length <= 200 && !exact.value ? term.value : '')
const placeholder = computed(() => props.field.type === 'link' ? 'Найти запись'
  : props.allowCreate ? 'Найти или создать' : 'Найти вариант')

function focusSearch() { input.value?.focus({ preventScroll: true }) }

function choose(choice: Choice, fromKeyboard: boolean) {
  emit('select', choice.value, choice.label, fromKeyboard)
}

function submitSearch(event?: KeyboardEvent) {
  if (event?.isComposing || props.disabled) return
  event?.preventDefault()
  event?.stopPropagation()
  if (!normalized.value) return emit('accept')
  if (props.field.type === 'link') {
    if (!loading.value && !failed.value && !hasMore.value && choices.value.length === 1) choose(choices.value[0]!, true)
    return
  }
  if (exact.value) return choose(exact.value, true)
  if (createName.value) return emit('create', createName.value, true)
  if (choices.value.length === 1 && !loading.value) choose(choices.value[0]!, true)
}

function moveFocus(event: KeyboardEvent) {
  if (event.isComposing || props.disabled || !root.value) return
  const buttons = Array.from(root.value.querySelectorAll<HTMLButtonElement>('[data-value-choice]:not(:disabled)'))
  if (!buttons.length) return
  event.preventDefault()
  event.stopPropagation()
  const index = buttons.findIndex(button => button === event.target)
  const next = index + (event.key === 'ArrowDown' ? 1 : -1)
  if (next === buttons.length || (next < 0 && index === 0)) focusSearch()
  else buttons[next < 0 ? buttons.length - 1 : next]?.focus()
}

function resumeSearch(text: string, submit: boolean) {
  search.value = text
  if (submit) void nextTick(() => submitSearch())
}

defineExpose({ focusSearch, resumeSearch })
</script>

<template>
  <div ref="root" class="min-w-0" @keydown.up="moveFocus" @keydown.down="moveFocus">
    <input
      ref="input" v-model="search" type="search" autocomplete="off" :placeholder="placeholder" :aria-label="placeholder"
      :disabled="field.type === 'link' && !source" :maxlength="allowCreate ? 200 : undefined"
      class="h-11 w-full rounded-lg bg-elevated px-3 text-base outline-primary"
      @keydown.enter="submitSearch"
    >
    <div role="group" :aria-label="field.name" :aria-busy="loading" class="mt-1">
      <button
        v-for="option in choices" :key="option.value" type="button" data-value-choice
        :aria-pressed="selectedIds.has(option.value)" :disabled="disabled"
        class="flex min-h-11 w-full items-center gap-2 rounded-lg px-2.5 py-1 text-start text-sm outline-primary hover:bg-elevated"
        @keydown.enter.stop @click="choose(option, $event.detail === 0)"
      >
        <UIcon
          v-if="multiple" :name="selectedIds.has(option.value) ? 'i-lucide-square-check' : 'i-lucide-square'"
          class="size-4 shrink-0 text-muted" aria-hidden="true"
        />
        <OptionDot :color="option.color" />
        <span class="min-w-0 flex-1 wrap-anywhere">{{ option.label }}</span>
        <span v-if="option.description" class="max-w-[40%] truncate text-xs text-muted">{{ option.description }}</span>
        <UIcon v-if="!multiple && selectedIds.has(option.value)" name="i-lucide-check" class="size-4 shrink-0" aria-hidden="true" />
      </button>
      <button
        v-if="createName" type="button" data-value-choice :disabled="disabled"
        class="min-h-11 w-full rounded-lg px-2.5 py-1 text-start text-sm text-primary wrap-anywhere outline-primary hover:bg-elevated"
        @keydown.enter.stop @click="emit('create', createName, $event.detail === 0)"
      >Создать «{{ createName }}»</button>
      <p v-if="loading || failed || (!choices.length && !createName)" role="status" class="px-2.5 py-1 text-sm text-muted">
        {{ loading ? 'Загрузка…' : failed ? 'Не удалось загрузить записи' : term ? 'Ничего не найдено' : field.type === 'link' ? 'Записей пока нет' : 'Вариантов пока нет' }}
      </p>
      <UButton
        v-if="hasMore || failed" type="button" data-value-choice color="neutral" variant="ghost" block
        :label="failed ? 'Повторить' : 'Загрузить ещё'" :disabled="disabled || loading" class="min-h-11"
        @keydown.enter.stop @click="load(hasMore)"
      />
      <button
        v-if="allowEmpty" type="button" data-value-choice :aria-pressed="selectedIds.has('')" :disabled="disabled"
        class="mt-1 flex min-h-11 w-full items-center gap-2 rounded-lg border-t border-default px-2.5 text-start text-sm outline-primary hover:bg-elevated"
        @keydown.enter.stop @click="emit('select', '', undefined, $event.detail === 0)"
      >
        <UIcon
          v-if="multiple" :name="selectedIds.has('') ? 'i-lucide-square-check' : 'i-lucide-square'"
          class="size-4 shrink-0 text-muted" aria-hidden="true"
        />
        <span class="flex-1">Пусто</span>
        <UIcon v-if="!multiple && selectedIds.has('')" name="i-lucide-check" class="size-4 shrink-0" aria-hidden="true" />
      </button>
    </div>
  </div>
</template>
