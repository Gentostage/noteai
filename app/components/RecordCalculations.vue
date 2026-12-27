<script setup lang="ts">
import { formatCell } from '#shared/format'
import { describeCalculation } from '#shared/formula-label'
import type { Catalog, FieldMeta, RecordRow } from '#shared/model'

const props = defineProps<{
  catalog: Catalog
  fields: FieldMeta[]
  row: RecordRow
  timeZone: string
}>()

const detailsId = useId()
const expanded = ref<string>()
const values = computed(() => props.fields.map(field => ({
  id: field.id, name: field.name, value: formatCell(props.row[field.id], field, props.timeZone),
})))
const description = computed(() => {
  const calculation = props.fields.find(field => field.id === expanded.value)?.computed
  return calculation ? describeCalculation(calculation, props.catalog) : ''
})
</script>

<template>
  <div class="mt-4 divide-y divide-default border-t border-default">
    <div v-for="{ id, name, value } in values" :key="id">
      <button
        type="button"
        :aria-label="`${name}: ${value}`"
        :aria-expanded="expanded === id"
        :aria-controls="`${detailsId}-${id}`"
        class="grid min-h-11 w-full min-w-0 grid-cols-[minmax(0,1fr)_minmax(0,1.6fr)_auto] items-center gap-2 rounded-md p-2 text-sm hover:bg-muted"
        @click="expanded = expanded === id ? undefined : id"
      >
        <span class="text-start wrap-anywhere text-muted">{{ name }}</span>
        <FormattedValue :value="value" class="text-end font-medium text-default tabular-nums" />
        <UIcon :name="expanded === id ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'" aria-hidden="true" class="size-4 text-muted" />
      </button>
      <p v-show="expanded === id" :id="`${detailsId}-${id}`" class="px-2 pt-1 pb-3 text-sm wrap-anywhere text-muted">
        {{ expanded === id ? description : '' }}
      </p>
    </div>
  </div>
</template>
