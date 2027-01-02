<script lang="ts">
import type { Command } from '#shared/commands'
import type { FileInfo } from '#shared/files'
import type { Catalog, FieldMeta, RecordRow } from '#shared/model'
import type RecordFiles from './RecordFiles.vue'
import type RecordParts from './RecordParts.vue'
import { beforeLeavingRecord } from '~/composables/usePlannerPages'
import { workspaceViewport } from '~/composables/useWorkspaceViewport'
import { recordChanged, recordChanges, recordCopyEdit, recordEdit, type RecordEdit } from '~/utils/recordForm'
import type { PartLine } from '~/utils/recordParts'
import { recordErrorText } from '~/composables/useCollectionRows'
import { RequestError } from '~/composables/useNoteApi'

export type RecordDialogState = {
  row?: RecordRow
  copy?: RecordRow
  files?: FileInfo[]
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
const confirming = ref<'delete' | 'discard' | 'copy'>()
const submitting = ref(false)
const submitError = ref('')
const edit = ref<RecordEdit>()
const copyTime = shallowRef<Date>()
const copy = computed(() => dialog.value?.copy && copyTime.value ? { row: dialog.value.copy, now: copyTime.value } : undefined)
const recordForm = useTemplateRef('recordForm')
const parts = useTemplateRef<InstanceType<typeof RecordParts>>('parts')
const recordFiles = useTemplateRef<InstanceType<typeof RecordFiles>>('recordFiles')
const menuTrigger = useTemplateRef('menuTrigger')
const decision = useTemplateRef('decision')
const copyTitle = useTemplateRef('copyTitle')
const fieldsDirty = computed(() => !!edit.value && recordChanged(edit.value))
const recordDirty = computed(() => fieldsDirty.value || !!recordFiles.value?.dirty || !!dialog.value?.copy)
const dirty = computed(() => recordDirty.value || !!parts.value?.dirty)
const showSave = computed(() => !!dialog.value && (!dialog.value.row || recordDirty.value))
const busy = computed(() => submitting.value || !!parts.value?.adding)
const hasParts = computed(() => dialog.value?.catalog.fields.some(f => f.inside && f.targetCollectionId === props.collectionId))
const saveBlocked = computed(() => busy.value || recordFiles.value?.pending || (dialog.value?.copy && hasParts.value && !parts.value?.ready))
const collection = computed(() => dialog.value?.catalog.collections.find(item => item.id === props.collectionId))
const formKey = computed(() => {
  const opened = dialog.value
  return [opened?.catalog.schemaVersion, opened?.row?.id, opened?.row?.version, opened?.copy?.id, opened?.copy?.version].join('-')
})
const rowCount = computed(() => {
  const total = parts.value?.total ?? 0
  const form = new Intl.PluralRules('ru').select(total)
  return total + (form === 'one' ? ' строка' : form === 'few' ? ' строки' : ' строк')
})
const retries = new Map<string, string>()
const lifetime = new AbortController()
let previousFocus: HTMLElement | null = null
let opener: HTMLElement | null = null

// Перечитывание вычисляемых полей после правки строки не меняет версию самой записи.
watch(formKey, () => {
  const opened = dialog.value
  if (!opened) return
  opener = opened.opener
  const now = opened.copy ? new Date() : undefined
  copyTime.value = now
  edit.value = opened.copy && now
    ? recordCopyEdit(opened.fields, opened.copy, props.timeZone, props.currency, now, collection.value?.event?.dateFieldId)
    : recordEdit(opened.fields, opened.row, props.timeZone, props.currency)
  retries.clear()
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

async function ask(action: 'delete' | 'discard' | 'copy') {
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
  if (!opened || opened.copy || busy.value) return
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
  if (dialog.value && !dialog.value.copy) submitError.value = message
}

function requestCopy() {
  if (!dialog.value?.row || busy.value || confirming.value) return
  if (dirty.value) return ask('copy')
  return openCopy()
}

async function openCopy() {
  const opened = dialog.value
  if (!opened?.row || busy.value) return
  dialog.value = { ...opened, copy: opened.row, row: undefined, files: undefined }
  await nextTick()
  copyTitle.value?.focus({ preventScroll: true })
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
  const expectedParts = parts.value?.expected
  const fingerprint = JSON.stringify({ commands, expectedParts })
  const clientId = retries.get(fingerprint) ?? newClientId()
  retries.set(fingerprint, clientId)
  try {
    const result = await api<{ refs: Record<string, string> }>('/plan', {
      method: 'POST',
      body: { clientId, commands, expectedSchemaVersion: opened.catalog.schemaVersion, expectedParts },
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
    retries.delete(fingerprint)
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
  if (!opened || !edit.value || saveBlocked.value || (confirming.value && confirming.value !== 'discard')) return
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
  const fileIds = recordFiles.value?.fileIds
  const steps: Step[] = []
  if (!row) {
    const flag = collection.value?.excludeFromTotalsFieldId
    const excluded = flag && !opened.fields.some(field => field.id === flag) ? opened.copy?.[flag] : undefined
    steps.push({ command: {
      op: 'createRecord', collectionId, values, fileIds, ...(lines?.length && { ref: 'parent' }),
      ...(typeof excluded === 'boolean' && { excludeFromTotals: excluded }),
    } })
  }
  else if (Object.keys(values).length || fileIds !== undefined) {
    steps.push({ command: { op: 'updateRecord', collectionId, recordId: row.id, values, fileIds, expectedVersion: row.version } })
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
      <span v-else-if="dialog?.copy" ref="copyTitle" tabindex="-1">Копия записи</span>
      <template v-else>Добавить запись</template>
    </template>
    <template v-if="confirming === 'delete'" #description>
      <span class="line-clamp-3">Удалить «{{ dialog?.title }}»?</span>
      <span v-if="hasParts">Внутри {{ rowCount }}.</span>
    </template>
    <template v-if="dialog?.row && confirming !== 'delete'" #actions>
      <UDropdownMenu
        :items="[
          { label: 'Сделать копию', onSelect: requestCopy },
          { label: 'Удалить запись', color: 'error', disabled: hasParts && !parts?.ready, onSelect: () => ask('delete') },
        ]"
        :content="{ align: 'end', onCloseAutoFocus: event => { if (confirming || dialog?.copy) event.preventDefault() } }"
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
          :row="dialog.row" :copy="copy" :time-zone="timeZone" :currency="currency" :disabled="submitting"
          :locked="dirty || !!confirming || submitting" :save-line="saveLine" @conflict="conflict"
        />
        <RecordForm
          ref="recordForm" :edit="edit" :catalog="dialog.catalog" :fields="dialog.fields" :row="dialog.row ?? dialog.copy"
          :time-zone="timeZone" :currency="currency" :disabled="submitting" @submit="save"
        />
        <RecordCalculations
          v-if="dialog.row && dialog.calculations.length"
          :catalog="dialog.catalog" :fields="dialog.calculations" :row="dialog.row" :time-zone="timeZone"
        />
        <RecordFiles ref="recordFiles" :files="dialog.files" :mobile="!wide" :disabled="submitting" />
      </div>
    </template>
    <template v-if="confirming || showSave" #footer>
      <template v-if="confirming === 'delete'">
        <UButton ref="decision" label="Отмена" variant="ghost" color="neutral" :disabled="busy" class="min-h-11" @click="cancelConfirmation" />
        <UButton label="Удалить" color="error" :loading="submitting" class="min-h-11" @click="deleteRecord" />
      </template>
      <div v-else-if="confirming === 'copy'" class="flex w-full flex-wrap items-center justify-end gap-1.5 text-[15px]">
        <span role="alert" class="basis-full">Изменения не сохранены</span>
        <UButton ref="decision" label="Отмена" color="neutral" variant="ghost" class="min-h-11" @click="cancelConfirmation" />
        <UButton label="Не сохранять и сделать копию" color="error" variant="ghost" class="min-h-11" @click="openCopy" />
      </div>
      <div v-else-if="confirming === 'discard'" class="flex w-full flex-wrap items-center justify-end gap-1.5 text-[15px]">
        <span role="alert" class="basis-full">{{ recordDirty || !dialog?.row ? 'Изменения не сохранены' : 'Строка не сохранена' }}</span>
        <UButton label="Не сохранять" color="error" variant="ghost" class="min-h-11 px-3 text-[15px]" @click="dialog = undefined" />
        <UButton ref="decision" label="Сохранить" :disabled="saveBlocked" class="min-h-11 px-4.5 text-[15px]" @click="save" />
      </div>
      <UButton
        v-else label="Сохранить" color="primary" :loading="submitting" :disabled="saveBlocked" :block="!wide"
        class="min-h-11 px-4.5 text-[15px]" @click="save"
      />
    </template>
  </UModal>
</template>
