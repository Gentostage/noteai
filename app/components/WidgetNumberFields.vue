<script setup lang="ts">
import { canCompareNumber, type WidgetNumber } from '#shared/widgets'
import type { WidgetNumberChanges } from '~/composables/useWidgetFormula'

const props = defineProps<{
  number: WidgetNumber
  fields: { id: string, name: string, methods: WidgetNumber['method'][] }[]
  currentView?: WidgetNumber['view']
}>()
const emit = defineEmits<{
  field: [value: string]
  change: [changes: WidgetNumberChanges]
  customPeriod: []
}>()
const methods = computed(() => props.fields.find(field => field.id === props.number.fieldId)?.methods ?? [])
const labels = { last: 'последнее', max: 'наибольшее', min: 'наименьшее', avg: 'среднее', sum: 'сумма', count: 'количество' }
const views = { number: 'Число', line: 'Линия', bar: 'Столбики' }
const periods = [
  { value: 'month', text: 'Месяц', label: 'Этот месяц' }, { value: '30', text: '30 дн.', label: '30 дней' },
  { value: '90', text: '90 дн.', label: '90 дней' }, { value: 'all', text: 'Всё', label: 'Всё время' },
] as const
</script>

<template>
  <div class="setting">
    <span>Число</span>
    <div class="flex min-w-0 gap-2">
      <select
        :value="number.fieldId ?? ''" aria-label="Число" class="min-w-0 flex-1 truncate"
        @change="emit('field', ($event.target as HTMLSelectElement).value)"
      >
        <option v-for="field in fields" :key="field.id" :value="field.id">{{ field.name }}</option>
        <option value="">Количество записей</option>
      </select>
      <select
        v-if="number.fieldId" :value="number.method" aria-label="Способ расчёта" class="min-w-0 flex-1 truncate"
        @change="emit('change', { method: ($event.target as HTMLSelectElement).value as WidgetNumber['method'] })"
      >
        <option v-for="method in methods" :key="method" :value="method">{{ labels[method] }}</option>
      </select>
    </div>
  </div>
  <template v-if="number.dated">
    <div class="setting">
      <span>Период</span>
      <div role="group" aria-label="Период" class="segments">
        <button
          v-for="period in periods" :key="period.value" type="button" :aria-label="period.label"
          :aria-pressed="number.period === period.value" @click="emit('change', { period: period.value })"
        >{{ period.text }}</button>
        <button
          v-if="number.customPeriod" type="button" :aria-pressed="number.period === 'custom'" @click="emit('customPeriod')"
        >{{ number.customPeriod }}</button>
      </div>
    </div>
    <div class="setting">
      <span>Вид</span>
      <div role="group" aria-label="Вид" class="segments">
        <button
          v-for="(label, view) in views" :key="view" type="button"
          :aria-pressed="currentView === view" @click="emit('change', { view })"
        >{{ label }}</button>
      </div>
    </div>
    <label class="setting">
      <span>Сравнение</span>
      <USwitch
        aria-label="Сравнение с прошлым" :model-value="canCompareNumber(number) && number.comparison"
        :disabled="!canCompareNumber(number)" size="lg"
        :ui="{
          container: 'h-11',
          base: 'relative isolate size-11 border-4 bg-transparent! outline-primary before:absolute before:-inset-x-0.5 before:inset-y-1.5 before:-z-10 before:rounded-full before:bg-accented data-[state=checked]:before:bg-primary',
        }"
        @update:model-value="emit('change', { comparison: $event })"
      />
    </label>
  </template>
</template>
