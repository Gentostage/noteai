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
  updatedLabel?: (updatedAt: string) => string
}>()
const emit = defineEmits<{ open: [id: string], changed: [], toggle: [] }>()
const { mark, pending } = useEntryAction(() => emit('changed'))
const title = computed(() => entryTitle(props.entry))
const note = computed(() => props.entry.area === 'notes')
const label = computed(() => note.value ? '' : props.sections.find(section => section.id === props.entry.labelSectionId)?.name
  || (props.entry.title ? notePreviewText(props.entry.preview, props.entry.title) : ''))
const period = computed(() => note.value ? '' : calendarPeriod(props.entry, calendarTime(props.timeZone)))
const updated = computed(() => props.updatedLabel?.(props.entry.updatedAt))
</script>

<template>
  <div class="flex min-h-11 items-center gap-1" :class="(!note || updated) && 'border-b border-default'" data-testid="planner-row">
    <span v-if="note && tree && !entry.childCount" aria-hidden="true" class="w-7 shrink-0" />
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
      <time v-if="updated" :datetime="entry.updatedAt" class="shrink-0 text-end text-[13px] text-muted">{{ updated }}</time>
      <span v-else-if="!note && (period || entry.taskCount)" class="max-w-[40%] shrink-0 text-end text-[13px] text-muted tabular-nums">
        <span v-if="period">{{ period }}</span>
        <span v-if="entry.taskCount" class="block">{{ entry.doneCount }} из {{ entry.taskCount }}</span>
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
