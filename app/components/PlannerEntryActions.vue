<script setup lang="ts">
import type { DropdownMenuItem } from '@nuxt/ui'
import type { BoardTag } from '#shared/boards'
import type { DataChange } from '#shared/live'
import type { EntryCommand, EntryItem, EntryResult } from '#shared/planner'
import { effectiveReminder, reminderLabels, reminderOptions, type Reminder } from '#shared/reminders'
import type { EntryDraft } from '~/composables/useEntryDrafts'

const props = defineProps<{
  draft: EntryDraft
  entry?: EntryItem
  period?: string
  label?: string
  updates: DataChange[]
  locked: boolean
  prepare: (draft: EntryDraft) => Promise<boolean>
  send: ReturnType<typeof useEntryAction>['send']
  reload: () => Promise<void>
}>()
const emit = defineEmits<{
  date: [time?: boolean]
  reminder: [reminder: Reminder | null]
  copied: [id: string]
}>()

const api = useNoteApi()
const toast = useToast()
const dateButton = useTemplateRef('dateButton')
const timeButton = useTemplateRef('timeButton')
const flag = useTemplateRef('flag')
const busy = ref(false)
const eligible = computed(() => props.draft.area === 'planner' && !props.draft.expiresAt)
const important = computed(() => props.entry?.important === true)
const locked = computed(() => props.locked || busy.value || !!props.draft.conflict)
const metadataLocked = computed(() => !eligible.value || locked.value
  || (!props.draft.id && !props.draft.values.title.trim() && !props.draft.values.body.trim()))
const tags = shallowRef<BoardTag[]>()
const tagsStale = ref(true)
const selected = computed(() => {
  const ids = new Map(tags.value?.map(tag => [tag.name, tag.id]))
  return props.entry?.tags?.flatMap(name => ids.get(name) ?? []) ?? []
})
let request: AbortController | undefined
let leaving = false

const timed = computed(() => !!props.draft.values.startAt)
const reminder = computed(() => timed.value || props.draft.values.startDate
  ? effectiveReminder(props.draft.values.reminder, timed.value)
  : undefined)
const reminderMenu = computed<DropdownMenuItem[]>(() => reminderOptions(timed.value).map(option => ({
  type: 'checkbox',
  label: reminderLabels[option],
  checked: option === reminder.value,
  onSelect: () => {
    if (option !== reminder.value) emit('reminder', option === effectiveReminder(null, timed.value) ? null : option)
  },
})))

function focusDate(time: boolean) {
  const target = time && timeButton.value ? timeButton.value : dateButton.value
  target?.$el.focus({ preventScroll: true })
}

async function loadTags() {
  if (leaving) return
  tagsStale.value = false
  request?.abort()
  const controller = new AbortController()
  request = controller
  try {
    const data = await api<BoardTag[]>('/planner/tags', { signal: controller.signal })
    if (!controller.signal.aborted) tags.value = data
  }
  catch {
    if (!controller.signal.aborted) {
      toast.add({ color: 'error', title: 'Не удалось загрузить теги.', actions: [{ label: 'Повторить', onClick: loadTags }] })
    }
  }
}

watch(() => props.updates, (changes) => {
  if (!changes.length || changes.some(change => change.targets.includes('boards'))) tagsStale.value = true
})
watch([tagsStale, busy, eligible], ([stale, writing, available]) => {
  if (stale && !writing && available) void loadTags()
}, { immediate: true })
onBeforeUnmount(() => {
  leaving = true
  request?.abort()
})

async function save(write: () => Promise<EntryResult | undefined>, { tags: reloadTags = false, copy = false } = {}) {
  if (metadataLocked.value) return false
  busy.value = true
  try {
    const result = await write()
    if (leaving) return false
    if (copy && result?.refs.copy) {
      emit('copied', result.refs.copy)
      return true
    }
    if (reloadTags || tagsStale.value) await Promise.all([props.reload(), loadTags()])
    else await props.reload()
    return !!result
  }
  finally { busy.value = false }
}

type Update = Extract<EntryCommand, { op: 'update' }>
type EntryAction = Pick<Update, 'op' | 'important' | 'addTags' | 'removeTags'> | { op: 'copy', ref: 'copy' }

async function change(command: EntryAction) {
  const item = props.draft
  if (!await props.prepare(item) || leaving || !item.id || item.version === undefined) return
  const result = await props.send({ ...command, id: item.id, expectedVersion: item.version })
  const receipt = result?.entries.find(row => row.id === item.id)
  if (receipt && (item.version ?? 0) < receipt.version) item.version = receipt.version
  return result
}

async function setImportant() {
  const focused = flag.value?.$el === document.activeElement
  await save(() => change({ op: 'update', important: !important.value }))
  if (focused && document.activeElement === document.body) flag.value?.$el.focus({ preventScroll: true })
}

function updateEntry(patch: Pick<Update, 'addTags' | 'removeTags'>) {
  return save(() => change({ op: 'update', ...patch }), { tags: true })
}

function updateTag(command: Extract<EntryCommand, { op: 'updateTag' | 'deleteTag' }>) {
  return save(() => props.send(command), { tags: true })
}

function copy() {
  return save(() => change({ op: 'copy', ref: 'copy' }), { copy: true })
}

defineExpose({ busy, copy, focusDate, metadataLocked })
</script>

<template>
  <div class="flex min-w-0 flex-wrap items-center gap-x-3 text-sm text-muted">
    <UButton
      ref="dateButton" variant="link" class="min-h-11 min-w-0 px-0 text-start wrap-anywhere" data-testid="planner-set-date"
      :disabled="busy" @click="emit('date')"
    >{{ period || 'Дата и время' }}</UButton>
    <UDropdownMenu v-if="reminder && !draft.conflict" :items="reminderMenu" :content="{ align: 'start' }">
      <UButton
        type="button" title="Напоминание" :aria-label="`Напоминание — ${reminderLabels[reminder]}`"
        icon="i-lucide-bell" variant="ghost" :color="reminder === 'off' ? 'neutral' : 'primary'"
        class="min-h-11 shrink-0 gap-1.5 px-2" :class="{ 'text-muted': reminder === 'off' }"
        :disabled="busy"
      >{{ reminderLabels[reminder] }}</UButton>
    </UDropdownMenu>
    <UButton
      v-if="draft.values.startDate" ref="timeButton" variant="link" class="min-h-11 shrink-0 px-0"
      :disabled="busy" @click="emit('date', true)"
    >Задать время</UButton>
    <span v-if="label" class="min-w-0 truncate">{{ label }}</span>
    <UButton
      v-if="eligible" ref="flag" icon="i-lucide-flag" type="button" label="Важное"
      :variant="important ? 'soft' : 'ghost'" :color="important ? 'warning' : 'neutral'"
      class="min-h-11 shrink-0" :aria-pressed="important" :aria-disabled="metadataLocked" @click="setImportant"
    />
  </div>
  <BoardTagPicker
    v-if="tags && eligible" :tags="tags" :selected="selected" :locked="metadataLocked"
    :update-entry="updateEntry" :update-tag="updateTag"
  />
</template>
