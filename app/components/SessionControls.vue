<script setup lang="ts">
import type { DropdownMenuItem } from '@nuxt/ui'
import type { CollectionMeta, FieldMeta, SectionMeta } from '#shared/model'
import type { Command } from '#shared/commands'
import type { Query } from '#shared/query'

const props = defineProps<{
  section: SectionMeta
  collection?: CollectionMeta
  schemaVersion?: number
  sortFields?: FieldMeta[]
  sort?: Query['orderBy'][number]
  overviewEditing?: boolean
}>()
const emit = defineEmits<{
  changed: []
  sort: [key: string, direction: 'asc' | 'desc']
  memory: []
  quickArchive: []
  configureOverview: [editing: boolean]
}>()
const api = useNoteApi()
const menuTrigger = useTemplateRef('menuTrigger')
const overviewDone = useTemplateRef('overviewDone')
const busy = ref(false)
const name = ref('')
const error = ref('')
let retry: { command: string, clientId: string } | undefined
let focusOverviewDone = false
let openingScreen: 'memory' | 'archive' | undefined
const selection = shallowRef<{
  target: SectionMeta | CollectionMeta
  archive: boolean
  title: string
  schemaVersion?: number
}>()
const dialogDescription = computed(() => {
  const selected = selection.value
  if (!selected) return undefined
  if (!selected.archive) return selected.target.name
  return 'sectionId' in selected.target ? 'Вернуть её будет нельзя.' : 'Вернуть его будет нельзя.'
})

function choose(target: SectionMeta | CollectionMeta, title: string, archive: boolean) {
  retry = undefined
  name.value = target.name
  error.value = ''
  selection.value = { target, title, archive, schemaVersion: props.schemaVersion }
}

function startOverviewEditing() {
  focusOverviewDone = true
  emit('configureOverview', true)
}

function restoreMenuFocus(event: Event) {
  if (openingScreen) {
    // Пока меню открыто, оно удерживает фокус внутри себя.
    event.preventDefault()
    if (openingScreen === 'memory') emit('memory')
    else emit('quickArchive')
    openingScreen = undefined
    return
  }
  if (!focusOverviewDone) return
  focusOverviewDone = false
  event.preventDefault()
  void nextTick(() => (overviewDone.value ?? menuTrigger.value)?.$el.focus({ preventScroll: true }))
}

function focusMenu() {
  menuTrigger.value?.$el.focus({ preventScroll: true })
}
defineExpose({ focusMenu })

async function finishOverviewEditing() {
  emit('configureOverview', false)
  await nextTick()
  focusMenu()
}

function sortOption(label: string, key: string, direction: 'asc' | 'desc'): DropdownMenuItem {
  return {
    type: 'checkbox', label,
    checked: props.sort?.key === key && props.sort.direction === direction,
    onSelect: () => emit('sort', key, direction),
  }
}

const items = computed(() => {
  const groups: DropdownMenuItem[][] = []
  const { section, collection, sortFields } = props
  if (section) {
    groups.push([
      { label: 'Память', onSelect: () => { openingScreen = 'memory' } },
      ...(section.builtin === 'planner'
        ? [{ label: 'Архив быстрых заметок', onSelect: () => { openingScreen = 'archive' } }]
        : section.builtin || props.overviewEditing ? [] : [{ label: 'Настроить обзор', onSelect: startOverviewEditing }]),
    ])
  }
  if (collection && sortFields) {
    groups.push([{
      label: 'Сортировка',
      children: [
        sortOption('Сначала новые', 'createdAt', 'desc'),
        sortOption('Сначала старые', 'createdAt', 'asc'),
        ...sortFields.filter(field => !field.computed).flatMap(field => [
          sortOption(field.name + ' ↑', field.id, 'asc'),
          sortOption(field.name + ' ↓', field.id, 'desc'),
        ]),
      ],
    }])
  }
  if (section && !section.builtin) {
    groups.push([
      { label: 'Переименовать раздел', onSelect: () => choose(section, 'Переименовать раздел', false) },
      { label: 'Убрать раздел', onSelect: () => choose(section, `Убрать раздел «${section.name}»?`, true) },
    ])
  }
  if (collection) {
    groups.push([
      { label: 'Переименовать таблицу', onSelect: () => choose(collection, 'Переименовать таблицу', false) },
      { label: 'Убрать таблицу', onSelect: () => choose(collection, `Убрать таблицу «${collection.name}»?`, true) },
    ])
  }
  return groups
})

function close() {
  if (!busy.value) selection.value = undefined
}
async function submit() {
  if (!selection.value || busy.value) return
  const { target, archive, schemaVersion } = selection.value
  const { id } = target
  const title = name.value.trim()
  if (!archive && title === target.name) return close()
  if (!archive && !title) return
  const command: Command = 'sectionId' in target
    ? archive ? { op: 'archiveCollection', collectionId: id }
      : { op: 'renameCollection', collectionId: id, name: title }
    : archive ? { op: 'archiveSection', sectionId: id }
      : { op: 'renameSection', sectionId: id, name: title }
  busy.value = true
  error.value = ''
  const fingerprint = JSON.stringify(command)
  if (retry?.command !== fingerprint) retry = { command: fingerprint, clientId: newClientId() }
  try {
    await api('/plan', {
      method: 'POST',
      body: { clientId: retry.clientId, commands: [command], expectedSchemaVersion: schemaVersion },
    })
    selection.value = undefined
    emit('changed')
  }
  catch (e) {
    error.value = e instanceof RequestError ? e.message : 'Не удалось сохранить. Проверьте подключение.'
  }
  finally { busy.value = false }
}
</script>

<template>
  <UButton
    v-if="section && overviewEditing" ref="overviewDone" data-testid="overview-edit-done"
    type="button" color="neutral" variant="soft" class="shrink-0" @click="finishOverviewEditing"
  >
    Готово
  </UButton>
  <UDropdownMenu :items="items" :content="{ align: 'end', sideOffset: 4, onCloseAutoFocus: restoreMenuFocus }">
    <UButton
      ref="menuTrigger" :data-testid="section ? 'section-menu' : undefined"
      aria-label="Меню раздела" icon="i-lucide-ellipsis" variant="ghost" color="neutral"
      class="size-11 justify-center p-0 text-xl" :loading="busy && !selection"
    />
  </UDropdownMenu>
  <UModal
    :open="!!selection" :title="selection?.title" :close="false" :dismissible="!busy"
    :description="dialogDescription"
    :ui="{ title: 'wrap-anywhere', description: selection?.archive ? undefined : 'sr-only', content: 'max-w-sm' }"
    @update:open="!$event && close()"
  >
    <template #body>
      <UForm v-if="selection" :state="{ name }" class="space-y-5" @submit="submit">
        <UFormField v-if="!selection.archive" label="Название" name="name" :ui="{ label: 'sr-only' }">
          <UInput v-model="name" class="w-full" autofocus required :maxlength="200" />
        </UFormField>
        <p v-if="error" role="alert" class="text-sm text-error">
          {{ error }}
        </p>
        <div class="flex justify-end gap-3">
          <UButton variant="ghost" color="neutral" :disabled="busy" @click="close">
            Отмена
          </UButton>
          <UButton type="submit" :color="selection.archive ? 'error' : 'primary'" :loading="busy" :disabled="!selection.archive && !name.trim()">
            {{ selection.archive ? 'Убрать' : 'Сохранить' }}
          </UButton>
        </div>
      </UForm>
    </template>
  </UModal>
</template>
