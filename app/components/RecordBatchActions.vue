<script setup lang="ts">
import { UPopover, USlideover } from '#components'
import type { FieldValue } from '#shared/fields'
import type { Catalog, CollectionMeta, FieldMeta, RecordRow } from '#shared/model'
import type { RecordBatch, RecordSelection } from '#shared/record-batch'
import { workspaceViewport } from '~/composables/useWorkspaceViewport'
import { editableTableCell } from '~/utils/collectionColumns'
import { recordCount } from '~/utils/tableTotals'

const props = defineProps<{
  selection: ReturnType<typeof useRecordSelection>
  collection: CollectionMeta
  catalog: Catalog
  fields: FieldMeta[]
  titleId?: string
  timeZone: string
  currency: string
  blocked: boolean
  loadRecord: (id: string, signal: AbortSignal) => Promise<RecordRow | undefined>
  refreshCatalog: () => Promise<void>
}>()
const emit = defineEmits<{ done: [], copy: [row: RecordRow] }>()
const { selected, checking, error: selectionError, clear, reconcile } = props.selection
const { wide, size } = inject(workspaceViewport)!
const api = useNoteApi()
const field = shallowRef<FieldMeta>()
const editor = ref(false)
const removing = ref(false)
const busy = ref(false)
const failure = ref('')
const confirmation = shallowRef<RecordSelection>()
const count = computed(() => selected.value.size)
const disabled = computed(() => !count.value || busy.value || checking.value || props.blocked || !!selectionError.value)
const records = computed(() => [...selected.value.values()].map(({ id, version }) => ({ id, expectedVersion: version })))
const editable = computed(() => {
  const rows = [...selected.value.values()]
  return props.fields.filter(item => rows.every(row => editableTableCell(row, item, props.collection.id, props.titleId)))
})
const currency = computed(() => {
  const values = new Set<string>()
  if (field.value?.type === 'money') {
    for (const row of selected.value.values()) {
      const value = row[field.value.id]
      if (value && typeof value === 'object' && 'currency' in value) values.add(value.currency)
    }
  }
  return values.size === 1 ? [...values][0]! : props.currency
})
const question = computed(() => {
  const total = confirmation.value?.total
  const form = total && new Intl.PluralRules('ru').select(total)
  const rows = total ? ` и ${total} ${form === 'one' ? 'строку' : form === 'few' ? 'строки' : 'строк'} внутри` : ''
  return `Удалить ${recordCount(count.value)}${rows}?`
})
const panel = computed(() => wide.value
  ? { content: 'w-72 max-h-(--reka-popover-content-available-height) overflow-auto rounded-xl p-1.5 overscroll-contain shadow-lg' }
  : { content: 'h-auto max-h-[76dvh] rounded-t-[18px] px-3 pt-3 pb-[max(16px,env(safe-area-inset-bottom))]', overlay: 'bg-black/25' })
const content = computed(() => ({
  side: 'top' as const, align: 'center' as const, sideOffset: 8,
  style: !wide.value && size.value ? {
    bottom: `calc(100dvh - ${size.value.top} - ${size.value.height})`, maxHeight: size.value.height,
  } : undefined,
}))
const lifetime = new AbortController()
let pending: { key: string, clientId: string } | undefined
let schemaVersion: number

function edit(open: boolean) {
  if (busy.value) return
  editor.value = open
  field.value = undefined
  schemaVersion = props.catalog.schemaVersion
  failure.value = ''
}

async function copy() {
  const [record] = records.value
  if (disabled.value || count.value !== 1 || !record) return
  busy.value = true
  failure.value = ''
  try {
    const row = await props.loadRecord(record.id, lifetime.signal)
    if (row && count.value === 1 && selected.value.has(row.id)) emit('copy', row)
  }
  catch (error) {
    if (!lifetime.signal.aborted) failure.value = recordErrorText(error)
  }
  finally { busy.value = false }
}

async function readConfirmation() {
  confirmation.value = undefined
  const result = await api<RecordSelection>('/records/selection', {
    method: 'POST', signal: lifetime.signal, body: { collectionId: props.collection.id, recordIds: [...selected.value.keys()] },
  })
  if (result.records.length !== count.value || result.records.some(row => selected.value.get(row.id)?.version !== row.version)) {
    throw new Error('Выбранные записи изменились. Проверьте их и выберите заново.')
  }
  confirmation.value = result
}

async function ask() {
  if (disabled.value) return
  schemaVersion = props.catalog.schemaVersion
  busy.value = true
  failure.value = ''
  try {
    await readConfirmation()
    removing.value = true
  }
  catch (error) {
    if (!lifetime.signal.aborted) failure.value = recordErrorText(error)
  }
  finally { busy.value = false }
}

async function save(batch: RecordBatch) {
  if (disabled.value) return
  const key = JSON.stringify([schemaVersion, batch])
  if (pending?.key !== key) pending = { key, clientId: newClientId() }
  busy.value = true
  failure.value = ''
  try {
    await api('/records/batch', {
      method: 'POST', body: { clientId: pending.clientId, batch, expectedSchemaVersion: schemaVersion },
    })
    if (lifetime.signal.aborted) return
    if ('newOption' in batch) void props.refreshCatalog()
    emit('done')
    clear()
  }
  catch (error) {
    if (lifetime.signal.aborted) return
    failure.value = error instanceof RequestError ? error.message : 'Нет ответа сервера. Повторите сохранение.'
    if (error instanceof RequestError && error.code === 'CONFLICT') {
      if (batch.op === 'delete') {
        try { await readConfirmation() }
        catch (failureReason) { failure.value = recordErrorText(failureReason) }
      }
      void props.refreshCatalog()
    }
  }
  finally { busy.value = false }
}

function apply(value: { value: FieldValue } | { newOption: string }) {
  if (field.value) void save({ op: 'update', collectionId: props.collection.id, records: records.value, fieldId: field.value.id, ...value })
}

function remove() {
  if (confirmation.value) void save({ op: 'delete', collectionId: props.collection.id, records: records.value, revision: confirmation.value.revision })
}

function closeRemoval() {
  if (!busy.value) {
    removing.value = false
    failure.value = ''
  }
}

function escape(event: KeyboardEvent) {
  if (event.key !== 'Escape' || event.defaultPrevented || busy.value || editor.value || removing.value) return
  if (document.querySelector('[role="dialog"], [role="menu"], [data-testid="table-cell-editor"]')) return
  clear()
}

watch(selected, () => {
  if (busy.value) return
  edit(false)
  closeRemoval()
})
onMounted(() => window.addEventListener('keydown', escape, { signal: lifetime.signal }))
onScopeDispose(() => lifetime.abort())
</script>

<template>
  <div class="mx-auto w-fit max-w-full px-2 pt-1.5 pb-[max(12px,var(--workspace-bottom-inset))] text-sm">
    <div v-if="selectionError || (failure && !editor && !removing)" role="alert" class="mb-1 text-center text-error wrap-anywhere">
      {{ selectionError || failure }}
      <UButton v-if="selectionError" label="Повторить" variant="link" class="min-h-11" @click="reconcile" />
    </div>
    <div
      role="toolbar" aria-label="Выбранные записи"
      class="flex flex-wrap items-center justify-center rounded-2xl bg-default p-1 ps-3 shadow-lg ring ring-default sm:gap-1"
    >
      <span class="pe-2 font-medium tabular-nums" aria-live="polite"><span :class="{ 'sr-only': !wide }">Выбрано </span>{{ count }}</span>
      <component
        :is="wide ? UPopover : USlideover" :open="editor" :dismissible="!busy"
        v-bind="wide ? {} : { side: 'bottom', title: 'Изменить записи' }"
        :content="content" :ui="panel" @update:open="edit"
      >
        <UButton
          type="button" label="Изменить" color="neutral" variant="ghost" class="min-h-11 px-2"
          :disabled="disabled || !editable.length"
        />
        <template #content>
          <div class="min-h-0 overflow-y-auto overscroll-contain">
            <p class="px-2.5 py-1 text-sm text-muted wrap-anywhere">{{ field ? field.name + ', ' + recordCount(count) : 'Изменить у ' + count }}</p>
            <RecordBatchValue
              v-if="field" :field="field" :catalog="catalog" :time-zone="timeZone" :currency="currency" :busy="busy" @apply="apply"
            />
            <template v-else>
              <UButton
                v-for="item in editable" :key="item.id" type="button" :label="item.name" color="neutral" variant="ghost"
                block class="min-h-11 justify-start text-start wrap-anywhere" @click="field = item"
              />
            </template>
            <p v-if="failure" role="alert" class="p-2 text-sm text-error wrap-anywhere">{{ failure }}</p>
          </div>
        </template>
      </component>
      <UButton v-if="count === 1" type="button" label="Копия" color="neutral" variant="ghost" class="min-h-11 px-2" :disabled="disabled" @click="copy" />
      <UButton type="button" label="Удалить" color="error" variant="ghost" class="min-h-11 px-2" :disabled="disabled" @click="ask" />
      <UButton
        type="button" icon="i-lucide-x" aria-label="Снять выбор" title="Снять выбор" color="neutral" variant="ghost"
        class="size-11 justify-center" :disabled="busy" @click="clear"
      />
    </div>
  </div>
  <UModal
    :open="removing" :title="question" :close="false" :dismissible="!busy" :ui="{ content: 'max-w-sm', title: 'wrap-anywhere' }"
    @update:open="!$event && closeRemoval()"
  >
    <template #body>
      <p v-if="failure" role="alert" class="mb-3 text-sm text-error wrap-anywhere">{{ failure }}</p>
      <div class="flex justify-end gap-2">
        <UButton label="Отмена" type="button" color="neutral" variant="ghost" class="min-h-11" :disabled="busy" @click="closeRemoval" />
        <UButton label="Удалить" type="button" color="error" class="min-h-11" :loading="busy" :disabled="disabled || !confirmation" @click="remove" />
      </div>
    </template>
  </UModal>
</template>
