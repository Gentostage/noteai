<script setup lang="ts">
defineProps<{ text: string, label: string, phones?: boolean }>()
const emit = defineEmits<{ edit: [text: string] }>()
const editing = ref(false)
const control = useTemplateRef('control')
const editor = useTemplateRef('editor')

async function startEditing(event?: MouseEvent) {
  if (event?.target instanceof Element && event.target.closest('a')) return
  editing.value = true
  await nextTick()
  editor.value?.querySelector('textarea')?.focus()
}

async function finish(restore = false) {
  editing.value = false
  if (restore) {
    await nextTick()
    control.value?.focus()
  }
}

function blur(event: FocusEvent) {
  if (!(event.relatedTarget instanceof Node) || !editor.value?.contains(event.relatedTarget)) void finish()
}

defineExpose({ startEditing, finish, containsFocus: () => editor.value?.contains(document.activeElement) })
</script>

<template>
  <div v-if="editing" ref="editor" class="mt-2" @focusout="blur">
    <UTextarea
      :model-value="text" :aria-label="label" class="w-full" :rows="6" :maxrows="20" autoresize
      @update:model-value="emit('edit', String($event))" @keydown.esc.stop.prevent="finish(true)"
    />
    <UButton type="button" variant="link" @click="finish(true)">Готово</UButton>
  </div>
  <slot v-else>
    <div
      ref="control" tabindex="0" role="group" :aria-label="label + '. Нажмите Enter для редактирования'"
      class="mb-4 min-h-11 cursor-text rounded-sm text-[15px] leading-relaxed wrap-anywhere focus-visible:outline-2 focus-visible:outline-primary"
      @click="startEditing" @keydown.enter.self.prevent="startEditing()" @keydown.space.self.prevent="startEditing()"
    >
      <NoteMarkdown v-if="text" :text="text" :phones="phones" />
      <p v-else class="text-muted">Добавить текст</p>
    </div>
  </slot>
</template>
