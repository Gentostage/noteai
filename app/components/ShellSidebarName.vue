<script setup lang="ts">
const props = defineProps<{ busy: boolean, limit: number, placeholder?: string }>()
const value = defineModel<string>({ required: true })
const emit = defineEmits<{ save: [], cancel: [] }>()
const input = useTemplateRef('input')

onMounted(() => {
  input.value?.focus({ preventScroll: true })
  input.value?.select()
  input.value?.scrollIntoView({ block: 'nearest' })
})

function onKeydown(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return
  if (event.key !== 'Enter' && event.key !== 'Escape') return
  event.preventDefault()
  event.stopPropagation()
  if (props.busy || event.repeat) return
  if (event.key === 'Enter') emit('save')
  else emit('cancel')
}
</script>

<template>
  <div class="sidebar-name-editor">
    <input
      ref="input" v-model="value" class="sidebar-name" type="text" aria-label="Название"
      :aria-busy="busy || undefined" :maxlength="limit" :readonly="busy" :placeholder="placeholder"
      enterkeyhint="done" @keydown="onKeydown"
    >
    <button
      type="button" class="sidebar-edit-action" aria-label="Сохранить название" title="Сохранить название"
      :disabled="busy || !value.trim()" @click="emit('save')"
    ><UIcon name="i-lucide-check" aria-hidden="true" /></button>
    <button
      type="button" class="sidebar-edit-action" aria-label="Отменить ввод" title="Отменить ввод"
      :disabled="busy" @click="emit('cancel')"
    ><UIcon name="i-lucide-x" aria-hidden="true" /></button>
  </div>
</template>

<style scoped>
.sidebar-name-editor {
  display: flex;
  flex: 1;
  min-width: 0;
  align-items: center;
  gap: 2px;
}

.sidebar-edit-action {
  display: grid;
  min-inline-size: 24px;
  min-block-size: 24px;
  flex: none;
  place-items: center;
  border-radius: 6px;
  color: var(--sidebar-muted);
}

.sidebar-edit-action:hover {
  background: var(--sidebar-hover);
}

.sidebar-edit-action:disabled {
  opacity: 0.5;
}

.sidebar-edit-action > span {
  width: 15px;
  height: 15px;
}

.sidebar-name {
  width: 100%;
  min-inline-size: 0;
  min-block-size: 25px;
  padding: 1px 7px;
  border: 1px solid var(--sidebar-accent);
  border-radius: 6px;
  background: var(--ui-bg);
  color: var(--ui-text-highlighted);
  font-size: 14px;
}

.sidebar-name:focus {
  outline: 1px solid var(--sidebar-accent);
}

@media (max-width: 820px), (pointer: coarse) {
  .sidebar-name {
    min-block-size: 36px;
    font-size: 16px;
  }

  .sidebar-edit-action {
    min-inline-size: 44px;
    min-block-size: 44px;
  }
}
</style>
