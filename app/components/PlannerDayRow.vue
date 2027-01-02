<script setup lang="ts">
import { entryTitle, type EntryPreview } from '#shared/planner'

const props = defineProps<{
  entry: EntryPreview
  context?: string | null
  when?: string
  nested?: boolean
  accent?: boolean
  pending: boolean
  locked: boolean
}>()
const emit = defineEmits<{ open: [id: string], mark: [entry: EntryPreview] }>()
const { vChatRow, vChatNumber } = useChatHighlights()
const title = computed(() => entryTitle(props.entry))

function open(event: MouseEvent) {
  (event.currentTarget as HTMLButtonElement).focus({ preventScroll: true })
  emit('open', props.entry.id)
}
</script>

<template>
  <li v-chat-row="entry" class="flex min-w-0 items-start" :class="{ 'ms-6': nested, 'w-fit rounded-lg bg-primary/10': accent }">
    <UCheckbox
      v-if="entry.done !== null" :aria-label="title" :model-value="entry.done"
      :aria-disabled="pending || locked" :aria-busy="pending"
      data-testid="planner-calendar-mark" :data-entry-id="entry.id"
      :ui="plannerCheck" @update:model-value="emit('mark', entry)"
    />
    <span v-else-if="!accent" aria-hidden="true" class="flex h-11 w-11 shrink-0 items-center justify-center text-muted">
      <span class="size-1 rounded-full bg-current" />
    </span>
    <button
      type="button" :data-planner-entry="entry.id" data-testid="planner-calendar-entry" :data-entry-id="entry.id" :data-open-entry="entry.id"
      class="flex min-h-11 min-w-0 flex-1 items-baseline justify-between gap-2 rounded-lg py-2.5 pe-2 text-start text-sm hover:bg-elevated"
      :class="{ 'ps-2': accent && entry.done === null }" @click="open"
    >
      <span class="min-w-0 wrap-anywhere">
        <UIcon v-if="entry.important" name="i-lucide-flag" role="img" aria-label="Важное" class="me-1 inline-block size-3.5 align-middle text-warning" />
        <InlineText :text="title" :class="entry.done ? 'text-muted line-through' : 'text-highlighted'" />
        <InlineText v-if="context" :text="context" class="block text-xs text-muted" />
      </span>
      <span v-if="when || entry.taskCount" class="max-w-[46%] flex-none text-end text-xs text-muted tabular-nums">
        <span v-if="when" class="block">{{ when }}</span>
        <span
          v-if="entry.taskCount"
          v-chat-number="{ snapshot: entry, value: `${entry.doneCount}/${entry.taskCount}`, target: 'planner' }"
          class="block"
        ><span class="sr-only">Выполнено подзаписей </span>{{ entry.doneCount }} из {{ entry.taskCount }}</span>
      </span>
    </button>
  </li>
</template>
