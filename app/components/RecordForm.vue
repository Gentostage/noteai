<script setup lang="ts">
import { today, toCalendarDate, type DateValue } from '@internationalized/date'
import type { FieldValue } from '#shared/fields'
import type { Catalog, FieldMeta, RecordRow } from '#shared/model'
import { parseRecordDraft, recordDraft, temporalCalendarValue, temporalDraftValue, temporalInputValue } from '~/utils/recordForm'

const props = defineProps<{
  formId: string
  catalog: Catalog
  fields: FieldMeta[]
  row?: RecordRow
  timeZone: string
  currency: string
  disabled: boolean
}>()

const emit = defineEmits<{ submit: [values: Record<string, FieldValue>] }>()
const form = useTemplateRef('form')
const initial = recordDraft(props.fields, props.row, props.timeZone, props.currency)
const draft = reactive(recordDraft(props.fields, props.row, props.timeZone, props.currency))
const dateModels = shallowReactive<Record<string, DateValue | null>>(Object.fromEntries(
  props.fields.filter(field => field.type === 'date' || field.type === 'datetime').map(field => [
    field.id, temporalInputValue(initial[field.id]!.value, field.type === 'datetime'),
  ]),
))
const dateResets = reactive<Record<string, number>>({})
const incompleteDates = reactive(new Set<string>())
const currentDay = today(props.timeZone)
const midnight = temporalCalendarValue(currentDay, '', true)
const noValue = 'none'
const emptyOption = { label: 'Не указано', value: noValue }
const booleanOptions = [emptyOption, { label: 'Да', value: 'true' }, { label: 'Нет', value: 'false' }]
const itemsByField = computed(() => Object.fromEntries(props.fields.filter(field => field.type === 'choice').map(field => [
  field.id,
  [emptyOption, ...props.catalog.options.filter(option => option.fieldId === field.id)
    .map(option => ({ label: option.name, value: option.id }))],
])))
const currencyNames = new Intl.DisplayNames(['ru'], { type: 'currency' })
const currencyItems = [...new Set([
  props.currency, ...Object.values(initial).map(field => field.currency), ...Intl.supportedValuesOf('currency'),
])].sort().map(value => ({ value, label: value, description: currencyNames.of(value) }))
const values = computed(() => parseRecordDraft(props.fields, draft, initial, props.timeZone))
const validation = computed(() => [
  ...values.value.errors,
  ...Array.from(incompleteDates, name => ({ name, message: 'Заполните дату полностью или очистите её через календарь.' })),
])

function setSelected(fieldId: string, selected: string) {
  draft[fieldId]!.value = selected === noValue ? '' : selected
}

function setTemporal(field: FieldMeta, value: DateValue | null | undefined) {
  dateModels[field.id] = value ?? null
  if (!value) {
    if (draft[field.id]!.value) incompleteDates.add(field.id)
    return
  }
  incompleteDates.delete(field.id)
  draft[field.id]!.value = temporalDraftValue(value, field.type === 'datetime')
}

function calendarSelection(fieldId: string) {
  const value = dateModels[fieldId]
  return value ? toCalendarDate(value) : undefined
}

function selectDay(field: FieldMeta, day: DateValue | undefined, close: () => void) {
  if (!day) return
  setTemporal(field, temporalCalendarValue(day, draft[field.id]!.value, field.type === 'datetime'))
  close()
}

function clearTemporal(fieldId: string, close: () => void) {
  dateModels[fieldId] = null
  incompleteDates.delete(fieldId)
  draft[fieldId]!.value = ''
  dateResets[fieldId] = (dateResets[fieldId] ?? 0) + 1
  close()
}

function submit() {
  emit('submit', values.value.values)
}

async function focusError() {
  await nextTick()
  const id = form.value?.getErrors()[0]?.id
  if (id) document.getElementById(id)?.focus()
}

function showFieldError(name: string, message: string) {
  form.value?.setErrors([{ name, message }])
  void focusError()
}

defineExpose({ showFieldError })
</script>

<template>
  <UForm
    :id="formId"
    ref="form"
    :state="draft"
    :validate="() => validation"
    :validate-on="[]"
    :loading-auto="false"
    :disabled="disabled"
    class="space-y-4"
    @submit="submit"
    @error="focusError"
  >
    <UFormField
      v-for="field in fields"
      :key="field.id"
      :label="field.name"
      :name="field.id"
      :hint="field.type === 'datetime' ? timeZone : field.unit ?? undefined"
      :ui="{ label: 'wrap-anywhere', hint: 'text-xs' }"
    >
      <USelect
        v-if="field.type === 'boolean' || field.type === 'choice'"
        :aria-required="field.required || undefined"
        :model-value="draft[field.id]!.value || noValue"
        :items="field.type === 'boolean' ? booleanOptions : itemsByField[field.id]"
        variant="soft"
        :ui="{ item: 'min-h-11', content: 'shadow-none' }"
        class="w-full min-h-11"
        @update:model-value="setSelected(field.id, $event)"
      />
      <RecordPicker
        v-else-if="field.type === 'link'"
        v-model="draft[field.id]!.value"
        :aria-required="field.required || undefined"
        :field="field"
        :catalog="catalog"
        :current="row?.[field.id]"
        :time-zone="timeZone"
        :disabled="disabled"
      />
      <div v-else-if="field.type === 'money'" class="grid grid-cols-[minmax(0,1fr)_6.75rem] gap-2">
        <UInput
          v-model="draft[field.id]!.value"
          :aria-required="field.required || undefined"
          inputmode="decimal"
          autocomplete="off"
          variant="soft"
          class="min-w-0"
          :ui="{ base: 'min-h-11' }"
        />
        <UFormField :label="`${field.name}: валюта`" :ui="{ label: 'sr-only' }">
          <USelectMenu
            v-model="draft[field.id]!.currency"
            :items="currencyItems"
            value-key="value"
            variant="soft"
            :search-input="{ placeholder: 'Код валюты', ui: { base: 'min-h-11' } }"
            :ui="{ content: 'min-w-52 shadow-none', item: 'min-h-11' }"
            class="w-full min-w-0 min-h-11"
          />
        </UFormField>
      </div>
      <div v-else-if="field.type === 'date' || field.type === 'datetime'" class="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-1.5">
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
          variant="soft"
          class="min-w-0 min-h-11 flex-wrap py-0"
          :class="{ 'record-date-time': field.type === 'datetime' }"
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
      <UInput
        v-else
        v-model="draft[field.id]!.value"
        :aria-required="field.required || undefined"
        :inputmode="field.type === 'integer' ? 'numeric' : field.type === 'decimal' ? 'decimal' : undefined"
        autocomplete="off"
        variant="soft"
        class="w-full min-w-0"
        :ui="{ base: 'min-w-0 min-h-11' }"
      />
    </UFormField>
  </UForm>
</template>

<style scoped>
@media (width < 768px) {
  .record-date-time :deep([data-segment="literal"]:has(+ [data-segment="hour"])) {
    flex-basis: 100%;
    height: 0;
    overflow: hidden;
  }
}
</style>
