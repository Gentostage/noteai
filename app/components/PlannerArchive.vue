<script setup lang="ts">
import type { EntryPreview } from '#shared/planner'
import { notePreviewText } from '~/utils/noteMarkdown'

const props = defineProps<{ revision: number }>()
const emit = defineEmits<{ changed: [], back: [] }>()
const listTitle = useTemplateRef('listTitle')
const { items, failed, loading, more, fetchPage } = useEntryList(() => ({ list: 'archive' }), () => props.revision)
const { send, pending } = useEntryAction(() => emit('changed'))

async function restore(entry: EntryPreview) {
  const result = await send({ op: 'restore', id: entry.id, expectedVersion: entry.version })
  if (result) listTitle.value?.focus({ preventScroll: true })
}

function preview(entry: EntryPreview) {
  return [entry.title, ...entry.preview.split(/\r\n?|\n/).map(line => notePreviewText(line, entry.title))].filter(Boolean).join(', ') || 'Без названия'
}
</script>

<template>
  <UModal open title="Архив быстрых заметок" :ui="{ content: 'max-w-lg' }" @update:open="!$event && emit('back')">
    <template #title>
      <span ref="listTitle" tabindex="-1">Архив быстрых заметок</span>
    </template>
    <template #body>
      <p v-if="!items.length && !failed" class="text-sm text-muted" role="status">{{ loading ? 'Загрузка…' : 'Архив пуст' }}</p>
      <ul v-if="items.length">
        <li v-for="entry in items" :key="entry.id" class="flex items-center justify-between gap-2 border-b border-default last:border-0">
          <PhoneText :text="preview(entry)" class="min-w-0 truncate" />
          <UButton type="button" variant="link" class="min-h-11 shrink-0 pe-0" :disabled="pending" @click="restore(entry)">Вернуть</UButton>
        </li>
      </ul>
      <UButton v-if="failed || more" type="button" variant="link" :loading="loading" @click="fetchPage(!failed)">
        {{ failed ? 'Не удалось загрузить. Повторить' : 'Показать ещё' }}
      </UButton>
    </template>
  </UModal>
</template>
