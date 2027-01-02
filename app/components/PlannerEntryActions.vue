<script setup lang="ts">
import type { DropdownMenuItem } from '@nuxt/ui'
import type { DataChange } from '#shared/live'
import type { EntryCommand, EntryItem } from '#shared/planner'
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

const dateButton = useTemplateRef('dateButton')
const timeButton = useTemplateRef('timeButton')
const flag = useTemplateRef('flag')
const entryTags = useTemplateRef('entryTags')
const writing = ref(false)
const busy = computed(() => writing.value || entryTags.value?.busy === true)
const eligible = computed(() => props.draft.area === 'planner' && !props.draft.expiresAt)
const important = computed(() => props.entry?.important === true)
const locked = computed(() => props.locked || busy.value || !!props.draft.conflict)
const metadataLocked = computed(() => !eligible.value || locked.value
  || (!props.draft.id && !props.draft.values.title.trim() && !props.draft.values.body.trim()))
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

onBeforeUnmount(() => { leaving = true })

type Update = Extract<EntryCommand, { op: 'update' }>
type EntryAction = Pick<Update, 'op' | 'important'> | { op: 'copy', ref: 'copy' }

async function change(command: EntryAction) {
  const item = props.draft
  if (!await props.prepare(item) || leaving || !item.id || item.version === undefined) return
  const result = await props.send({ ...command, id: item.id, expectedVersion: item.version })
  const receipt = result?.entries.find(row => row.id === item.id)
  if (receipt && (item.version ?? 0) < receipt.version) item.version = receipt.version
  return result
}

async function save(command: EntryAction) {
  if (metadataLocked.value) return false
  writing.value = true
  try {
    const result = await change(command)
    if (leaving) return false
    if (command.op === 'copy' && result?.refs.copy) {
      emit('copied', result.refs.copy)
      return true
    }
    await props.reload()
    return !!result
  }
  finally { writing.value = false }
}

async function setImportant() {
  const focused = flag.value?.$el === document.activeElement
  await save({ op: 'update', important: !important.value })
  if (focused && document.activeElement === document.body) flag.value?.$el.focus({ preventScroll: true })
}

function copy() {
  return save({ op: 'copy', ref: 'copy' })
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
  <EntryTags
    v-if="eligible" ref="entryTags" :draft="draft" :entry="entry" :updates="updates"
    :locked="props.locked || writing" :prepare="prepare" :send="send" :reload="reload"
  />
</template>
