<script lang="ts">
import type { Command } from '#shared/commands'
import type { FieldValue } from '#shared/fields'
import type { Catalog, FieldMeta, RecordRow } from '#shared/model'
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
  formId: string
  timeZone: string
  currency: string
  addButton?: HTMLElement
}>()

const emit = defineEmits<{ changed: [], conflict: [] }>()
const api = useNoteApi()

const dialog = defineModel<RecordDialogState>()
const confirming = ref(false)
const submitting = ref(false)
const submitError = ref('')
const recordForm = useTemplateRef('recordForm')
const deleteTrigger = useTemplateRef('deleteTrigger')
const cancelDelete = useTemplateRef('cancelDelete')
let retry: { fingerprint: string, clientId: string } | undefined
let disposed = false
let opener: HTMLElement | null = null

watch(dialog, (opened) => {
  if (!opened) return
  opener = opened.opener
  retry = undefined
  confirming.value = false
  submitError.value = ''
}, { immediate: true, flush: 'sync' })

watch(() => props.collectionId, (collectionId) => {
  if (dialog.value?.collectionId !== collectionId) closeDialog()
})

function closeDialog(open = false) {
  if (!open && !submitting.value) dialog.value = undefined
}

function restoreFocus(event: Event) {
  if (disposed) return
  const target = opener?.isConnected ? opener : props.addButton
  if (!(target instanceof HTMLElement)) return
  event.preventDefault()
  target.focus()
}

async function confirmRemove() {
  confirming.value = true
  submitError.value = ''
  await nextTick()
  cancelDelete.value?.$el?.focus()
}

async function cancelRemove() {
  confirming.value = false
  submitError.value = ''
  await nextTick()
  deleteTrigger.value?.$el?.focus()
}

async function mutate(command: Command) {
  const opened = dialog.value
  if (!opened || submitting.value) return
  submitting.value = true
  submitError.value = ''
  const fingerprint = JSON.stringify(command)
  if (retry?.fingerprint !== fingerprint) {
    retry = { fingerprint, clientId: newClientId() }
  }
  try {
    await api('/plan', {
      method: 'POST',
      body: { clientId: retry.clientId, commands: [command], expectedSchemaVersion: opened.catalog.schemaVersion },
    })
    if (disposed) return
    if (command.op === 'deleteRecord') opener = null
    dialog.value = undefined
    emit('changed')
  }
  catch (error) {
    if (disposed) return
    const fieldId = error instanceof RequestError && error.code === 'VALIDATION' && error.details?.fieldId
    if (fieldId && command.op !== 'deleteRecord' && recordForm.value && opened.fields.some(field => field.id === fieldId)) {
      recordForm.value.showFieldError(fieldId, recordErrorText(error))
    }
    else if (error instanceof RequestError && error.status === 409) {
      submitError.value = 'Данные изменились. Откройте запись снова.'
      emit('conflict')
    }
    else submitError.value = recordErrorText(error)
  }
  finally {
    submitting.value = false
  }
}

function save(values: Record<string, FieldValue>) {
  const editing = dialog.value
  if (!editing) return
  const { row, collectionId } = editing
  if (row && !Object.keys(values).length) return closeDialog()
  void mutate(row
    ? { op: 'updateRecord', collectionId, recordId: row.id, values, expectedVersion: row.version }
    : { op: 'createRecord', collectionId, values })
}

function remove() {
  const deleting = dialog.value
  if (!deleting?.row) return
  const { row, collectionId } = deleting
  void mutate({ op: 'deleteRecord', collectionId, recordId: row.id, expectedVersion: row.version })
}

onScopeDispose(() => { disposed = true })
</script>

<template>
  <UModal
    :open="dialog !== undefined"
    :title="confirming ? 'Удалить запись' : dialog?.row ? 'Изменить запись' : 'Добавить запись'"
    :description="confirming && dialog ? `Удалить «${dialog.title}»?` : undefined"
    :dismissible="!submitting"
    :close="!submitting"
    :content="{ onCloseAutoFocus: restoreFocus }"
    :ui="{ content: 'rounded-[14px] shadow-none ring-0 divide-none', header: 'min-h-14', footer: 'justify-end', close: 'size-11 justify-center' }"
    @update:open="closeDialog"
  >
    <template #body>
      <UAlert v-if="submitError" class="mb-4" color="error" variant="soft" :description="submitError" icon="i-lucide-circle-alert" />
      <RecordForm
        v-if="dialog"
        v-show="!confirming"
        ref="recordForm"
        :form-id="formId" :catalog="dialog.catalog" :fields="dialog.fields" :row="dialog.row"
        :time-zone="timeZone" :currency="currency" :disabled="submitting"
        @submit="save"
      />
      <RecordCalculations
        v-if="dialog?.row && dialog.calculations.length"
        v-show="!confirming"
        :key="dialog.row.id"
        :catalog="dialog.catalog" :fields="dialog.calculations" :row="dialog.row" :time-zone="timeZone"
      />
    </template>
    <template #footer>
      <template v-if="confirming">
        <UButton ref="cancelDelete" label="Отмена" variant="ghost" color="neutral" :disabled="submitting" class="min-h-11" @click="cancelRemove" />
        <UButton label="Удалить" color="error" :loading="submitting" class="min-h-11" @click="remove" />
      </template>
      <template v-else>
        <UButton
          v-if="dialog?.row"
          ref="deleteTrigger" label="Удалить запись" color="error" variant="ghost"
          :disabled="submitting" class="mr-auto min-h-11" @click="confirmRemove"
        />
        <UButton label="Сохранить" color="primary" type="submit" :form="formId" :loading="submitting" class="min-h-11" />
      </template>
    </template>
  </UModal>
</template>
