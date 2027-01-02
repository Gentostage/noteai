<script setup lang="ts">
import { boardPalette, type BoardColor } from '#shared/boards'
import type { SectionMeta } from '#shared/model'
import { entryTitle, type EntryPreview, type EntryResult } from '#shared/planner'
import { calendarPeriod, calendarTime } from '~/utils/plannerCalendar'
import { notePreviewText } from '~/utils/noteMarkdown'

const props = withDefaults(defineProps<{
  entry: EntryPreview
  sections: SectionMeta[]
  timeZone: string
  expanded?: boolean
  tree?: boolean
  task?: { path: string[], headingDay?: string, colors?: BoardColor[] }
  selection?: boolean
  selectionLocked?: boolean
}>(), { task: undefined, selection: undefined })
const emit = defineEmits<{
  open: [id: string]
  changed: []
  toggle: []
  select: []
  tag: [name: string]
  marking: [checked: boolean]
  marked: [checked: boolean, result?: EntryResult]
}>()
const { vChatRow, vChatNumber } = useChatHighlights()
const { send, pending } = useEntryAction(() => emit('changed'))
const marked = shallowRef<{ version: number, done: boolean }>()
const done = computed(() => marked.value && marked.value.version >= props.entry.version ? marked.value.done : props.entry.done)

async function mark(checked: boolean) {
  if (pending.value || done.value === checked) return
  const before = marked.value
  const version = Math.max(props.entry.version, before?.version ?? 0)
  marked.value = { version, done: checked }
  emit('marking', checked)
  const result = await send({ op: 'mark', id: props.entry.id, done: checked, expectedVersion: version })
  const receipt = result?.entries.find(row => row.id === props.entry.id)
  marked.value = receipt ? { version: receipt.version, done: checked } : before
  emit('marked', checked, result)
}

function openRow() {
  if (props.selection === undefined) emit('open', props.entry.id)
  else if (!props.selectionLocked) emit('select')
}

const title = computed(() => entryTitle(props.entry))
const label = computed(() => props.task?.path.join(' / ')
  || props.sections.find(section => section.id === props.entry.labelSectionId)?.name
  || (!props.task && props.entry.title ? notePreviewText(props.entry.preview, props.entry.title) : ''))
const period = computed(() => calendarPeriod(props.entry, calendarTime(props.timeZone), props.task?.headingDay))
const tags = computed(() => props.task ? (props.entry.tags ?? []).map((name, index) => {
  const color = props.task?.colors?.[index]
  return { name, color: color && boardPalette[color] }
}) : [])
</script>

<template>
  <div
    v-chat-row="entry" class="flex min-h-11 items-center gap-1 border-b border-default"
    :class="{ 'bg-elevated': selection, 'max-[820px]:items-start': tags.length }" data-testid="planner-row"
  >
    <TaskCheck
      v-if="selection !== undefined" :model-value="selection" :locked="selectionLocked"
      :aria-label="'Выбрать ' + title" class="-ms-2" @update:model-value="emit('select')"
    />
    <TaskCheck
      v-else-if="done !== null" :model-value="done" :locked="pending"
      :aria-label="'Выполнено, ' + title" class="-ms-2" @update:model-value="mark"
    />
    <span v-else-if="task" class="-ms-2 grid size-11 shrink-0 place-items-center text-muted" aria-hidden="true">•</span>
    <div class="flex min-w-0 flex-1 flex-wrap items-center gap-x-1">
      <button
        type="button" class="flex min-h-11 min-w-0 items-baseline justify-between gap-2 rounded-sm py-2 text-start hover:bg-elevated"
        :class="tags.length ? 'max-w-full max-[820px]:w-full max-[820px]:-mb-4 max-[820px]:py-2.5' : 'w-full'"
        :disabled="selectionLocked"
        :data-open-entry="entry.id" :data-planner-entry="task && !done && !pending && selection === undefined && !entry.expiresAt ? entry.id : undefined"
        @click="openRow"
      >
        <span class="min-w-0 text-[15px] wrap-anywhere">
          <span class="line-clamp-2 text-highlighted">
            <span v-if="entry.important" role="img" aria-label="Важное">
              <UIcon name="i-lucide-flag" class="me-1 size-4 align-text-bottom text-warning" aria-hidden="true" />
            </span>
            <InlineText :text="title" class="task-title" :data-done="done" />
          </span>
          <span v-if="label" class="block truncate text-[13px] text-muted">{{ label }}</span>
        </span>
        <span
          v-if="(!task && period) || entry.taskCount" class="max-w-[40%] shrink-0 text-end text-[13px] text-muted tabular-nums"
          :class="{ 'max-[820px]:sr-only': task && tree }"
        >
          <span v-if="!task && period">{{ period }}</span>
          <span
            v-if="entry.taskCount"
            v-chat-number="{ snapshot: entry, value: `${entry.doneCount}/${entry.taskCount}`, target: 'planner' }"
            class="block"
          >{{ entry.doneCount }} из {{ entry.taskCount }}</span>
        </span>
      </button>
      <button
        v-for="{ name, color } in tags" :key="name" type="button" :disabled="selectionLocked"
        class="flex min-h-11 min-w-11 max-w-full items-center gap-1 rounded-sm px-1 text-[13px] text-muted hover:bg-elevated max-[820px]:px-0 max-[820px]:pb-3"
        :aria-label="`Отобрать по тегу «${name}»`" @click="emit('tag', name)"
      >
        <span
          class="size-1.5 shrink-0 rounded-full bg-muted"
          :style="{ backgroundColor: color }" aria-hidden="true"
        />
        <span class="truncate">{{ name }}</span>
      </button>
    </div>
    <PlannerDateMenu
      v-if="task" :entry="entry" :time-zone="timeZone" :label="period" :disabled="selection !== undefined || pending"
      @changed="emit('changed')"
    />
    <UButton
      v-if="tree" color="neutral" variant="ghost" class="-me-2 size-11 shrink-0 justify-center px-0 text-muted"
      :aria-expanded="expanded" :aria-label="(expanded ? 'Свернуть ' : 'Развернуть ') + title"
      @click="emit('toggle')"
    ><span aria-hidden="true">{{ expanded ? '▾' : '▸' }}</span></UButton>
  </div>
</template>
