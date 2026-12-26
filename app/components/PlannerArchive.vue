<script setup lang="ts">
import { entryTitle, type EntryPreview } from '#shared/planner'
const props = defineProps<{ revision: number }>()
const emit = defineEmits<{ open: [id: string], changed: [], back: [] }>()
const backButton = useTemplateRef('backButton')
const { items, failed, loading, more, fetchPage } = useEntryList(() => ({ list: 'archive' }), () => props.revision)
const { send, pending } = useEntryAction(() => emit('changed'))
async function restore(entry: EntryPreview) {
  const result = await send({ op: 'restore', id: entry.id, expectedVersion: entry.version })
  if (result) backButton.value?.$el.focus()
}
onMounted(() => { backButton.value?.$el.focus() })
</script>

<template>
  <main class="min-h-0 min-w-0 overflow-y-auto overscroll-contain bg-default px-4 pb-8" aria-label="Архив быстрых заметок">
    <div class="mx-auto max-w-[880px]">
      <UButton ref="backButton" icon="i-lucide-chevron-left" variant="link" class="-ms-2 min-h-11 px-2" @click="emit('back')">
        Ежедневник
      </UButton>
      <h1 class="my-3 text-xl font-semibold text-highlighted">Архив быстрых заметок</h1>
      <p v-if="!items.length && !failed && !loading" class="text-sm text-muted">Архив пуст</p>
      <div v-for="entry in items" :key="entry.id" class="flex items-center justify-between gap-2 border-b border-default">
        <UButton class="min-w-0 flex-1 justify-start px-0" variant="link" color="neutral" @click="emit('open', entry.id)">
          <span class="truncate">{{ entryTitle(entry) }}</span>
        </UButton>
        <UButton variant="link" class="shrink-0 pe-0" :disabled="pending" @click="restore(entry)">Вернуть</UButton>
      </div>
      <UButton v-if="failed || more" variant="link" :loading="loading" @click="fetchPage(!failed)">
        {{ failed ? 'Не удалось загрузить. Повторить' : 'Показать ещё' }}
      </UButton>
    </div>
  </main>
</template>
