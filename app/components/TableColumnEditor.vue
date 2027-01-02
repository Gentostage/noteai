<script setup lang="ts">
import type { FieldType } from '#shared/fields'
import type { FieldMeta } from '#shared/model'
import { tableColumnMaxWidth, tableColumnMinWidth } from '#shared/table-columns'
import { useColumnEditor } from '~/composables/useColumnEditor'
import type { useTableColumns } from '~/composables/useTableColumns'
import TableColumnConversion from './TableColumnConversion.vue'
import TableColumnFormula from './TableColumnFormula.vue'
import TableColumnInside from './TableColumnInside.vue'
import TableColumnOptions from './TableColumnOptions.vue'
import TableColumnRoles from './TableColumnRoles.vue'
import TableColumnType from './TableColumnType.vue'

const props = defineProps<{
  columns: ReturnType<typeof useTableColumns>
  desktop: boolean
  field?: FieldMeta
}>()
const emit = defineEmits<{ done: [fieldId?: string] }>()
const nameInput = useTemplateRef<HTMLInputElement>('nameControl')
const widthInput = useTemplateRef<HTMLInputElement>('widthControl')
const archiveButton = useTemplateRef<HTMLButtonElement>('archiveControl')
const cancelArchiveButton = useTemplateRef<HTMLButtonElement>('cancelArchiveControl')
const confirming = ref(false)
const conversion = shallowRef<{ field: FieldMeta, type: FieldType, opener: HTMLSelectElement }>()
const conversionBlocked = ref(false)
const { busy, catalog } = props.columns
const {
  initial, collection, editable, kind, name, unit, target, required, width, initialWidth, targets, options,
  roles, controls, inside, canInside, insideGroups, insideOrders, insideBlockedBy, formula, formulaChanged,
  canSubmit, dirty, submit, archiveCheck, checkFailed, checkArchive, archive,
} = useColumnEditor(props.columns, () => props.desktop, fieldId => emit('done', fieldId), props.field)

const id = useId()
function focus() {
  const input = nameInput.value ?? widthInput.value
  input?.focus({ preventScroll: true })
}

function askArchive() {
  confirming.value = true
  props.columns.clearError()
  void nextTick(() => cancelArchiveButton.value?.focus())
}

function cancelArchive() {
  confirming.value = false
  props.columns.clearError()
  void nextTick(() => archiveButton.value?.focus())
}

function changeType(type: FieldType, opener: HTMLSelectElement) {
  if (!props.field || busy.value) return
  if (dirty.value) {
    conversionBlocked.value = true
    return
  }
  props.columns.clearError()
  conversion.value = { field: props.field, type, opener }
}

function closeConversion(saved: boolean) {
  const opener = conversion.value?.opener
  conversion.value = undefined
  if (saved) props.columns.settings(undefined)
  else if (opener?.isConnected) opener.focus({ preventScroll: true })
}

watch(dirty, (value) => { if (!value) conversionBlocked.value = false })
defineExpose({ focus })
</script>

<template>
  <div v-if="confirming" @keydown.esc.stop.prevent="!busy && cancelArchive()">
    <p class="wrap-anywhere">Убрать «{{ field?.name }}» в архив? Данные сохранятся.</p>
    <p v-if="initial.titleId === field?.id" class="mt-2">Записи будут называться по другому столбцу.</p>
    <div class="mt-4 flex flex-wrap justify-end gap-2">
      <button
        ref="cancelArchiveControl" type="button" class="min-h-11 rounded-md px-3 outline-primary hover:bg-elevated"
        :disabled="busy" @click="cancelArchive"
      >Отмена</button>
      <UButton label="Убрать в архив" color="error" class="min-h-11" :loading="busy" @click="archive" />
    </div>
  </div>
  <form v-show="!confirming" class="space-y-3" @submit.prevent="submit">
    <div v-if="editable">
      <label :for="`${id}-name`" class="sr-only">Название</label>
      <input
        :id="`${id}-name`" ref="nameControl" v-model="name" placeholder="Название" autocomplete="off" maxlength="200" required
        class="h-11 w-full rounded-lg border border-default bg-default px-3 text-base outline-primary"
        :readonly="busy"
      >
    </div>
    <p v-else-if="field" class="wrap-anywhere">{{ field.name }}</p>
    <template v-if="editable">
      <TableColumnType
        v-model="kind" v-model:unit="unit" v-model:target="target"
        :readonly="!!field" :disabled="busy" :targets="targets" @convert="changeType"
      />
      <p v-if="conversionBlocked" role="status" class="text-sm text-muted">Сначала сохраните остальные изменения столбца.</p>
      <TableColumnFormula
        v-if="kind === 'formula'" v-model="formula" v-model:changed="formulaChanged"
        :catalog="catalog" :section-id="collection.sectionId" :collection-id="collection.id" :field="field" :disabled="busy"
      />
      <label v-else class="flex min-h-11 items-center justify-between border-b border-default">
        Обязательный
        <input v-model="required" type="checkbox" class="me-1 size-4 min-h-0! min-w-0! accent-primary" :disabled="busy">
      </label>
      <TableColumnRoles v-model="roles" :controls="controls" :disabled="busy" />
      <TableColumnInside
        v-if="canInside" v-model="inside" :groups="insideGroups" :orders="insideOrders"
        :blocked-by="insideBlockedBy" :disabled="busy"
      />
    </template>
    <label v-if="desktop" class="flex min-h-11 items-center justify-between gap-2 border-b border-default">
      Ширина, px
      <input
        ref="widthControl" v-model="width" type="number" inputmode="numeric" step="1"
        :min="tableColumnMinWidth" :max="tableColumnMaxWidth" :required="initialWidth !== undefined" placeholder="Авто"
        class="h-10 w-24 rounded-md px-3 text-end text-base outline-primary" :readonly="busy"
      >
    </label>
    <TableColumnOptions v-if="editable && kind === 'choice'" v-model="options" :disabled="busy" />
    <p v-if="archiveCheck?.reason" role="status" class="text-sm text-muted wrap-anywhere">{{ archiveCheck.reason }}</p>
    <div v-if="checkFailed" role="alert" class="text-sm text-muted">
      Не удалось проверить, можно ли убрать столбец.
      <UButton label="Повторить" type="button" variant="link" class="min-h-11" @click="checkArchive" />
    </div>
    <div class="flex min-h-11 flex-wrap items-center justify-end gap-2">
      <button
        v-if="archiveCheck && !archiveCheck.reason" ref="archiveControl" type="button" :disabled="busy"
        class="me-auto min-h-11 rounded-md text-error outline-primary hover:underline" @click="askArchive"
      >Убрать в архив</button>
      <UButton type="submit" :label="field ? 'Сохранить' : 'Создать'" class="min-h-11" :loading="busy" :disabled="!canSubmit" />
    </div>
  </form>
  <TableColumnConversion
    v-if="conversion" :columns="columns" :field="conversion.field" :type="conversion.type" @closed="closeConversion"
  />
</template>
