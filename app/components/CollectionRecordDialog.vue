<script lang="ts">
import type { Command } from '#shared/commands'
import type { Catalog, FieldMeta, RecordRow } from '#shared/model'
import type RecordParts from './RecordParts.vue'
import { beforeLeavingRecord } from '~/composables/usePlannerPages'
import { workspaceViewport } from '~/composables/useWorkspaceViewport'
import { recordChanged, recordChanges, recordEdit, type RecordEdit } from '~/utils/recordForm'
import type { PartLine } from '~/utils/recordParts'
import { recordErrorText } from '~/composables/useCollectionRows'
import { RequestError } from '~/composables/useNoteApi'

export type RecordDialogState = {
  row?: RecordRow
  catalog: Catalog
  fields: FieldMeta[]
  calculations: FieldMeta[]
  collectionId: string
  title: string
  opener: HTMLElement | null
}
</script>

<script setup lang="ts">
const props = defineProps<{
  collectionId: string
  timeZone: string
  currency: string
  addButton?: HTMLElement
  loadRecord: (id: string, signal: AbortSignal) => Promise<RecordRow | undefined>
}>()

const emit = defineEmits<{ changed: [], conflict: [] }>()
const api = useNoteApi()
const { wide, size } = inject(workspaceViewport)!
const guard = inject(beforeLeavingRecord)!
const dialog = defineModel<RecordDialogState>()
const confirming = ref<'delete' | 'discard'>()
const submitting = ref(false)
const submitError = ref('')
const edit = ref<RecordEdit>()
const recordForm = useTemplateRef('recordForm')
const parts = useTemplateRef<InstanceType<typeof RecordParts>>('parts')
const menuTrigger = useTemplateRef('menuTrigger')
const decision = useTemplateRef('decision')
const fieldsDirty = computed(() => !!edit.value && recordChanged(edit.value))
const dirty = computed(() => fieldsDirty.value || !!parts.value?.dirty)
const showSave = computed(() => !!dialog.value && (!dialog.value.row || fieldsDirty.value))
const busy = computed(() => submitting.value || !!parts.value?.adding)
const hasParts = computed(() => dialog.value?.catalog.fields.some(f => f.inside && f.targetCollectionId === props.collectionId))
const formKey = computed(() => [dialog.value?.catalog.schemaVersion, dialog.value?.row?.id, dialog.value?.row?.version].join('-'))
const rowCount = computed(() => {
  const total = parts.value?.total ?? 0
  const form = new Intl.PluralRules('ru').select(total)
  return total + (form === 'one' ? ' строка' : form === 'few' ? ' строки' : ' строк')
})
let retry: { fingerprint: string, clientId: string } | undefined
const lifetime = new AbortController()
let previousFocus: HTMLElement | null = null
let opener: HTMLElement | null = null

// Перечитывание вычисляемых полей после правки строки не меняет версию самой записи.
watch(formKey, () => {
  const opened = dialog.value
  if (!opened) return
  opener = opened.opener
  edit.value = recordEdit(opened.fields, opened.row, props.timeZone, props.currency)
  retry = undefined
  confirming.value = undefined
  submitError.value = ''
}, { immediate: true, flush: 'sync' })

watch(() => props.collectionId, (collectionId) => {
  if (dialog.value?.collectionId !== collectionId) closeDialog()
})

// Когда открывается клавиатура или появляется кнопка сохранения, нижнее поле
// может оказаться за краем уже уменьшившейся области прокрутки.
watch([size, showSave], () => {
  const field = document.activeElement
  if (size.value && field?.closest('.record-dialog')) field.scrollIntoView({ block: 'nearest' })
}, { flush: 'post' })

async function ask(action: 'delete' | 'discard') {
  previousFocus = action === 'discard' && document.activeElement instanceof HTMLElement ? document.activeElement : null
  confirming.value = action
  submitError.value = ''
  await nextTick()
  decision.value?.$el.focus()
}

async function cancelConfirmation() {
  confirming.value = undefined
  submitError.value = ''
  await nextTick()
  if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true })
  else menuTrigger.value?.$el.focus()
}

function closeDialog(open = false) {
  if (open || busy.value) return
  if (confirming.value) return void cancelConfirmation()
  if (dirty.value) return void ask('discard')
  dialog.value = undefined
}

function canLeave() {
  if (!dialog.value) return true
  if (busy.value) return false
  if (!dirty.value) return true
  void ask('discard')
  return false
}

function warn(event: BeforeUnloadEvent) {
  if (!dialog.value || !dirty.value) return
  event.preventDefault()
  event.returnValue = true
}

function restoreFocus(event: Event) {
  if (lifetime.signal.aborted) return
  const target = opener?.isConnected ? opener : props.addButton
  if (!(target instanceof HTMLElement)) return
  event.preventDefault()
  target.focus()
}

const content = computed(() => ({
  onCloseAutoFocus: restoreFocus,
  style: wide.value ? undefined : size.value ?? { top: '0px', height: '100dvh' },
}))

function conflict() {
  submitError.value = 'Запись или строки внутри неё изменились. Откройте запись заново.'
}

function refresh(latest: RecordDialogState) {
  const opened = dialog.value
  if (!opened || busy.value) return
  const changed = latest.row?.version !== opened.row?.version || latest.catalog.schemaVersion !== opened.catalog.schemaVersion
  if (dirty.value || confirming.value) {
    if (changed) return conflict()
  }
  else {
    dialog.value = latest
  }
  if (!changed) void parts.value?.refresh()
}

function refreshError(message: string) {
  submitError.value = message
}

type Step = { command: Command, line?: PartLine }
async function mutate(steps: Step[], action: 'record' | 'line' | 'delete' = 'record') {
  const deleting = action === 'delete'
  const opened = dialog.value
  if (!opened || busy.value || !steps.length) return false
  submitting.value = true
  submitError.value = ''
  const commands = steps.map(({ command }) => opened.row && steps.length === 1 && command.op === 'createRecord'
    ? { ...command, ref: 'line' }
    : command)
  const fingerprint = JSON.stringify(commands)
  if (retry?.fingerprint !== fingerprint) retry = { fingerprint, clientId: newClientId() }
  try {
    const result = await api<{ refs: Record<string, string> }>('/plan', {
      method: 'POST',
      body: { clientId: retry.clientId, commands, expectedSchemaVersion: opened.catalog.schemaVersion, expectedParts: parts.value?.expected },
    })
    if (lifetime.signal.aborted) return false
    if (action === 'line' && opened.row) {
      // События своей вкладки пропускаются. Обновляем своды и состав до следующей правки.
      const latest = opened.calculations.length ? await props.loadRecord(opened.row.id, lifetime.signal) : opened.row
      if (lifetime.signal.aborted || !latest) return false
      if (latest.version !== opened.row.version) {
        conflict()
        return false
      }
      const step = steps[0]!
      const key = step.command.op === 'deleteRecord' ? undefined : result.refs.line ?? step.line?.key
      if (!await parts.value?.saved(key)) return false
      if (latest !== opened.row) dialog.value = { ...opened, row: latest }
    }
    else {
      if (deleting) opener = null
      dialog.value = undefined
    }
    retry = undefined
    emit('changed')
    return true
  }
  catch (error) {
    if (lifetime.signal.aborted) return false
    submitting.value = false
    const details = error instanceof RequestError ? error.details : undefined
    const fieldId = details?.fieldId ?? details?.field
    const step = details?.index === undefined
      ? steps.find(({ line }) => line?.table.fields.some(field => field.id === fieldId))
      : steps[details.index]
    const message = recordErrorText(error)
    if (error instanceof RequestError && error.code === 'CONFLICT') {
      conflict()
      emit('conflict')
    }
    else if (step?.line && step.command.op !== 'deleteRecord') {
      await parts.value?.showError(step.line, fieldId, message)
    }
    else if (!deleting && fieldId && opened.fields.some(field => field.id === fieldId)) {
      await recordForm.value?.showFieldError(fieldId, message)
    }
    else submitError.value = error instanceof RequestError ? message : 'Нет ответа сервера. Повторите сохранение.'
    return false
  }
  finally { submitting.value = false }
}

function saveLine(step: Step) {
  return mutate([step], 'line')
}

async function save() {
  const opened = dialog.value
  if (!opened || !edit.value || busy.value || confirming.value === 'delete') return
  if (confirming.value === 'discard') {
    confirming.value = undefined
    await nextTick()
  }
  const { row, collectionId } = opened
  const { values, errors } = recordChanges(opened.fields, edit.value, props.timeZone)
  const error = errors[0]
  if (error) return void recordForm.value?.showFieldError(error.name, error.message)
  const lines = parts.value?.changes(row?.id ?? '$parent')
  if (parts.value && !lines) return
  const steps: Step[] = []
  if (!row) steps.push({ command: { op: 'createRecord', collectionId, values, ...(lines?.length && { ref: 'parent' }) } })
  else if (Object.keys(values).length) {
    steps.push({ command: { op: 'updateRecord', collectionId, recordId: row.id, values, expectedVersion: row.version } })
  }
  void mutate([...steps, ...lines ?? []])
}

function deleteRecord() {
  const deleting = dialog.value
  if (!deleting?.row || (hasParts.value && !parts.value?.expected)) return
  const { row, collectionId } = deleting
  void mutate([{ command: { op: 'deleteRecord', collectionId, recordId: row.id, expectedVersion: row.version } }], 'delete')
}

onMounted(() => {
  guard.value = canLeave
  window.addEventListener('beforeunload', warn)
})
onScopeDispose(() => {
  lifetime.abort()
  if (guard.value === canLeave) guard.value = undefined
  window.removeEventListener('beforeunload', warn)
})

defineExpose({ refresh, refreshError })
</script>

<template>
  <UModal
    :open="dialog !== undefined"
    :fullscreen="!wide"
    :description="dialog?.row ? dialog.title : undefined"
    :dismissible="!busy"
    :close="{ disabled: busy }"
    :content="content"
    :ui="{
      content: ['record-dialog overflow-hidden shadow-none ring-0 divide-none', wide ? 'max-w-[500px] rounded-[14px]' : 'rounded-none'],
      header: 'min-h-0 shrink-0 gap-0 pt-3.5 pe-3 pb-1 ps-[18px] sm:pe-3 sm:ps-6',
      wrapper: 'min-w-0 flex-1', title: 'line-clamp-2 text-[19px] wrap-anywhere',
      description: confirming === 'delete' ? 'wrap-anywhere' : 'sr-only',
      body: 'min-h-0 overscroll-contain px-[18px] pt-0 pb-5 sm:px-6 sm:pt-0 sm:pb-5',
      footer: 'shrink-0 justify-end px-[18px] pt-2.5 pb-[max(18px,env(safe-area-inset-bottom))]',
      close: 'static size-11 shrink-0 justify-center',
    }"
    @update:open="closeDialog"
  >
    <template #title>
      <template v-if="confirming === 'delete'">Удалить запись</template>
      <template v-else-if="dialog?.row">
        <span class="sr-only">Изменить запись</span>
        <span aria-hidden="true">{{ dialog.title }}</span>
      </template>
      <template v-else>Добавить запись</template>
    </template>
    <template v-if="confirming === 'delete'" #description>
      <span class="line-clamp-3">Удалить «{{ dialog?.title }}»?</span>
      <span v-if="hasParts">Внутри {{ rowCount }}.</span>
    </template>
    <template v-if="dialog?.row && confirming !== 'delete'" #actions>
      <UDropdownMenu
        :items="[{ label: 'Удалить запись', color: 'error', disabled: hasParts && !parts?.ready, onSelect: () => ask('delete') }]"
        :content="{ align: 'end', onCloseAutoFocus: event => { if (confirming) event.preventDefault() } }"
        :ui="{ item: 'min-h-11' }"
      >
        <UButton
          ref="menuTrigger" icon="i-lucide-ellipsis" aria-label="Действия с записью" color="neutral" variant="ghost"
          class="size-11 shrink-0 justify-center" :disabled="busy || !!confirming"
        />
      </UDropdownMenu>
    </template>
    <template #body>
      <UAlert v-if="submitError" class="sticky top-0 z-10 my-3" color="error" variant="soft" :description="submitError" icon="i-lucide-circle-alert" />
      <div v-if="dialog && edit" v-show="confirming !== 'delete'" :key="formKey" :inert="!!confirming" class="text-[15px] leading-6">
        <RecordParts
          v-if="hasParts" ref="parts" :collection-id="dialog.collectionId" :catalog="dialog.catalog"
          :row="dialog.row" :time-zone="timeZone" :currency="currency" :disabled="submitting"
          :locked="dirty || !!confirming || submitting" :save-line="saveLine" @conflict="conflict"
        />
        <RecordForm
          ref="recordForm" :edit="edit" :catalog="dialog.catalog" :fields="dialog.fields" :row="dialog.row"
          :time-zone="timeZone" :currency="currency" :disabled="submitting" @submit="save"
        />
        <RecordCalculations
          v-if="dialog.row && dialog.calculations.length"
          :catalog="dialog.catalog" :fields="dialog.calculations" :row="dialog.row" :time-zone="timeZone"
        />
      </div>
    </template>
    <template v-if="confirming || showSave" #footer>
      <template v-if="confirming === 'delete'">
        <UButton ref="decision" label="Отмена" variant="ghost" color="neutral" :disabled="busy" class="min-h-11" @click="cancelConfirmation" />
        <UButton label="Удалить" color="error" :loading="submitting" class="min-h-11" @click="deleteRecord" />
      </template>
      <div v-else-if="confirming === 'discard'" class="flex w-full flex-wrap items-center justify-end gap-1.5 text-[15px]">
        <span role="alert" class="basis-full">{{ fieldsDirty || !dialog?.row ? 'Изменения не сохранены' : 'Строка не сохранена' }}</span>
        <UButton label="Не сохранять" color="error" variant="ghost" class="min-h-11 px-3 text-[15px]" @click="dialog = undefined" />
        <UButton ref="decision" label="Сохранить" class="min-h-11 px-4.5 text-[15px]" @click="save" />
      </div>
      <UButton
        v-else label="Сохранить" color="primary" :loading="submitting" :disabled="parts?.adding" :block="!wide"
        class="min-h-11 px-4.5 text-[15px]" @click="save"
      />
    </template>
  </UModal>
</template>
