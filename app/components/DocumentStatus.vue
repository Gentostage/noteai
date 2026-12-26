<script setup lang="ts">
const props = defineProps<{
  draft: { id?: string, busy: boolean, localError: boolean, error: string, conflict?: object }
  dirty: boolean
  online: boolean
  validation?: string
  conflictLabel?: string
  statusTestId?: string
}>()
const emit = defineEmits<{ retry: [] }>()

const label = useTemplateRef('label')
const retry = useTemplateRef('retry')
const canRetry = computed(() => !!props.draft.error && !props.draft.conflict && !props.validation)
const status = computed(() => {
  const { draft, dirty, validation, online } = props
  if (draft.conflict) return props.conflictLabel ?? 'Запись изменилась'
  if (draft.localError && dirty) return 'Локальное сохранение черновика недоступно'
  if (validation) return validation
  if (draft.error) return draft.error
  if (dirty && !online) return 'Нет связи. Черновик сохранён на устройстве'
  if (draft.busy || dirty) return 'Сохраняется…'
  return draft.id ? 'Сохранено' : ''
})

watch(canRetry, (visible) => {
  if (!visible && retry.value?.$el === document.activeElement) label.value?.focus({ preventScroll: true })
})
</script>

<template>
  <div class="flex min-w-0 items-center justify-end gap-x-1 sm:gap-x-2">
    <span ref="label" role="status" tabindex="-1" class="min-w-0 py-2 text-end text-[13px] wrap-anywhere text-muted" :data-testid="statusTestId">
      {{ status }}
    </span>
    <UButton
      v-if="canRetry" ref="retry" type="button" variant="link" class="min-h-11 shrink-0 px-1"
      :aria-disabled="draft.busy || undefined" @click="!draft.busy && emit('retry')"
    >Повторить</UButton>
  </div>
</template>
