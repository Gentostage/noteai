<script setup lang="ts">
import type { Plan } from '#shared/commands'
import type { Catalog, CollectionMeta, FieldMeta, TableFilterMeta } from '#shared/model'
import type { QueryField, TableCondition } from '#shared/query'
import type { TableSave } from '~/composables/useTablePlan'
import { useTableFilterLabels } from '~/composables/useTableFilters'
import { conditionField, conditionLabel, filterFieldKey, matchingTableFilter, tableFilterField, visibleTableFilters } from '~/utils/tableFilters'

const props = defineProps<{
  id: string
  fields: FieldMeta[]
  collection: CollectionMeta
  catalog: Catalog
  currency: string
  timeZone: string
  sourceTitle?: string
  revision?: number
  save: TableSave
}>()
const open = defineModel<boolean>('open', { required: true })
const search = defineModel<string>('search', { required: true })
const conditions = defineModel<TableCondition[]>('conditions', { required: true })
const groupBy = defineModel<string | undefined>('groupBy', { required: true })
const emit = defineEmits<{ close: [], 'clear-source': [], 'invalid-change': [invalid: boolean] }>()
const searchInput = useTemplateRef('searchInput')
const filterButton = useTemplateRef('filterButton')
const popupPanel = useTemplateRef('popupPanel')
const nameInput = useTemplateRef('nameInput')
const conditionEditor = useTemplateRef('conditionEditor')
const popup = ref<'fields' | 'condition' | 'manage' | 'save'>()
const anchor = shallowRef<HTMLElement>()
const editing = shallowRef<QueryField>()
const selected = shallowRef<TableFilterMeta>()
const managing = shallowRef<TableFilterMeta>()
const name = ref('')
const busy = ref(false)
const error = ref('')
let restoreFocus = true

const labels = useTableFilterLabels(props, () => conditions.value)
const fields = computed(() => props.fields.filter(field => field.collectionId === props.collection.id && tableFilterField(field)))
const saved = computed(() => visibleTableFilters(props.catalog, props.collection.id))
const matched = computed(() => matchingTableFilter(saved.value, conditions.value, groupBy.value, props.catalog.fields, selected.value?.id))
const hasSettings = computed(() => Boolean(conditions.value.length || groupBy.value))
const sourceLabel = computed(() => props.sourceTitle ? `Из карточки «${props.sourceTitle}»` : undefined)
const allSelected = computed(() => !hasSettings.value && !search.value.trim() && !sourceLabel.value)
const canSave = computed(() => hasSettings.value && !matched.value)
const updateTarget = computed(() => selected.value && saved.value.some(item => item.id === selected.value?.id) ? selected.value : undefined)
const editingField = computed(() => editing.value && conditionField(editing.value, props.collection.id, props.catalog))
const pending = computed(() => new Set(conditions.value.map(({ field }) => filterFieldKey(field))))
const activeCondition = computed(() => conditions.value.find(condition => editing.value
  && filterFieldKey(condition.field) === filterFieldKey(editing.value)))
const chips = computed(() => {
  const values = conditions.value.map((condition) => {
    const meta = conditionField(condition.field, props.collection.id, props.catalog)
    const text = meta ? conditionLabel(condition, meta.field, props.catalog, props.timeZone, id => labels.forField(meta.field)?.get(id)
      ?? (labels.loading.value ? 'Загрузка названия…' : 'Название записи недоступно')) : ''
    return { reference: condition.field, name: meta?.name ?? 'Столбец недоступен', text, available: Boolean(meta) }
  })
  if (editing.value && editingField.value && !pending.value.has(filterFieldKey(editing.value))) {
    values.push({ reference: editing.value, name: editingField.value.name, text: 'любое', available: true })
  }
  return values
})
const chipCount = computed(() => chips.value.length + Number(!!sourceLabel.value))
const showChips = computed(() => open.value || chipCount.value > 0)

watch(matched, (value) => {
  if (value && value !== selected.value) selected.value = value
}, { immediate: true })
watch(() => props.collection.id, () => {
  clearSavedSource()
  managing.value = undefined
  closePopup(false)
  busy.value = false
})
watch(open, (value) => { if (!value && (popup.value === 'fields' || popup.value === 'condition')) closePopup(false) })
watch(editingField, (value) => { if (!value && popup.value === 'condition') closePopup() })

function clearSavedSource() { selected.value = undefined }

function focusSearch() {
  open.value = true
  void nextTick(() => searchInput.value?.inputRef?.focus({ preventScroll: true }))
}

function clearSearch() {
  search.value = ''
  focusSearch()
}

function setAnchor(event?: Event) {
  if (event?.currentTarget instanceof HTMLElement) anchor.value = event.currentTarget
  else if (!popup.value || !anchor.value?.isConnected) anchor.value = filterButton.value?.$el as HTMLElement | undefined
}

function showPopup(view: NonNullable<typeof popup.value>, event?: Event) {
  if (busy.value) return
  setAnchor(event)
  error.value = ''
  restoreFocus = true
  if (view !== 'condition' && editing.value) {
    editing.value = undefined
    emit('invalid-change', false)
  }
  const insidePopup = popup.value !== undefined
  popup.value = view
  if (view === 'save' && insidePopup) {
    void nextTick(() => nameInput.value?.inputRef?.focus({ preventScroll: true }))
  }
}

function closePopup(restore = true) {
  if (!popup.value) return
  restoreFocus = restore
  popup.value = undefined
  editing.value = undefined
  emit('invalid-change', false)
}

function restoreAfterPopup(event: Event) {
  event.preventDefault()
  if (!restoreFocus) return
  const target = anchor.value?.isConnected ? anchor.value : filterButton.value?.$el as HTMLElement | undefined
  target?.focus({ preventScroll: true })
}

function focusPopup(event: Event) {
  const mobile = window.matchMedia('(pointer: coarse)').matches
  if (mobile && popup.value === 'condition') {
    event.preventDefault()
    popupPanel.value?.focus({ preventScroll: true })
    return
  }
  if (popup.value === 'condition') void nextTick(() => conditionEditor.value?.focusFirst())
  if (popup.value === 'save') void nextTick(() => nameInput.value?.inputRef?.focus({ preventScroll: true }))
}

function editCondition(reference: QueryField, event?: Event) {
  if (busy.value || !conditionField(reference, props.collection.id, props.catalog)) return
  open.value = true
  editing.value = reference
  const fromFields = popup.value === 'fields'
  showPopup('condition', event)
  if (fromFields) void nextTick(() => {
    if (window.matchMedia('(pointer: coarse)').matches) popupPanel.value?.focus({ preventScroll: true })
    else conditionEditor.value?.focusFirst()
  })
  if (!anchor.value?.isConnected) void nextTick(() => setAnchor())
}

function openCondition(field: FieldMeta) { editCondition({ fieldId: field.id }) }

function applyCondition(next: TableCondition | undefined, reference = editing.value) {
  if (!reference) return
  const key = filterFieldKey(reference)
  const index = conditions.value.findIndex(condition => filterFieldKey(condition.field) === key)
  if (index < 0 && !next) return
  if (index < 0 && next) conditions.value = [...conditions.value, next]
  else conditions.value = conditions.value.flatMap((condition, at) => at === index ? next ?? [] : condition)
}

function removeCondition(reference: QueryField) {
  if (editing.value && filterFieldKey(editing.value) === filterFieldKey(reference)) closePopup(false)
  applyCondition(undefined, reference)
  void nextTick(() => filterButton.value?.$el?.focus())
}

function selectFilter(item: TableFilterMeta, event: Event) {
  if (busy.value) return
  if (matched.value?.id === item.id) {
    managing.value = item
    showPopup('manage', event)
    return
  }
  closePopup(false)
  selected.value = item
  conditions.value = [...item.filter]
  groupBy.value = item.groupBy ?? undefined
  emit('clear-source')
}

function resetFilter(fromChips = false) {
  if (busy.value) return
  closePopup(false)
  clearSavedSource()
  search.value = ''
  conditions.value = []
  groupBy.value = undefined
  emit('clear-source')
  if (fromChips) {
    if (open.value) focusSearch()
    else emit('close')
  }
}

function openSave(event?: Event, item?: TableFilterMeta) {
  managing.value = item
  name.value = item?.name ?? ''
  showPopup('save', event)
}

async function persist(commands: Plan, undoLabel: string, savedName?: string) {
  if (busy.value) return
  const collectionId = props.collection.id
  busy.value = true
  error.value = ''
  try {
    await props.save(commands, props.catalog.schemaVersion, undoLabel)
    await nextTick()
    if (props.collection.id !== collectionId) return
    if (savedName) selected.value = saved.value.find(item => item.name === savedName)
    else clearSavedSource()
    closePopup()
  }
  catch (failure) {
    if (props.collection.id === collectionId) error.value = failure instanceof Error ? failure.message : 'Не удалось сохранить отбор.'
  }
  finally {
    if (props.collection.id === collectionId) busy.value = false
  }
}

function saveFilter(update?: TableFilterMeta) {
  const renamed = managing.value
  const target = renamed ?? update
  const nextName = (update ? update.name : name.value).trim()
  if (!nextName) return
  void persist([{
    op: 'saveTableFilter', collectionId: props.collection.id,
    ...(target && { filterId: target.id, expectedVersion: target.version }),
    name: nextName, filter: renamed?.filter ?? conditions.value,
    groupBy: renamed ? renamed.groupBy : groupBy.value ?? null,
  }], renamed ? 'Отбор переименован' : 'Отбор сохранён', nextName)
}

function archiveFilter() {
  const item = managing.value
  if (!item) return
  void persist([{ op: 'archiveTableFilter', filterId: item.id, expectedVersion: item.version }], 'Отбор удалён')
}

defineExpose({ clearSavedSource, focusSearch, openCondition })
</script>

<template>
  <div v-if="saved.length || showChips || canSave" class="min-w-0 space-y-2">
    <div v-if="saved.length" role="group" aria-label="Сохранённые отборы" class="flex flex-wrap gap-1.5">
      <UButton
        type="button" label="Все" :color="allSelected ? 'primary' : 'neutral'" variant="soft" :aria-pressed="allSelected"
        class="min-h-11 rounded-lg sm:min-h-9" @click="resetFilter()"
      />
      <UButton
        v-for="item in saved" :key="item.id" type="button" :label="item.name"
        :color="matched?.id === item.id ? 'primary' : 'neutral'" variant="soft" :aria-pressed="matched?.id === item.id"
        :aria-haspopup="matched?.id === item.id ? 'dialog' : undefined"
        class="min-h-11 min-w-0 max-w-full rounded-lg wrap-anywhere sm:min-h-9" @click="selectFilter(item, $event)"
      />
    </div>
    <div
      v-if="showChips || canSave" :id="id" role="group" aria-label="Условия отбора"
      class="flex min-w-0 flex-wrap items-center gap-1.5" @keydown.esc.stop.prevent="emit('close')"
    >
      <UInput
        v-if="open" ref="searchInput" v-model="search" type="search" icon="i-lucide-search" placeholder="Поиск"
        aria-label="Поиск по тексту и связям" class="min-w-0 grow basis-full sm:basis-40"
        :ui="{ base: ['min-h-11 w-full rounded-lg text-base [&::-webkit-search-cancel-button]:hidden', search && 'pe-11'], trailing: 'end-0 pe-0' }"
      >
        <template v-if="search" #trailing>
          <UButton
            type="button" icon="i-lucide-x" aria-label="Очистить поиск" title="Очистить поиск"
            color="neutral" variant="ghost" class="size-11 justify-center" @click="clearSearch"
          />
        </template>
      </UInput>
      <div v-if="sourceLabel" data-testid="table-source-chip" class="flex min-h-11 min-w-0 max-w-full rounded-lg bg-primary/10 sm:min-h-9">
        <span :title="sourceLabel" class="min-w-0 self-center truncate px-3 text-sm">{{ sourceLabel }}</span>
        <UButton
          type="button" icon="i-lucide-x" color="neutral" variant="ghost" :aria-label="`Убрать источник «${sourceTitle}»`"
          class="min-w-11 shrink-0 justify-center rounded-s-none rounded-e-lg sm:min-w-9" @click="emit('clear-source')"
        />
      </div>
      <div
        v-for="chip in chips" :key="filterFieldKey(chip.reference)"
        class="flex min-h-11 min-w-0 max-w-full rounded-lg bg-primary/10 sm:min-h-9"
      >
        <button
          type="button" :disabled="!chip.available" :title="[chip.name, chip.text].filter(Boolean).join(': ')"
          aria-haspopup="dialog" :aria-expanded="editing && filterFieldKey(chip.reference) === filterFieldKey(editing)"
          class="min-w-0 truncate rounded-s-lg px-3 text-start text-sm outline-primary hover:bg-primary/10"
          @click="editCondition(chip.reference, $event)"
        >{{ chip.name }}{{ chip.text ? `: ${chip.text}` : '' }}</button>
        <UButton
          type="button" icon="i-lucide-x" color="neutral" variant="ghost" :aria-label="`Убрать условие: ${chip.name}`"
          class="min-w-11 shrink-0 justify-center rounded-s-none rounded-e-lg sm:min-w-9" @click="removeCondition(chip.reference)"
        />
      </div>
      <UButton
        v-if="showChips && fields.length" ref="filterButton" type="button" label="Условие" icon="i-lucide-plus" variant="ghost"
        aria-haspopup="dialog" :aria-expanded="popup === 'fields'" class="min-h-11 sm:min-h-9" @click="showPopup('fields', $event)"
      />
      <UButton v-if="canSave" type="button" label="Сохранить" variant="ghost" class="min-h-11 sm:min-h-9" @click="openSave($event)" />
      <UButton
        v-if="!saved.length && chipCount >= 2" type="button" label="Сбросить" variant="ghost" color="neutral" class="min-h-11 sm:min-h-9"
        @click="resetFilter(true)"
      />
    </div>
    <UPopover
      :open="!!popup" :reference="anchor" :dismissible="!busy"
      :content="{ align: 'start', onOpenAutoFocus: focusPopup, onCloseAutoFocus: restoreAfterPopup, onInteractOutside: () => { restoreFocus = false } }"
      :ui="{ content: ['max-w-(--reka-popover-content-available-width) max-h-(--reka-popover-content-available-height) overflow-auto rounded-xl p-1.5 overscroll-contain', editingField?.field.type === 'date' || editingField?.field.type === 'datetime' ? 'w-96' : 'w-72'] }"
      @update:open="!$event && closePopup(restoreFocus)"
    >
      <template #content>
        <div ref="popupPanel" tabindex="-1" class="outline-none" @keydown.esc.stop.prevent="!busy && closePopup()">
          <template v-if="popup === 'fields'">
            <p class="px-2.5 py-1 text-sm text-muted">Отобрать по столбцу</p>
            <UButton
              v-for="field in fields" :key="field.id" type="button" :label="field.name"
              color="neutral" variant="ghost" block class="min-h-11 justify-between text-start wrap-anywhere"
              :trailing-icon="pending.has(field.id) ? 'i-lucide-check' : undefined" @click="editCondition({ fieldId: field.id })"
            />
          </template>
          <template v-else-if="popup === 'condition' && editingField && editing">
            <p class="px-2.5 py-1 text-sm text-muted wrap-anywhere">{{ editingField.name }}</p>
            <TableFilterCondition
              :key="filterFieldKey(editing)" ref="conditionEditor" :model-value="activeCondition" :field="editingField.field" :reference="editing"
              :catalog="catalog" :currency="currency" :time-zone="timeZone" :labels="labels.forField(editingField.field)"
              @update:model-value="applyCondition($event)" @label="(id, label) => labels.remember(editingField!.field, id, label)"
              @invalid-change="emit('invalid-change', $event)"
            />
          </template>
          <template v-else-if="popup === 'manage' && managing">
            <UButton
              type="button" label="Переименовать" color="neutral" variant="ghost" block class="min-h-11 justify-start"
              :disabled="busy" @click="openSave(undefined, managing)"
            />
            <UButton
              type="button" label="Удалить отбор" color="error" variant="ghost" block class="min-h-11 justify-start"
              :loading="busy" @click="archiveFilter"
            />
          </template>
          <template v-else-if="popup === 'save'">
            <UButton
              v-if="!managing && updateTarget" type="button" :label="`Обновить «${updateTarget.name}»`"
              color="neutral" variant="ghost" block class="min-h-11 justify-start text-start wrap-anywhere" :disabled="busy" @click="saveFilter(updateTarget)"
            />
            <form class="space-y-1 px-2.5 py-1" @submit.prevent="saveFilter()">
              <UFormField label="Название отбора" :ui="{ label: 'text-muted' }">
                <UInput
                  ref="nameInput" v-model="name" type="text" autocomplete="off" :maxlength="200"
                  :disabled="busy" class="w-full" :ui="{ base: 'min-h-11 text-base' }"
                />
              </UFormField>
              <UButton
                type="submit" :label="!managing && updateTarget ? 'Сохранить как новый' : 'Сохранить'"
                :loading="busy" :disabled="!name.trim()" class="min-h-11"
              />
            </form>
          </template>
          <p v-if="error" role="alert" class="px-2.5 py-1 text-sm text-error">{{ error }}</p>
        </div>
      </template>
    </UPopover>
  </div>
</template>
