<script setup lang="ts">
import { notePreviewText } from '~/utils/noteMarkdown'
import type { SectionMeta } from '#shared/model'
import { entryTitle, type EntryPreview } from '#shared/planner'
import { calendarPeriod, calendarTime } from '~/utils/plannerCalendar'

const props = defineProps<{
  entry: EntryPreview
  sections: SectionMeta[]
  timeZone: string
  expanded?: boolean
  tree?: boolean
}>()
const emit = defineEmits<{ open: [id: string], changed: [], toggle: [] }>()
const { vChatRow, vChatNumber } = useChatHighlights()
const { send, pending } = useEntryAction(() => emit('changed'))
const marked = shallowRef<{ version: number, done: boolean }>()
const done = computed(() => marked.value && marked.value.version >= props.entry.version ? marked.value.done : props.entry.done)

async function mark(checked: boolean) {
  if (pending.value || done.value === checked) return
  const before = marked.value
  const version = Math.max(props.entry.version, before?.version ?? 0)
  marked.value = { version, done: checked }
  const result = await send({ op: 'mark', id: props.entry.id, done: checked, expectedVersion: version })
  const receipt = result?.entries[0]
  marked.value = receipt ? { version: receipt.version, done: checked } : before
}

const title = computed(() => entryTitle(props.entry))
const label = computed(() => props.sections.find(section => section.id === props.entry.labelSectionId)?.name
  || (props.entry.title ? notePreviewText(props.entry.preview, props.entry.title) : ''))
const period = computed(() => calendarPeriod(props.entry, calendarTime(props.timeZone)))
</script>

<template>
  <div v-chat-row="entry" class="flex min-h-11 items-center gap-1 border-b border-default" data-testid="planner-row">
    <TaskCheck
      v-if="done !== null" :model-value="done" :locked="pending"
      :aria-label="'Выполнено, ' + title" class="-ms-3"
      @update:model-value="mark"
    />
    <button
      type="button" class="flex min-h-11 min-w-0 flex-1 items-baseline justify-between gap-2 rounded-sm py-2 text-start hover:bg-elevated"
      :data-open-entry="entry.id" @click="emit('open', entry.id)"
    >
      <span class="min-w-0 text-[15px] wrap-anywhere">
        <span class="line-clamp-2 text-highlighted"><InlineText :text="title" class="task-title" :data-done="done" /></span>
        <span v-if="label" class="block truncate text-[13px] text-muted">{{ label }}</span>
      </span>
      <span v-if="period || entry.taskCount" class="max-w-[40%] shrink-0 text-end text-[13px] text-muted tabular-nums">
        <span v-if="period">{{ period }}</span>
        <span
          v-if="entry.taskCount"
          v-chat-number="{ snapshot: entry, value: `${entry.doneCount}/${entry.taskCount}`, target: 'planner' }"
          class="block"
        >{{ entry.doneCount }} из {{ entry.taskCount }}</span>
      </span>
    </button>
    <UButton
      v-if="tree && entry.childCount" color="neutral" variant="ghost" class="size-11 shrink-0 justify-center px-0 text-muted"
      :class="entry.done === null ? 'order-first -ms-4' : '-me-2'"
      :aria-expanded="expanded" :aria-label="(expanded ? 'Свернуть ' : 'Развернуть ') + title"
      @click="emit('toggle')"
    ><span aria-hidden="true">{{ expanded ? '▾' : '▸' }}</span></UButton>
  </div>
</template>
