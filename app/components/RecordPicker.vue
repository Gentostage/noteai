<script setup lang="ts">
import type { Catalog, CellValue, FieldMeta } from '#shared/model'
import { formatRecordReference } from '~/utils/recordLabels'
import { useRecordChoices, type RecordChoice } from '~/composables/useRecordChoices'

const props = defineProps<{
  field: FieldMeta
  catalog: Catalog
  current?: CellValue
  timeZone: string
  disabled: boolean
  selectionLabel?: string
  soft?: boolean
  exclude?: string[]
}>()

const model = defineModel<string>({ required: true })
const emit = defineEmits<{ selected: [value: string, label?: string] }>()
const open = ref(false)
const { source, search, results, remoteSearch, loading, failed, hasMore, load } = useRecordChoices(props, () => open.value)
const selected = shallowRef<RecordChoice>()

const options = computed(() => {
  const exclude = props.exclude
  if (exclude) return results.value.filter(option => !exclude.includes(option.value))
  if (!model.value || results.value.some(option => option.value === model.value)) return results.value
  const previous = props.current
  const currentLabel = previous && typeof previous === 'object' && 'label' in previous
    ? formatRecordReference(previous, source.value?.configuredTitle, props.timeZone)
    : 'Без названия'
  const active = selected.value?.value === model.value ? selected.value : {
    value: model.value, label: props.selectionLabel ?? currentLabel,
  }
  return [active, ...results.value]
})

function select(value: string | null | undefined) {
  selected.value = options.value.find(option => option.value === value)
  emit('selected', value ?? '', selected.value?.label)
  if (!props.exclude) model.value = value ?? ''
}
</script>

<template>
  <USelectMenu
    v-model:open="open"
    v-model:search-term="search"
    :model-value="model"
    :items="options"
    :disabled="disabled || !source"
    :ignore-filter="remoteSearch"
    :search-input="{ placeholder: 'Найти запись…', ui: { base: 'min-h-11' } }"
    :clear="{ 'aria-label': 'Очистить выбранную запись' }"
    value-key="value"
    :variant="soft ? 'soft' : 'none'"
    :placeholder="exclude ? '+ ' + field.name : 'Выберите запись'"
    :ui="{ item: 'min-h-11', content: 'min-w-60 shadow-none', trailingClear: 'size-11 justify-center', trailing: 'end-0 pe-0' }"
    class="min-h-11 min-w-0 focus-visible:ring-2 focus-visible:ring-primary"
    :class="[exclude ? 'max-w-full ps-0 pe-6 text-muted' : 'w-full pe-12', !soft && 'ps-0 text-[15px]']"
    @update:model-value="select"
  >
    <template #empty="{ searchTerm }">
      {{ loading ? 'Загрузка…' : failed ? 'Не удалось загрузить записи' : searchTerm ? 'Ничего не найдено' : 'Записей пока нет' }}
    </template>
    <template v-if="hasMore || failed" #content-bottom>
      <div class="border-t border-default p-1.5">
        <UButton
          size="sm"
          block
          color="neutral"
          variant="ghost"
          :loading="loading"
          :label="failed ? 'Повторить' : 'Загрузить ещё'"
          class="min-h-11"
          @pointerdown.prevent
          @click="load(hasMore)"
        />
      </div>
    </template>
  </USelectMenu>
</template>
