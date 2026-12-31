<script setup lang="ts">
import { formatCell } from '#shared/format'
import type { Catalog, CellValue, FieldMeta, QueryResult } from '#shared/model'
import { calculationFields } from '#shared/record-labels'
import { formatRecordReference } from '~/utils/recordLabels'
import { hasRecordValue } from '~/utils/recordPreview'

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
const api = useNoteApi()
const pageSize = 25
const target = computed(() => props.catalog.collections.find(collection => collection.id === props.field.targetCollectionId))
const targetFields = computed(() => {
  const hidden = calculationFields(props.catalog)
  return props.catalog.fields.filter(field => field.collectionId === target.value?.id && !field.computed && !hidden.has(field.id))
})
const configuredTitle = computed(() => targetFields.value.find(field => field.id === target.value?.titleFieldId))
const titleField = computed(() => configuredTitle.value
  ?? targetFields.value.find(field => field.type === 'text' || field.type === 'date' || field.type === 'datetime')
  ?? targetFields.value[0])
const detailField = computed(() => targetFields.value.find(field => field.id !== titleField.value?.id))
const remoteSearch = computed(() => titleField.value?.type === 'text')
const open = ref(false)
const search = ref('')
const loading = ref(false)
const failed = ref(false)
const hasMore = ref(false)
type Option = { value: string, label: string, description?: string }
const results = shallowRef<Option[]>([])
const selected = shallowRef<Option>()
let request: AbortController | undefined
let offset = 0

const options = computed(() => {
  const exclude = props.exclude
  if (exclude) return results.value.filter(option => !exclude.includes(option.value))
  if (!model.value || results.value.some(option => option.value === model.value)) return results.value
  const previous = props.current
  const currentLabel = previous && typeof previous === 'object' && 'label' in previous
    ? formatRecordReference(previous, configuredTitle.value, props.timeZone)
    : 'Без названия'
  const active = selected.value?.value === model.value ? selected.value : {
    value: model.value, label: props.selectionLabel ?? currentLabel,
  }
  return [active, ...results.value]
})

async function load(append = false) {
  if (!target.value) return
  request?.abort()
  const controller = new AbortController()
  request = controller
  failed.value = false
  loading.value = true
  if (!append) {
    offset = 0
    results.value = []
    hasMore.value = false
  }
  const title = titleField.value
  const detail = detailField.value
  const term = remoteSearch.value ? search.value.trim() : ''
  try {
    const result = await api<QueryResult>('/query', {
      method: 'POST',
      signal: controller.signal,
      body: {
        collectionId: target.value.id,
        select: [
          ...(title ? [{ key: 'title', field: { fieldId: title.id } }] : []),
          ...(detail ? [{ key: 'detail', field: { fieldId: detail.id } }] : []),
        ],
        filters: title && term ? [{ field: { fieldId: title.id }, op: 'contains', value: term }] : [],
        limit: pageSize + 1,
        offset,
      },
    })
    if (controller.signal.aborted) return
    const page = result.rows.slice(0, pageSize)
    offset += page.length
    hasMore.value = result.rows.length > pageSize
    const existing = new Set(results.value.map(option => option.value))
    results.value = [...results.value, ...page.flatMap((row) => {
      if (typeof row.id !== 'string' || existing.has(row.id)) return []
      const label = title && hasRecordValue(row.title) ? formatCell(row.title, title, props.timeZone) : undefined
      const description = detail && hasRecordValue(row.detail) ? formatCell(row.detail, detail, props.timeZone) : undefined
      return [{ value: row.id, label: label ?? description ?? 'Без названия', description: label ? description : undefined }]
    })]
  }
  catch {
    if (!controller.signal.aborted) failed.value = true
  }
  finally {
    if (!controller.signal.aborted) loading.value = false
  }
}

watch([open, () => remoteSearch.value ? search.value : ''], ([isOpen, term], prior, onCleanup) => {
  request?.abort()
  if (!isOpen) return
  const timer = setTimeout(() => void load(), prior?.[0] && term ? 220 : 0)
  onCleanup(() => clearTimeout(timer))
})

function select(value: string | null | undefined) {
  selected.value = options.value.find(option => option.value === value)
  emit('selected', value ?? '', selected.value?.label)
  if (!props.exclude) model.value = value ?? ''
}

onScopeDispose(() => request?.abort())
</script>

<template>
  <USelectMenu
    v-model:open="open"
    v-model:search-term="search"
    :model-value="model"
    :items="options"
    :disabled="disabled || !target"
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
