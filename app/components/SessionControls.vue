<script setup lang="ts">
import type { DropdownMenuItem } from '@nuxt/ui'
import type { CollectionMeta, FieldMeta, SectionMeta } from '#shared/model'
import type { Command } from '#shared/commands'

const props = defineProps<{
  section?: SectionMeta
  collection?: CollectionMeta
  schemaVersion?: number
  sectionOnly?: boolean
  showProfile?: boolean
  sortFields?: FieldMeta[]
  overviewEditing?: boolean
}>()
const emit = defineEmits<{
  create: []
  changed: []
  sort: [key: string, direction: 'asc' | 'desc']
  journal: [opener: HTMLElement | undefined]
  memory: []
  quickArchive: []
  profile: []
  configureOverview: [editing: boolean]
}>()
const session = useSession()
const api = useNoteApi()
const mode = useColorMode()
const toast = useToast()
const menuTrigger = useTemplateRef('menuTrigger')
const overviewDone = useTemplateRef('overviewDone')
const busy = ref(false)
const name = ref('')
const error = ref('')
let retry: { command: string, clientId: string } | undefined
let focusOverviewDone = false
let openingScreen: 'memory' | 'profile' | 'archive' | undefined
const selection = shallowRef<{
  target: SectionMeta | CollectionMeta
  archive: boolean
  title: string
  schemaVersion?: number
}>()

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
    else if (openingScreen === 'archive') emit('quickArchive')
    else emit('profile')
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

const items = computed(() => {
  const groups: DropdownMenuItem[][] = []
  const { section, collection, sectionOnly, sortFields } = props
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
        { label: 'Сначала новые', onSelect: () => emit('sort', 'createdAt', 'desc') },
        { label: 'Сначала старые', onSelect: () => emit('sort', 'createdAt', 'asc') },
        ...sortFields.filter(field => !field.computed).flatMap(field => [
          { label: field.name + ' ↑', onSelect: () => emit('sort', field.id, 'asc') },
          { label: field.name + ' ↓', onSelect: () => emit('sort', field.id, 'desc') },
        ]),
      ],
    }])
  }
  if (section && !section.builtin) {
    groups.push([
      { label: 'Переименовать раздел', onSelect: () => choose(section, 'Переименовать раздел', false) },
      { label: 'Раздел в архив', onSelect: () => choose(section, 'Отправить раздел в архив?', true) },
    ])
  }
  if (collection) {
    groups.push([
      { label: 'Переименовать таблицу', onSelect: () => choose(collection, 'Переименовать таблицу', false) },
      { label: 'Таблицу в архив', onSelect: () => choose(collection, 'Отправить таблицу в архив?', true) },
    ])
  }
  if (!sectionOnly) {
    const dark = mode.value === 'dark'
    groups.push([
      { label: 'Журнал', onSelect: () => emit('journal', menuTrigger.value?.$el) },
      { label: 'Создать раздел', onSelect: () => emit('create') },
      { label: dark ? 'Светлая тема' : 'Тёмная тема', onSelect: () => { mode.preference = dark ? 'light' : 'dark' } },
      ...(session.value?.localAccess ? [] : [{ label: 'Выйти', onSelect: logout }]),
    ])
    if (props.showProfile) groups.push([{
      label: 'Профиль',
      onSelect: () => { openingScreen = 'profile' },
    }])
  }
  return groups
})

async function logout() {
  busy.value = true
  try {
    await api('/auth/logout', { method: 'POST' })
    forgetPending()
    session.value = null
  }
  catch {
    if (session.value) toast.add({ title: 'Не удалось выйти. Проверьте подключение.', color: 'error' })
  }
  finally { busy.value = false }
}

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
      :aria-label="sectionOnly ? 'Меню раздела' : 'Настройки'" variant="ghost" color="neutral"
      class="size-11 justify-center p-0 text-xl" :loading="busy && !selection"
    >
      <span aria-hidden="true">…</span>
    </UButton>
  </UDropdownMenu>
  <UModal
    :open="!!selection" :title="selection?.title" :close="false" :dismissible="!busy"
    :description="selection?.target.name" :ui="{ description: 'sr-only', content: 'max-w-sm' }"
    @update:open="!$event && close()"
  >
    <template #body>
      <UForm v-if="selection" :state="{ name }" class="space-y-5" @submit="submit">
        <p v-if="selection.archive" class="wrap-anywhere">
          {{ selection.target.name }}
        </p>
        <UFormField v-else label="Название" name="name" :ui="{ label: 'sr-only' }">
          <UInput v-model="name" class="w-full" autofocus required :maxlength="200" />
        </UFormField>
        <p v-if="error" role="alert" class="text-sm text-error">
          {{ error }}
        </p>
        <div class="flex justify-end gap-3">
          <UButton variant="ghost" color="neutral" :disabled="busy" @click="close">
            Отмена
          </UButton>
          <UButton type="submit" :loading="busy" :disabled="!selection.archive && !name.trim()">
            {{ selection.archive ? 'В архив' : 'Сохранить' }}
          </UButton>
        </div>
      </UForm>
    </template>
  </UModal>
</template>
