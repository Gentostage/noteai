<script setup lang="ts">
import { decimalSchema } from '#shared/fields'
import type { Catalog, FieldMeta } from '#shared/model'
import { tableConditionSchema, type QueryField, type TableCondition } from '#shared/query'
import { conditionValues, tableFilterPeriods } from '~/utils/tableFilters'

const props = defineProps<{
  field: FieldMeta
  reference: QueryField
  catalog: Catalog
  currency: string
  timeZone: string
  labels?: ReadonlyMap<string, string>
}>()
const model = defineModel<TableCondition | undefined>({ required: true })
const emit = defineEmits<{ label: [id: string, label: string], 'invalid-change': [invalid: boolean] }>()
const picker = useTemplateRef('picker')
const firstInput = useTemplateRef('firstInput')
const scalarEditor = useTemplateRef('scalarEditor')
const errorId = useId()
const error = ref('')
watch(() => Boolean(error.value), invalid => emit('invalid-change', invalid))
const empty = computed(() => model.value?.op === 'isNull')
const selected = computed(() => conditionValues(model.value))
const fieldType = computed(() => props.field.type)
const temporal = computed(() => fieldType.value === 'date' || fieldType.value === 'datetime')
const numeric = computed(() => fieldType.value === 'integer' || fieldType.value === 'decimal' || fieldType.value === 'money')
const initial = model.value
const equal = initial?.op === 'eq' ? String(initial.value) : ''
const text = ref(initial?.op === 'contains' ? initial.value : equal)
const lower = ref(initial?.op === 'range' ? initial.from ?? '' : equal)
const upper = ref(initial?.op === 'range' ? initial.to ?? '' : equal)
const from = ref(initial?.op === 'dates' ? initial.from ?? '' : fieldType.value === 'date' ? equal : '')
const to = ref(initial?.op === 'dates' ? initial.to ?? '' : fieldType.value === 'date' ? equal : '')
const currency = ref(initial?.op === 'range' && initial.currency ? initial.currency : props.currency)
let currencyChosen = initial?.op === 'range' && !!initial.currency
let previous: TableCondition | undefined = initial?.op === 'isNull' ? undefined : initial
const currencyItems = computed(() => {
  const names = new Intl.DisplayNames(['ru'], { type: 'currency' })
  return [...new Set([props.currency, currency.value, ...Intl.supportedValuesOf('currency')])]
    .sort().map(value => ({ value, label: value, description: names.of(value) }))
})

function change(condition?: TableCondition) {
  error.value = ''
  model.value = condition
}

function toggleValue(id: string, label?: string) {
  const values = new Set(selected.value)
  if (values.has(id)) values.delete(id)
  else {
    if (id && label && fieldType.value === 'link') emit('label', id, label)
    values.add(id)
  }
  change(values.size ? {
    field: props.reference, op: 'in', values: [...values].filter(Boolean), ...(values.has('') && { empty: true }),
  } : undefined)
}

function toggleEmpty() {
  if (empty.value) return change(previous)
  previous = model.value
  change({ field: props.reference, op: 'isNull' })
}

function changeText(value: string) {
  text.value = value
  const trimmed = value.trim()
  change(trimmed ? { field: props.reference, op: 'contains', value: trimmed } : undefined)
}

function changeBound(target: 'lower' | 'upper' | 'currency', value: string) {
  if (target === 'lower') lower.value = value
  else if (target === 'upper') upper.value = value
  else {
    currency.value = value
    currencyChosen = true
  }
  const start = lower.value.trim().replace(',', '.') || undefined
  const end = upper.value.trim().replace(',', '.') || undefined
  if ([start, end].some(bound => bound !== undefined && !decimalSchema.safeParse(bound).success)) {
    error.value = 'Введите десятичное число.'
    return
  }
  const money = fieldType.value === 'money'
  change(start || end || money && currencyChosen ? {
    field: props.reference, op: 'range', from: start, to: end, ...(money && { currency: currency.value }),
  } : undefined)
}

function changeDate(target: 'from' | 'to', value: string) {
  if (target === 'from') from.value = value
  else to.value = value
  const start = from.value || undefined
  const end = to.value || undefined
  if (!start && !end) return change()
  if (start && end && start > end) {
    error.value = 'Конец периода раньше начала.'
    return
  }
  const condition = tableConditionSchema.safeParse({ field: props.reference, op: 'dates', from: start, to: end })
  if (!condition.success) {
    error.value = 'Введите дату с годом от 1 до 9999.'
    return
  }
  change(condition.data)
}

function changePeriod(kind: keyof typeof tableFilterPeriods) {
  from.value = ''
  to.value = ''
  change({ field: props.reference, op: 'inDateRange', value: { kind } })
}

function focusFirst() {
  if (picker.value) return picker.value.focusSearch()
  const input = firstInput.value?.inputRef
  const target = input && !input.disabled ? input : scalarEditor.value?.querySelector<HTMLButtonElement>('button:not(:disabled)')
  target?.focus({ preventScroll: true })
}

defineExpose({ focusFirst })
</script>

<template>
  <RecordValuePicker
    v-if="fieldType === 'link' || fieldType === 'choice'" ref="picker" multiple
    :field="field" :catalog="catalog" :time-zone="timeZone" :selected="selected" :labels="labels"
    @select="toggleValue"
  />
  <div v-else ref="scalarEditor" class="min-w-0 space-y-1">
    <template v-if="fieldType === 'boolean'">
      <UButton
        v-for="value of [true, false]" :key="String(value)" type="button" color="neutral" variant="ghost" block
        :label="value ? 'Да' : 'Нет'" :aria-pressed="model?.op === 'eq' && model.value === value" class="min-h-11 justify-between"
        @click="change({ field: reference, op: 'eq', value })"
      >
        <template #trailing>
          <UIcon v-if="model?.op === 'eq' && model.value === value" name="i-lucide-check" class="size-4" aria-hidden="true" />
        </template>
      </UButton>
    </template>
    <template v-else>
      <div v-if="temporal" class="space-y-1">
        <div role="group" aria-label="Период">
          <UButton
            v-for="(name, kind) in tableFilterPeriods" :key="kind" type="button" color="neutral" variant="ghost" block
            :label="name" :aria-pressed="model?.op === 'inDateRange' && model.value.kind === kind"
            :disabled="empty" class="min-h-11 justify-between" @click="changePeriod(kind)"
          >
            <template #trailing>
              <UIcon v-if="model?.op === 'inDateRange' && model.value.kind === kind" name="i-lucide-check" class="size-4" aria-hidden="true" />
            </template>
          </UButton>
        </div>
        <div class="grid gap-1 border-t border-default pt-1.5 sm:grid-cols-2">
          <TableFilterDate
            :model-value="from" label="Дата начала периода" prefix="С" :time-zone="timeZone" :disabled="empty"
            :aria-invalid="!!error" :aria-describedby="error ? errorId : undefined" @update:model-value="changeDate('from', $event)"
          />
          <TableFilterDate
            :model-value="to" label="Дата конца периода" prefix="По" :time-zone="timeZone" :disabled="empty"
            :aria-invalid="!!error" :aria-describedby="error ? errorId : undefined" @update:model-value="changeDate('to', $event)"
          />
        </div>
      </div>
      <div v-else-if="numeric" class="space-y-1">
        <div class="grid grid-cols-2 gap-1" role="group" aria-label="Границы значения">
          <UInput
            ref="firstInput" :model-value="lower" type="text" inputmode="decimal" aria-label="От" placeholder="От"
            :disabled="empty" autocomplete="off" :ui="{ base: 'min-h-11 text-base' }"
            :aria-invalid="!!error" :aria-describedby="error ? errorId : undefined" @update:model-value="changeBound('lower', $event)"
          />
          <UInput
            :model-value="upper" type="text" inputmode="decimal" aria-label="До" placeholder="До"
            :disabled="empty" autocomplete="off" :ui="{ base: 'min-h-11 text-base' }"
            :aria-invalid="!!error" :aria-describedby="error ? errorId : undefined" @update:model-value="changeBound('upper', $event)"
          />
        </div>
        <USelectMenu
          v-if="fieldType === 'money'" :model-value="currency" :items="currencyItems" value-key="value"
          aria-label="Валюта" :disabled="empty" class="min-h-11 w-full"
          :search-input="{ placeholder: 'Код валюты', ui: { base: 'min-h-11' } }"
          :ui="{ content: 'min-w-52 shadow-none', item: 'min-h-11' }" @update:model-value="changeBound('currency', $event)"
        />
      </div>
      <UInput
        v-else ref="firstInput" :model-value="text" type="text" aria-label="Содержит" placeholder="Содержит" :disabled="empty"
        autocomplete="off" class="w-full" :ui="{ base: 'min-h-11 text-base' }" @update:model-value="changeText"
      />
      <p v-if="error" :id="errorId" role="alert" class="px-2.5 text-sm text-error">{{ error }}</p>
      <button
        type="button" :aria-pressed="empty"
        class="flex min-h-11 w-full items-center gap-2 rounded-lg border-t border-default px-2.5 text-start text-sm outline-primary hover:bg-elevated"
        @click="toggleEmpty"
      >
        <UIcon :name="empty ? 'i-lucide-square-check' : 'i-lucide-square'" class="size-4 text-muted" aria-hidden="true" />
        Только пустые
      </button>
    </template>
  </div>
</template>
