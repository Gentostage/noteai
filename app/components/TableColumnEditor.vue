<script setup lang="ts">
import { boardColorNames, boardColors, type BoardColor } from '#shared/boards'
import type { Plan } from '#shared/commands'
import type { FieldType } from '#shared/fields'
import type { Catalog, FieldMeta } from '#shared/model'
import { tableColumnMaxWidth, tableColumnMinWidth } from '#shared/table-columns'
import type { useTableColumns } from '~/composables/useTableColumns'

const props = defineProps<{
  columns: ReturnType<typeof useTableColumns>
  desktop: boolean
  field?: FieldMeta
}>()
const emit = defineEmits<{ done: [fieldId?: string] }>()
const nameInput = useTemplateRef<HTMLInputElement>('name')
const widthInput = useTemplateRef<HTMLInputElement>('width')
const optionList = useTemplateRef<HTMLElement>('options')
const archiveButton = useTemplateRef<HTMLButtonElement>('archive')
const cancelArchiveButton = useTemplateRef<HTMLButtonElement>('cancelArchive')
const types = [
  { value: 'text', label: 'Текст' },
  { value: 'decimal', label: 'Число' },
  { value: 'money', label: 'Деньги' },
  { value: 'date', label: 'Дата' },
  { value: 'boolean', label: 'Да или нет' },
  { value: 'choice', label: 'Список' },
  { value: 'link', label: 'Связь с таблицей' },
] as const
const field = props.field
const initial = props.columns.snapshot()
const initialWidth = initial.columns.find(column => column.fieldId === field?.id)?.width
const editable = !field || field.collectionId === props.columns.collection.value.id
const fieldType = field?.type === 'datetime' ? 'date' : field?.type === 'integer' ? 'decimal' : field?.type
const type = ref<FieldType>(fieldType ?? 'text')
const name = ref(field?.name ?? '')
const unit = ref('')
const withTime = ref(false)
const target = ref('')
const required = ref(field?.required ?? false)
const confirming = ref(false)
const api = useNoteApi()
const archiveCheck = shallowRef<{ reason?: string }>()
const checkFailed = ref(false)
const controller = new AbortController()
const width = ref(initialWidth === undefined ? '' : String(initialWidth))
const busy = props.columns.busy
const targets = computed(() => props.columns.catalog.value.collections
  .filter(collection => !collection.archived && collection.sectionId === props.columns.collection.value.sectionId))
const id = useId()
type Option = Catalog['options'][number]
type OptionDraft = { key: string, original?: Option, name: string, color?: BoardColor }
const options = ref<OptionDraft[]>(field?.type === 'choice'
  ? props.columns.catalog.value.options.filter(option => option.fieldId === field.id && !option.archived)
    .map(option => ({ key: option.id, original: option, name: option.name, color: option.color }))
  : [])
let nextOption = 0
const canSubmit = computed(() => (!editable || !!name.value.trim()) && options.value.every(option => !!option.name.trim())
  && (!!field || type.value !== 'link' || !!target.value))

function focus() {
  const input = nameInput.value ?? widthInput.value
  input?.focus({ preventScroll: true })
}

function addOption() {
  const taken = new Set(options.value.map(option => option.color))
  const color = boardColors.find(color => !taken.has(color)) ?? boardColors[0]
  options.value.push({ key: `new-${++nextOption}`, name: '', color })
  void nextTick(() => Array.from(optionList.value?.querySelectorAll<HTMLInputElement>('[data-new-option] input') ?? []).at(-1)?.focus())
}

async function create() {
  const { collectionId } = initial
  const fieldType = type.value === 'date' && withTime.value ? 'datetime' : type.value
  const plan: Plan = [{
    op: 'addField', collectionId, ref: 'column', name: name.value.trim(), type: fieldType,
    ...(fieldType === 'link' && { targetCollectionId: target.value }),
    ...(fieldType === 'decimal' && unit.value.trim() && { unit: unit.value.trim() }),
    ...((fieldType === 'decimal' || fieldType === 'money') && { aggregates: ['sum'] }),
  }]
  if (!initial.columns.length && !initial.configured) {
    plan.push({ op: 'setColumns', collectionId, columns: [{ fieldId: '$column' }], expectedVersion: initial.collectionVersion })
  }
  const result = await props.columns.submit(plan, initial)
  if (!result) return
  const created = props.columns.catalog.value.fields.find(field => field.id === result.refs.column)
  if (created?.type === 'choice') props.columns.settings(created)
  else emit('done', created?.id)
}

async function update(field: FieldMeta) {
  const plan: Plan = []
  if (editable) {
    let version = field.version
    if (!field.computed && required.value !== !!field.required) {
      plan.push({ op: 'setFieldRequired', fieldId: field.id, required: required.value, expectedVersion: version++ })
    }
    if (name.value.trim() !== field.name) plan.push({ op: 'renameField', fieldId: field.id, name: name.value.trim(), expectedVersion: version })
    for (const option of options.value) {
      const { original, color } = option
      const name = option.name.trim()
      if (!original) {
        plan.push({ op: 'addOption', fieldId: field.id, name, ...(color && { color }) })
        continue
      }
      let version = original.version
      if (color && color !== original.color) {
        plan.push({ op: 'setOptionColor', optionId: original.id, color, expectedVersion: version++ })
      }
      if (name !== original.name) plan.push({ op: 'renameOption', optionId: original.id, name, expectedVersion: version })
    }
  }
  const nextWidth = props.desktop && width.value ? Number(width.value) : undefined
  const next = nextWidth !== undefined && nextWidth !== initialWidth
    ? initial.columns.map(column => column.fieldId === field.id ? { ...column, width: nextWidth } : column)
    : initial.columns
  if ((!plan.length && next === initial.columns) || await props.columns.submit(plan, initial, next)) emit('done', field.id)
}

function submit() {
  if (busy.value || !canSubmit.value) return
  return field ? update(field) : create()
}

async function checkArchive() {
  if (!field || !editable) return
  checkFailed.value = false
  try {
    archiveCheck.value = await api<{ reason?: string }>('/fields/archive-check', {
      method: 'POST', body: { fieldId: field.id }, signal: controller.signal,
    })
  }
  catch {
    if (!controller.signal.aborted) checkFailed.value = true
  }
}

onMounted(checkArchive)
onScopeDispose(() => controller.abort())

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

async function archive() {
  if (!field || !editable || !archiveCheck.value || archiveCheck.value.reason) return
  const index = initial.columns.findIndex(column => column.fieldId === field.id)
  const neighbor = initial.columns[index + 1] ?? initial.columns[index - 1]
  const saved = await props.columns.submit(
    [{ op: 'archiveField', fieldId: field.id, expectedVersion: field.version }],
    initial, undefined, 'Столбец убран в архив',
  )
  if (saved) emit('done', neighbor?.fieldId)
}

function pickColor(option: OptionDraft, color: BoardColor, close: () => void) {
  option.color = color
  close()
}

defineExpose({ focus })
</script>

<template>
  <div v-if="confirming" @keydown.esc.stop.prevent="!busy && cancelArchive()">
    <p class="wrap-anywhere">Убрать «{{ field?.name }}» в архив? Данные сохранятся.</p>
    <p v-if="initial.titleId === field?.id" class="mt-2">Записи будут называться по другому столбцу.</p>
    <div class="mt-4 flex flex-wrap justify-end gap-2">
      <button
        ref="cancelArchive" type="button" class="min-h-11 rounded-md px-3 outline-primary hover:bg-elevated"
        :disabled="busy" @click="cancelArchive"
      >Отмена</button>
      <UButton label="Убрать в архив" color="error" class="min-h-11" :loading="busy" @click="archive" />
    </div>
  </div>
  <form v-show="!confirming" class="space-y-3" @submit.prevent="submit">
    <div v-if="editable">
      <label :for="`${id}-name`" class="sr-only">Название</label>
      <input
        :id="`${id}-name`" ref="name" v-model="name" placeholder="Название" autocomplete="off" maxlength="200" required
        class="h-11 w-full rounded-lg border border-default bg-default px-3 text-base outline-primary"
        :readonly="busy"
      >
    </div>
    <p v-else-if="field" class="wrap-anywhere">{{ field.name }}</p>
    <template v-if="!field">
      <div role="group" aria-label="Вид столбца" class="flex flex-wrap gap-1">
        <UButton
          v-for="item in types" :key="item.value" type="button" :label="item.label"
          :variant="type === item.value ? 'soft' : 'ghost'" :color="type === item.value ? 'primary' : 'neutral'"
          :aria-pressed="type === item.value" :disabled="busy" class="min-h-11" @click="type = item.value"
        />
      </div>
      <label v-if="type === 'decimal'" class="block">
        <span class="sr-only">Единица измерения</span>
        <input
          v-model="unit" maxlength="64" placeholder="Единица измерения" :readonly="busy"
          class="h-11 w-full rounded-lg border border-default bg-default px-3 text-base outline-primary"
        >
      </label>
      <label v-else-if="type === 'date'" class="flex min-h-11 items-center gap-3">
        <input v-model="withTime" type="checkbox" class="size-4 min-h-0! min-w-0! accent-primary" :disabled="busy"> Со временем
      </label>
      <label v-else-if="type === 'link'" class="grid min-h-11 gap-1 text-sm text-muted">
        Таблица
        <select
          v-model="target" required :disabled="busy"
          class="h-11 rounded-lg border border-default bg-default px-3 text-base text-default outline-primary"
        >
          <option value="" disabled>Выберите таблицу</option>
          <option v-for="table in targets" :key="table.id" :value="table.id">{{ table.name }}</option>
        </select>
      </label>
    </template>
    <template v-else>
      <div v-if="editable" class="flex min-h-11 items-center justify-between border-b border-default">
        <span class="text-muted">Вид</span>
        <span>{{ field.type === 'datetime' ? 'Дата и время' : types.find(item => item.value === type)?.label }}</span>
      </div>
      <label v-if="editable && !field.computed" class="flex min-h-11 items-center justify-between border-b border-default">
        Обязательный
        <input v-model="required" type="checkbox" class="me-1 size-4 min-h-0! min-w-0! accent-primary" :disabled="busy">
      </label>
      <label v-if="desktop" class="flex min-h-11 items-center justify-between gap-2 border-b border-default">
        Ширина, px
        <input
          ref="width" v-model="width" type="number" inputmode="numeric" step="1"
          :min="tableColumnMinWidth" :max="tableColumnMaxWidth" :required="initialWidth !== undefined" placeholder="Авто"
          class="h-10 w-24 rounded-md px-3 text-end text-base outline-primary" :readonly="busy"
        >
      </label>
      <div v-if="editable && field.type === 'choice'" ref="options">
        <h3 class="py-2 text-sm text-muted">Варианты</h3>
        <div v-for="(option, index) in options" :key="option.key" :data-new-option="!option.original || undefined" class="flex items-center border-b border-default">
          <UPopover :content="{ align: 'start' }" :ui="{ content: 'p-1' }">
            <button
              type="button" class="grid size-11 shrink-0 place-items-center rounded-md outline-primary hover:bg-elevated"
              :aria-label="`Цвет варианта «${option.name || index + 1}»`" :disabled="busy"
            >
              <OptionDot v-if="option.color" :color="option.color" class="size-3.5" />
              <UIcon v-else name="i-lucide-circle" class="size-3.5 text-muted" />
            </button>
            <template #content="{ close }">
              <div role="group" aria-label="Цвет варианта" class="grid grid-cols-6">
                <button
                  v-for="color in boardColors" :key="color" type="button" :aria-label="boardColorNames[color]"
                  :aria-pressed="option.color === color" :disabled="busy" class="grid size-11 place-items-center rounded-md outline-primary hover:bg-elevated"
                  @click="pickColor(option, color, close)"
                >
                  <OptionDot :color="color" class="size-3.5" :class="{ 'outline-2 outline-offset-2 outline-primary': option.color === color }" />
                </button>
              </div>
            </template>
          </UPopover>
          <input
            v-model="option.name" :aria-label="`Название варианта ${index + 1}`" maxlength="200" required
            :readonly="busy" class="min-h-11 min-w-0 flex-1 rounded-md bg-default px-2 text-base outline-primary"
          >
          <UButton
            v-if="!option.original" type="button" icon="i-lucide-x" aria-label="Убрать новый вариант"
            variant="ghost" color="neutral" class="size-11 justify-center" :disabled="busy"
            @click="options.splice(index, 1)"
          />
        </div>
        <UButton
          type="button" label="Вариант" icon="i-lucide-plus" variant="link" class="min-h-11 px-0"
          :disabled="busy" @click="addOption"
        />
      </div>
    </template>
    <p v-if="archiveCheck?.reason" role="status" class="text-sm text-muted wrap-anywhere">{{ archiveCheck.reason }}</p>
    <div v-if="checkFailed" role="alert" class="text-sm text-muted">
      Не удалось проверить, можно ли убрать столбец.
      <UButton label="Повторить" type="button" variant="link" class="min-h-11" @click="checkArchive" />
    </div>
    <div class="flex min-h-11 flex-wrap items-center justify-end gap-2">
      <button
        v-if="archiveCheck && !archiveCheck.reason" ref="archive" type="button" :disabled="busy"
        class="me-auto min-h-11 rounded-md text-error outline-primary hover:underline" @click="askArchive"
      >Убрать в архив</button>
      <UButton type="submit" :label="field ? 'Сохранить' : 'Создать'" class="min-h-11" :loading="busy" :disabled="!canSubmit" />
    </div>
  </form>
</template>
