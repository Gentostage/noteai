<script setup lang="ts">
import type { VoiceDraft } from '~/composables/useChatVoice'

const props = defineProps<{ status: VoiceDraft['status'], seconds: number, levels: number[] }>()
const emit = defineEmits<{ stop: [], cancel: [] }>()
const cancelButton = useTemplateRef('cancelButton')
const time = computed(() => `${Math.floor(props.seconds / 60)}:${String(props.seconds % 60).padStart(2, '0')}`)

onMounted(() => cancelButton.value?.$el.focus({ preventScroll: true }))
</script>

<template>
  <div class="flex items-center" @keydown.esc.stop="emit('cancel')">
    <UButton
      v-if="status === 'starting' || status === 'recording'" ref="cancelButton" type="button"
      size="lg" color="neutral" variant="ghost" class="size-11 shrink-0 justify-center rounded-full"
      icon="i-lucide-x" title="Отменить запись" aria-label="Отменить запись" @click="emit('cancel')"
    />
    <template v-if="status === 'recording'">
      <div role="status" class="sr-only">Идёт запись</div>
      <div class="flex h-11 min-w-0 flex-1 items-center justify-between gap-0.5 overflow-hidden px-1.5" aria-hidden="true">
        <i
          v-for="(level, index) in levels" :key="index" class="max-w-[3px] min-w-[2px] flex-1 rounded-full bg-primary"
          :style="{ height: `${4 + 30 * Math.min(1, Math.sqrt(level) * 1.7)}px` }"
        />
      </div>
      <span class="px-2 text-sm text-muted tabular-nums" aria-label="Время записи">{{ time }}</span>
      <UButton
        type="button" size="lg" class="size-11 shrink-0 justify-center rounded-full" icon="i-lucide-check"
        title="Завершить запись" aria-label="Завершить запись" @click="emit('stop')"
      />
    </template>
    <span v-else role="status" class="flex min-h-11 items-center px-3 text-sm text-muted">
      {{ status === 'starting' ? 'Подключаю микрофон…' : 'Распознаю…' }}
    </span>
  </div>
</template>
