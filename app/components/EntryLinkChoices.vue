<script setup lang="ts">
import type { EntrySuggestion } from '#shared/planner'
import type { FollowLink } from '~/utils/editor-links'

const choices = defineModel<{ token: FollowLink, items: EntrySuggestion[] }>()
const emit = defineEmits<{ select: [token: FollowLink, target: EntrySuggestion] }>()
</script>

<template>
  <UModal v-if="choices" open title="Куда ведёт ссылка?" @update:open="!$event && (choices = undefined)">
    <template #body>
      <UButton
        v-for="choice in choices.items" :key="choice.id" variant="ghost" color="neutral" class="min-h-11 w-full text-start"
        @click="emit('select', choices.token, choice)"
      >{{ [choice.area === 'notes' ? 'Заметки' : 'Ежедневник', ...choice.path, choice.title].join(' / ') }}</UButton>
    </template>
  </UModal>
</template>
