<script setup lang="ts">
import type { DropdownMenuItem } from '@nuxt/ui'
import type { Command } from '#shared/commands'
import type { CollectionMeta, FieldMeta } from '#shared/model'
import type { Query } from '#shared/query'
import { useTablePlan } from '~/composables/useTablePlan'
import { isDateField, tableDesktopMedia } from '~/utils/collectionColumns'
import { tableFilterField } from '~/utils/tableFilters'

type Sort = Query['orderBy'][number]
type Action = 'columns' | 'select' | 'rename' | 'archive' | 'create'
const props = defineProps<{
  collection: CollectionMeta
  schemaVersion: number
  fields: FieldMeta[]
  sort?: Sort
  groupBy?: string
  disabled?: boolean
  refresh: () => Promise<void>
}>()
const emit = defineEmits<{
  sort: [key: string, direction: Sort['direction']]
  group: [fieldId: string | undefined]
  columns: [anchor?: HTMLElement]
  select: []
  createTable: [opener: HTMLElement]
}>()
const trigger = useTemplateRef<HTMLButtonElement>('trigger')
const save = useTablePlan(props.refresh)
const busy = ref(false)
const error = ref('')
const name = ref('')
const selection = shallowRef<{ action: 'rename' | 'archive', table: CollectionMeta, schemaVersion: number }>()
const archiving = computed(() => selection.value?.action === 'archive')
const heading = computed(() => archiving.value ? `Убрать таблицу «${selection.value?.table.name}» в архив?` : 'Переименовать таблицу')
let nextAction: Action | undefined

const media = import.meta.client ? window.matchMedia(tableDesktopMedia) : undefined
const desktop = ref(media?.matches ?? false)
function resize() { desktop.value = !!media?.matches }
onMounted(() => media?.addEventListener('change', resize))
onBeforeUnmount(() => media?.removeEventListener('change', resize))

function choose(action: Action) { nextAction = action }

function afterMenuClose(event: Event) {
  const action = nextAction
  nextAction = undefined
  if (!action) return
  event.preventDefault()
  if (action === 'columns') emit('columns', trigger.value ?? undefined)
  else if (action === 'select') emit('select')
  else if (action === 'create') {
    if (trigger.value) emit('createTable', trigger.value)
  }
  else {
    name.value = props.collection.name
    error.value = ''
    selection.value = { action, table: props.collection, schemaVersion: props.schemaVersion }
  }
}

function afterDialogClose(event: Event) {
  event.preventDefault()
  if (trigger.value?.isConnected) trigger.value.focus({ preventScroll: true })
}

function sortOption(label: string, key: string, direction: Sort['direction']): DropdownMenuItem {
  return {
    type: 'checkbox', label,
    checked: props.sort?.key === key && props.sort.direction === direction,
    onSelect: () => emit('sort', key, direction),
  }
}

function groupOption(label: string, fieldId?: string): DropdownMenuItem {
  return { type: 'checkbox', label, checked: props.groupBy === fieldId, onSelect: () => emit('group', fieldId) }
}

const groupFields = computed(() => props.fields.filter(field => tableFilterField(field)
  && (isDateField(field) || ['choice', 'link', 'boolean'].includes(field.type))))
const submenuUi = { content: 'max-w-[min(18rem,45vw)]' }
const items = computed<DropdownMenuItem[][]>(() => [
  [
    { label: 'Группы', ui: submenuUi, children: [
      groupOption('Без групп'),
      ...groupFields.value.map(field => groupOption(isDateField(field) ? `${field.name}, по месяцам` : field.name, field.id)),
    ] },
    ...(!desktop.value ? [{ label: 'Порядок', ui: submenuUi, children: [
      sortOption('Сначала новые', 'createdAt', 'desc'),
      sortOption('Сначала старые', 'createdAt', 'asc'),
      ...props.fields.filter(field => !field.computed).flatMap(field => [
        sortOption(field.name + ' ↑', field.id, 'asc'),
        sortOption(field.name + ' ↓', field.id, 'desc'),
      ]),
    ] }] : []),
    { label: 'Столбцы', onSelect: () => choose('columns') },
    { label: 'Выбрать записи', onSelect: () => choose('select') },
  ], [
    { label: 'Новая таблица', onSelect: () => choose('create') },
    { label: 'Переименовать таблицу', onSelect: () => choose('rename') },
    { label: 'Убрать таблицу в архив', onSelect: () => choose('archive') },
  ],
])

function close() {
  if (!busy.value) selection.value = undefined
}

async function submit() {
  const current = selection.value
  if (!current || busy.value) return
  const { table, action, schemaVersion } = current
  const title = name.value.trim()
  if (action === 'rename' && title === table.name) return close()
  if (action === 'rename' && !title) return
  const version = { collectionId: table.id, expectedVersion: table.version }
  const command: Command = action === 'archive' ? { op: 'archiveCollection', ...version }
    : { op: 'renameCollection', ...version, name: title }
  busy.value = true
  error.value = ''
  try {
    await save([command], schemaVersion, action === 'archive' ? 'Таблица убрана в архив' : undefined)
    selection.value = undefined
  }
  catch (failure) {
    error.value = failure instanceof Error ? failure.message : 'Не удалось сохранить. Проверьте подключение.'
  }
  finally {
    busy.value = false
  }
}
</script>

<template>
  <UDropdownMenu
    :items="items" :disabled="disabled || busy" :content="{ align: 'end', sideOffset: 4, onCloseAutoFocus: afterMenuClose }"
    :ui="{ content: 'max-w-[calc(100vw-1rem)]', item: 'min-h-11 items-center', itemLabel: 'whitespace-normal wrap-anywhere' }"
  >
    <button
      ref="trigger" type="button" aria-label="Действия с таблицей" title="Действия с таблицей" :disabled="disabled || busy"
      class="grid size-11 shrink-0 place-items-center rounded-md outline-primary hover:bg-elevated disabled:opacity-50"
    >
      <UIcon name="i-lucide-ellipsis" class="size-5" />
    </button>
  </UDropdownMenu>
  <UModal
    :open="!!selection" :title="heading" :close="false" :dismissible="!busy"
    :description="archiving ? 'Данные таблицы сохранятся.' : selection?.table.name"
    :ui="{ title: 'wrap-anywhere', description: archiving ? undefined : 'sr-only', content: 'max-w-sm' }"
    :content="{ onCloseAutoFocus: afterDialogClose }" @update:open="!$event && close()"
  >
    <template #body>
      <UForm v-if="selection" :state="{ name }" :loading-auto="false" class="space-y-4" @submit="submit">
        <UFormField v-if="!archiving" label="Название" name="name" :ui="{ label: 'sr-only' }">
          <UInput v-model="name" class="w-full" :ui="{ base: 'min-h-11 text-base' }" autofocus required :maxlength="200" :readonly="busy" />
        </UFormField>
        <p v-if="error" role="alert" class="text-sm text-error wrap-anywhere">{{ error }}</p>
        <div class="flex flex-wrap justify-end gap-2">
          <UButton type="button" label="Отмена" variant="ghost" color="neutral" class="min-h-11" :disabled="busy" @click="close" />
          <UButton
            type="submit" :label="archiving ? 'Убрать в архив' : 'Сохранить'" :color="archiving ? 'error' : 'primary'"
            class="min-h-11" :loading="busy" :disabled="!archiving && !name.trim()"
          />
        </div>
      </UForm>
    </template>
  </UModal>
</template>
