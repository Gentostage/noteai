<script setup lang="ts">
import { entryTitle } from '#shared/planner'
import type { TaskPage } from '#shared/planner-tasks'

defineProps<{ page: TaskPage, docked: boolean, locked: boolean }>()
const emit = defineEmits<{ open: [id: string], more: [] }>()
const { vChatRow } = useChatHighlights()
const expanded = ref(false)
const listId = useId()
</script>

<template>
  <section
    data-testid="planner-undated" data-planner-drop="undated" aria-label="Без даты"
    class="flex min-h-0 min-w-0 flex-col gap-1" :class="docked ? 'max-h-[min(34dvh,17rem)] border-t border-default' : 'mt-3'"
  >
    <button
      v-if="docked" type="button" class="flex min-h-11 items-center justify-between rounded-md text-sm font-medium text-highlighted"
      :aria-expanded="expanded" :aria-controls="listId" @click="expanded = !expanded"
    >
      Без даты
      <UIcon :name="expanded ? 'i-lucide-chevron-down' : 'i-lucide-chevron-up'" class="size-4 text-muted" />
    </button>
    <h3 v-else class="mb-1 text-sm font-semibold text-highlighted">Без даты</h3>
    <div v-show="!docked || expanded" :id="listId" class="min-h-0 space-y-1.5 overflow-auto overscroll-contain pb-1">
      <button
        v-for="entry in page.items" :key="entry.id" v-chat-row="entry" type="button"
        :data-entry-id="entry.id" :data-planner-entry="entry.id" :data-open-entry="entry.id" data-testid="planner-undated-entry"
        class="flex min-h-9 w-full items-center gap-1.5 rounded-lg border border-default px-2.5 py-1.5 text-start text-sm text-highlighted hover:bg-elevated focus-visible:-outline-offset-2 max-[820px]:min-h-11"
        @click="emit('open', entry.id)"
      >
        <UIcon v-if="entry.important" name="i-lucide-flag" role="img" aria-label="Важное" class="size-3.5 shrink-0 text-warning" />
        <span class="min-w-0">
          <span class="line-clamp-2 wrap-anywhere">{{ entryTitle(entry) }}</span>
          <span v-if="entry.path.length" class="block truncate text-xs text-muted">{{ entry.path.join(' / ') }}</span>
        </span>
      </button>
      <p v-if="!page.items.length" class="py-2 text-sm text-muted">Все дела с датой</p>
      <UButton v-if="page.next" variant="link" class="min-h-11 px-0" :disabled="locked" @click="emit('more')">Показать ещё</UButton>
    </div>
  </section>
</template>
