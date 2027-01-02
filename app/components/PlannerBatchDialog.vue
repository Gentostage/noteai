<script setup lang="ts">
import type { usePlannerBatch } from '~/composables/usePlannerSelection'

const props = defineProps<{
  batch: ReturnType<typeof usePlannerBatch>
  today?: string
}>()
const { dialog, pending } = props.batch
const date = ref('')
const id = useId()
const title = computed(() => {
  const current = dialog.value
  if (current?.kind === 'delete') return `Удалить выбранные записи (${current.entries.length})?`
  if (current?.kind === 'date') return 'Выбрать дату'
  if (current?.kind === 'blocked') return 'Не удалось перенести дела'
  return 'Нет ответа от сервера'
})

watch(dialog, (current) => {
  if (current?.kind === 'date') date.value = props.today ?? ''
})

function saveDate() {
  if (dialog.value?.kind === 'date' && date.value) void props.batch.move(dialog.value.entries, date.value)
}
</script>

<template>
  <UModal
    v-if="dialog" open :title="title" :dismissible="!pending" :close="{ disabled: pending }"
    :ui="{ content: 'max-w-sm' }" @update:open="!$event && batch.closeDialog()"
  >
    <template #body>
      <form class="space-y-4" :aria-busy="pending" @submit.prevent="saveDate">
        <p v-if="dialog.kind === 'delete'" class="text-sm">Подзаписи выбранных записей тоже удалятся.</p>
        <div v-else-if="dialog.kind === 'date'" class="space-y-1">
          <label :for="id" class="text-sm">Дата переноса</label>
          <UInput :id="id" v-model="date" type="date" required :disabled="pending" class="w-full" :ui="{ base: 'min-h-11 text-base' }" />
        </div>
        <ul v-else-if="dialog.kind === 'blocked'" class="max-h-64 list-disc space-y-3 overflow-y-auto ps-5 text-sm wrap-anywhere">
          <li v-for="item in dialog.items" :key="item.id">
            <p class="font-medium">{{ item.title }}</p>
            <p class="text-muted">{{ item.reason }}</p>
          </li>
        </ul>
        <p v-else class="text-sm">Повторите отправку, чтобы получить результат операции.</p>
        <div class="flex flex-wrap justify-end gap-2">
          <UButton type="button" class="min-h-11" variant="ghost" color="neutral" :disabled="pending" @click="batch.closeDialog()">
            {{ dialog.kind === 'blocked' && !dialog.canMoveOthers ? 'Закрыть' : 'Отмена' }}
          </UButton>
          <UButton
            v-if="dialog.kind === 'delete'" type="button" class="min-h-11" color="error" :loading="pending"
            @click="batch.confirmDelete()"
          >Удалить</UButton>
          <UButton
            v-else-if="dialog.kind === 'date'" type="submit" class="min-h-11" :loading="pending"
          >Перенести</UButton>
          <UButton
            v-else-if="dialog.kind === 'blocked' && dialog.canMoveOthers" type="button" class="min-h-11" :loading="pending"
            @click="batch.moveOthers()"
          >Перенести остальные</UButton>
          <UButton
            v-else-if="dialog.kind === 'retry'" type="button" class="min-h-11" :loading="pending"
            @click="batch.retry()"
          >Повторить</UButton>
        </div>
      </form>
    </template>
  </UModal>
</template>
