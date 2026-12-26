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
const { mark, pending } = useEntryAction(() => emit('changed'))
const title = computed(() => entryTitle(props.entry))
const label = computed(() => props.sections.find(section => section.id === props.entry.labelSectionId)?.name
  || (props.entry.title ? notePreviewText(props.entry.preview, props.entry.title) : ''))
const period = computed(() => calendarPeriod(props.entry, calendarTime(props.timeZone)))
</script>

<template>
  <div class="flex min-h-11 items-center gap-1 border-b border-default" data-testid="planner-row">
    <span v-if="entry.done === null && !(tree && entry.childCount)" aria-hidden="true" class="-ms-3 w-11 shrink-0 text-center text-xs text-muted">–</span>
    <UCheckbox
      v-if="entry.done !== null" :model-value="entry.done" :disabled="pending"
      :aria-label="'Выполнено, ' + title" class="-ms-3" :ui="plannerCheck"
      @update:model-value="mark(entry)"
    />
    <button
      type="button" class="flex min-h-11 min-w-0 flex-1 items-baseline justify-between gap-2 rounded-sm py-2 text-start hover:bg-elevated"
      :data-open-entry="entry.id" @click="emit('open', entry.id)"
    >
      <span class="min-w-0 text-[15px] wrap-anywhere">
        <span class="line-clamp-2" :class="entry.done ? 'text-muted line-through' : 'text-highlighted'">{{ title }}</span>
        <span v-if="label" class="block truncate text-[13px] text-muted">{{ label }}</span>
      </span>
      <span v-if="period || entry.taskCount" class="max-w-[40%] shrink-0 text-end text-[13px] text-muted tabular-nums">
        <span v-if="period">{{ period }}</span>
        <span v-if="entry.taskCount" class="block">{{ entry.doneCount }} из {{ entry.taskCount }}</span>
      </span>
    </button>
    <UButton
      v-if="tree && entry.childCount" color="neutral" variant="ghost" class="size-11 shrink-0 justify-center px-0 text-muted"
      :class="entry.done === null ? 'order-first -ms-3' : '-me-2'"
      :aria-expanded="expanded" :aria-label="(expanded ? 'Свернуть ' : 'Развернуть ') + title"
      :icon="expanded ? 'i-lucide-minus' : 'i-lucide-plus'" :ui="{ leadingIcon: 'size-3.5' }" @click="emit('toggle')"
    />
  </div>
</template>
