<script setup lang="ts">
import { canConvertField } from '#shared/field-conversion'
import type { FieldType } from '#shared/fields'
import type { CollectionMeta } from '#shared/model'
import { columnKindLabel, columnKinds, type ColumnKind } from '~/utils/columnKinds'

const props = defineProps<{
  disabled?: boolean
  primary?: boolean
  readonly?: boolean
  inline?: boolean
  targets?: CollectionMeta[]
}>()
const kind = defineModel<ColumnKind>({ required: true })
const unit = defineModel<string>('unit')
const target = defineModel<string>('target')
const emit = defineEmits<{ convert: [type: FieldType, opener: HTMLSelectElement] }>()
const choices = computed(() => columnKinds.filter(kind => !props.primary || (kind !== 'formula' && kind !== 'link')))
const conversions = computed(() => {
  const from = kind.value
  return props.readonly && from !== 'formula'
    ? choices.value.filter((to): to is FieldType => to !== 'formula' && canConvertField(from, to))
    : []
})

function chooseConversion(event: Event) {
  const select = event.currentTarget as HTMLSelectElement
  const to = conversions.value.find(type => type === select.value)
  select.value = kind.value
  if (to) emit('convert', to, select)
}
</script>

<template>
  <label v-if="conversions.length" class="flex min-h-11 items-center justify-between gap-2 border-b border-default">
    <span class="text-muted">Вид</span>
    <select
      :value="kind" aria-label="Вид столбца" :disabled="disabled"
      class="min-h-11 min-w-0 max-w-[75%] rounded-lg bg-default px-2 text-base outline-primary"
      @change="chooseConversion"
    >
      <option :value="kind">{{ columnKindLabel(kind) }}</option>
      <option v-for="value in conversions" :key="value" :value="value">{{ columnKindLabel(value) }}</option>
    </select>
  </label>
  <div v-else-if="readonly" class="flex min-h-11 items-center justify-between border-b border-default">
    <span class="text-muted">Вид</span>
    <span>{{ columnKindLabel(kind) }}</span>
  </div>
  <select
    v-else-if="inline"
    v-model="kind" aria-label="Вид столбца" :disabled="disabled"
    class="h-11 w-44 max-w-full rounded-lg border border-default bg-default px-2 text-base outline-primary"
  >
    <option v-for="value in choices" :key="value" :value="value">{{ columnKindLabel(value) }}</option>
  </select>
  <template v-else>
    <div role="group" aria-label="Вид столбца" class="flex flex-wrap gap-1">
      <UButton
        v-for="value in choices" :key="value" type="button" :label="columnKindLabel(value)"
        :variant="kind === value ? 'soft' : 'ghost'" :color="kind === value ? 'primary' : 'neutral'"
        :aria-pressed="kind === value" :disabled="disabled" class="min-h-11" @click="kind = value"
      />
    </div>
    <label v-if="kind === 'integer' || kind === 'decimal'" class="block">
      <span class="sr-only">Единица измерения</span>
      <input
        v-model="unit" maxlength="64" placeholder="Единица измерения" :readonly="disabled"
        class="h-11 w-full rounded-lg border border-default bg-default px-3 text-base outline-primary"
      >
    </label>
    <label v-else-if="kind === 'link'" class="grid gap-1 text-sm text-muted">
      Таблица
      <select
        v-model="target" required :disabled="disabled"
        class="h-11 w-full rounded-lg border border-default bg-default px-3 text-base text-default outline-primary"
      >
        <option value="" disabled>Выберите таблицу</option>
        <option v-for="table in targets" :key="table.id" :value="table.id">{{ table.name }}</option>
      </select>
    </label>
  </template>
</template>
