<script setup lang="ts">
import { today, toCalendarDate, type DateValue } from '@internationalized/date'
import type { BoardColor } from '#shared/boards'
import type { Catalog, FieldMeta, RecordRow } from '#shared/model'
import { temporalCalendarValue, temporalDraftValue, temporalInputValue, type RecordEdit } from '~/utils/recordForm'

const props = defineProps<{
  edit: RecordEdit
  compact?: boolean
  catalog: Catalog
  fields: FieldMeta[]
  row?: RecordRow
  timeZone: string
  currency: string
  disabled: boolean
}>()

const emit = defineEmits<{ submit: [] }>()
const form = useTemplateRef('form')
const draft = computed(() => props.edit.draft)
const incompleteDates = computed(() => props.edit.incompleteDates)
const variant = props.compact ? 'soft' : 'none'
const inputStyle = ['min-w-0 min-h-11 text-base focus-visible:ring-2 focus-visible:ring-primary', !props.compact && 'px-0']
const dateModels = shallowReactive<Record<string, DateValue | null>>({})
const dateResets = reactive<Record<string, number>>({})
watch(() => props.edit, (edit) => {
  for (const field of props.fields) {
    if (field.type === 'date' || field.type === 'datetime') {
      dateModels[field.id] = temporalInputValue(edit.draft[field.id]!.value, field.type === 'datetime')
    }
  }
  form.value?.clear()
}, { immediate: true })
const currentDay = today(props.timeZone)
const midnight = temporalCalendarValue(currentDay, '', true)
const noValue = 'none'
type FormOption = { label: string, value: string, color?: BoardColor }
const emptyOption: FormOption = { label: 'Не указано', value: noValue }
const booleanOptions: FormOption[] = [emptyOption, { label: 'Да', value: 'true' }, { label: 'Нет', value: 'false' }]
const itemsByField = computed(() => Object.fromEntries(props.fields.filter(field => field.type === 'choice').map(field => [
  field.id,
  [emptyOption, ...props.catalog.options.filter(option => option.fieldId === field.id)
    .map(option => ({ label: option.name, value: option.id, color: option.color }))],
])))
const currencyItems = computed(() => {
  const names = new Intl.DisplayNames(['ru'], { type: 'currency' })
  return [...new Set([props.currency, ...Object.values(draft.value).map(field => field.currency), ...Intl.supportedValuesOf('currency')])]
    .sort().map(value => ({ value, label: value, description: names.of(value) }))
})

function setSelected(fieldId: string, selected: string) {
  draft.value[fieldId]!.value = selected === noValue ? '' : selected
}

function setTemporal(field: FieldMeta, value: DateValue | null | undefined) {
  dateModels[field.id] = value ?? null
  if (!value) {
    if (draft.value[field.id]!.value) incompleteDates.value.add(field.id)
    return
  }
  incompleteDates.value.delete(field.id)
  draft.value[field.id]!.value = temporalDraftValue(value, field.type === 'datetime')
}

function calendarSelection(fieldId: string) {
  const value = dateModels[fieldId]
  return value ? toCalendarDate(value) : undefined
}

function selectDay(field: FieldMeta, day: DateValue | undefined, close: () => void) {
  if (!day) return
  setTemporal(field, temporalCalendarValue(day, draft.value[field.id]!.value, field.type === 'datetime'))
  close()
}

function clearTemporal(fieldId: string, close: () => void) {
  dateModels[fieldId] = null
  incompleteDates.value.delete(fieldId)
  draft.value[fieldId]!.value = ''
  dateResets[fieldId] = (dateResets[fieldId] ?? 0) + 1
  close()
}

async function showFieldError(name: string, message: string) {
  form.value?.setErrors([{ name, message }])
  await nextTick()
  const id = form.value?.getErrors()[0]?.id
  if (id) document.getElementById(id)?.focus()
}

function shortField(field: FieldMeta) {
  return props.compact && (field.type === 'integer' || field.type === 'decimal')
}

function shortcut(event: KeyboardEvent) {
  if (event.isComposing || event.defaultPrevented || event.key !== 'Enter') return
  const singleLine = props.compact && event.target instanceof HTMLElement && event.target.matches('input, [data-segment]')
  if (!singleLine && !event.ctrlKey && !event.metaKey) return
  event.preventDefault()
  emit('submit')
}

defineExpose({ showFieldError })
</script>

<template>
  <UForm
    ref="form"
    :state="draft"
    :validate-on="[]"
    :loading-auto="false"
    :disabled="disabled"
    :class="compact ? 'flex min-w-0 flex-1 flex-wrap items-start gap-2' : 'min-w-0'"
    @submit="emit('submit')"
    @keydown="shortcut"
  >
    <UFormField
      v-for="field in fields"
      :key="field.id"
      :label="field.name"
      :name="field.id"
      :hint="field.type === 'datetime' ? timeZone : field.unit ?? undefined"
      :class="compact
        ? ['min-w-0 flex-1', ['date', 'datetime', 'text', 'money', 'link'].includes(field.type) ? 'basis-full' : 'basis-24']
        : 'grid grid-cols-[7rem_minmax(0,1fr)] items-start gap-2.5 md:grid-cols-[8rem_minmax(0,1fr)]'"
      :ui="{
        wrapper: shortField(field) ? 'sr-only' : undefined,
        label: 'wrap-anywhere text-muted font-normal',
        labelWrapper: compact ? 'justify-start text-[13px]' : 'flex-wrap justify-start gap-y-0 py-2.5 text-[15px] leading-6',
        hint: 'text-xs wrap-anywhere', container: compact && !shortField(field) ? 'min-w-0' : 'mt-0 min-w-0',
      }"
    >
      <USelect
        v-if="field.type === 'boolean' || field.type === 'choice'"
        :aria-required="field.required || undefined"
        :model-value="draft[field.id]!.value || noValue"
        :items="field.type === 'boolean' ? booleanOptions : itemsByField[field.id]"
        :variant="variant"
        :ui="{ item: 'min-h-11', content: 'shadow-none' }"
        class="min-h-11 w-full text-[15px] focus-visible:ring-2 focus-visible:ring-primary"
        :class="!compact && 'ps-0'"
        @update:model-value="setSelected(field.id, $event)"
      >
        <template v-if="field.type === 'choice'" #default="{ item }">
          <span class="flex min-w-0 items-center gap-2">
            <OptionDot :color="item?.color" />
            <span class="truncate">{{ item?.label ?? emptyOption.label }}</span>
          </span>
        </template>
        <template #item-leading="{ item }"><OptionDot :color="item.color" /></template>
      </USelect>
      <RecordPicker
        v-else-if="field.type === 'link'"
        v-model="draft[field.id]!.value"
        :aria-required="field.required || undefined"
        :field="field"
        :catalog="catalog"
        :current="row?.[field.id]"
        :soft="compact" :selection-label="draft[field.id]!.label"
        :time-zone="timeZone"
        :disabled="disabled"
        @selected="(_, label) => draft[field.id]!.label = label"
      />
      <div v-else-if="field.type === 'money'" class="grid grid-cols-[minmax(0,1fr)_5.5rem] gap-2">
        <UInput
          v-model="draft[field.id]!.value"
          :aria-required="field.required || undefined"
          inputmode="decimal"
          autocomplete="off"
          :variant="variant"
          class="min-w-0"
          :ui="{ base: inputStyle }"
        />
        <UFormField :label="`${field.name}: валюта`" :ui="{ label: 'sr-only' }">
          <USelectMenu
            v-model="draft[field.id]!.currency"
            :items="currencyItems"
            value-key="value"
            :variant="variant"
            :search-input="{ placeholder: 'Код валюты', ui: { base: 'min-h-11' } }"
            :ui="{ content: 'min-w-52 shadow-none', item: 'min-h-11' }"
            class="min-h-11 w-full min-w-0 ps-1 focus-visible:ring-2 focus-visible:ring-primary"
          />
        </UFormField>
      </div>
      <div
        v-else-if="field.type === 'date' || field.type === 'datetime'"
        class="record-date @container grid grid-cols-[minmax(0,1fr)_auto] items-start gap-1.5"
      >
        <UInputDate
          :key="dateResets[field.id] ?? 0"
          :range="false"
          :model-value="dateModels[field.id]"
          :default-placeholder="field.type === 'datetime' ? midnight : currentDay"
          :granularity="field.type === 'datetime' ? 'second' : 'day'"
          :aria-label="field.name"
          :aria-required="field.required || undefined"
          :disabled="disabled"
          :hour-cycle="24"
          hide-time-zone
          locale="ru-RU"
          :variant="variant"
          class="min-w-0 min-h-11 flex-wrap py-0"
          :class="!compact && 'px-0'"
          :ui="{ segment: 'min-h-11 min-w-11 inline-flex items-center justify-center data-[segment=literal]:min-h-0 data-[segment=literal]:min-w-0' }"
          @update:model-value="setTemporal(field, $event)"
        />
        <UPopover mode="click" :content="{ align: 'end', sideOffset: 6 }" :ui="{ content: 'p-2 shadow-none' }">
          <UButton
            :aria-label="`Календарь: ${field.name}`"
            title="Открыть календарь"
            icon="i-lucide-calendar-days"
            color="neutral"
            variant="ghost"
            :disabled="disabled"
            class="size-11 justify-center"
          />
          <template #content="{ close }">
            <UCalendar
              :range="false"
              :multiple="false"
              :model-value="calendarSelection(field.id)"
              :default-placeholder="currentDay"
              :week-starts-on="1"
              :prev-month="{ class: 'size-11 justify-center' }" :next-month="{ class: 'size-11 justify-center' }"
              :prev-year="{ class: 'size-11 justify-center' }" :next-year="{ class: 'size-11 justify-center' }"
              :view-control="{ class: 'min-h-11' }"
              :ui="{ cellTrigger: 'size-11 m-0', body: 'pt-2' }"
              locale="ru-RU"
              prevent-deselect
              @update:model-value="selectDay(field, $event, close)"
            />
            <UButton
              label="Очистить дату" color="neutral" variant="ghost" block
              class="mt-1 min-h-11"
              @click="clearTemporal(field.id, close)"
            />
          </template>
        </UPopover>
      </div>
      <UTextarea
        v-else-if="field.type === 'text'"
        v-model="draft[field.id]!.value"
        :aria-required="field.required || undefined"
        :rows="1" autoresize :variant="variant"
        class="w-full"
        :ui="{ base: [...inputStyle, 'block resize-none overflow-hidden py-2.5 leading-6'] }"
      />
      <UInput
        v-else
        v-model="draft[field.id]!.value"
        :aria-required="field.required || undefined"
        :inputmode="field.type === 'integer' ? 'numeric' : 'decimal'"
        :enterkeyhint="compact ? 'done' : undefined"
        :as="compact ? 'label' : 'div'"
        :style="compact ? { minWidth: `min(100% - 0.75rem, ${draft[field.id]!.value.length}ch + 1rem)` } : undefined"
        autocomplete="off" variant="none"
        class="w-full min-w-0"
        :ui="compact ? {
          root: 'rounded-[8px] bg-elevated focus-within:ring-2 focus-within:ring-primary dark:bg-[var(--ui-border)]',
          base: 'min-h-11 min-w-0 flex-1 pe-1 text-base tabular-nums',
          trailing: 'static min-w-0 max-w-[48%] text-sm text-muted',
        } : { base: inputStyle }"
      >
        <template v-if="compact" #trailing>
          <span aria-hidden="true" class="truncate">{{ field.unit || field.name }}</span>
        </template>
      </UInput>
    </UFormField>
  </UForm>
</template>

<style scoped>
@container (width < 24rem) {
  .record-date :deep([data-segment="literal"]:has(+ [data-segment="hour"])) {
    flex-basis: 100%;
    height: 0;
    overflow: hidden;
  }
}
</style>
