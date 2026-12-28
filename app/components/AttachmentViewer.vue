<script setup lang="ts">
import { attachmentUrl, type FileInfo } from '#shared/files'

const props = defineProps<{ images: FileInfo[], index: number }>()
const emit = defineEmits<{ close: [], 'update:index': [index: number] }>()
const base = useRuntimeConfig().public.apiBase
const titleId = useId()
const dialog = useTemplateRef('dialog')
const closeButton = useTemplateRef('closeButton')
const previous = useTemplateRef('previous')
const next = useTemplateRef('next')
const failed = ref<string>()
const image = computed(() => props.images[props.index])

function close() {
  dialog.value?.close()
  emit('close')
}

function move(step: -1 | 1) {
  const index = props.index + step
  if (!props.images[index]) return
  // На краю списка скрытая стрелка не должна унести фокус.
  if ((index === 0 && document.activeElement === previous.value)
    || (index === props.images.length - 1 && document.activeElement === next.value)) {
    closeButton.value?.focus({ preventScroll: true })
  }
  emit('update:index', index)
}

function markImageFailed(event: Event) {
  const target = event.currentTarget as HTMLImageElement
  const current = image.value
  if (current && target.getAttribute('src') === attachmentUrl(base, current.id)) failed.value = current.id
}

onMounted(() => {
  if (image.value) dialog.value?.showModal()
  else close()
})
onBeforeUnmount(() => dialog.value?.close())
watch(image, (value) => {
  if (!value) close()
})
</script>

<template>
  <Teleport to="body">
    <dialog
      ref="dialog" class="attachment-viewer" role="dialog" :aria-labelledby="titleId"
      @cancel.prevent="close" @keydown.left.prevent="move(-1)" @keydown.right.prevent="move(1)"
    >
      <header class="attachment-viewer-header" @click.self="close">
        <span :id="titleId" class="attachment-viewer-name" :title="image?.name" aria-live="polite">
          {{ image?.name ?? 'Просмотр изображения' }}
        </span>
        <a
          v-if="image" class="attachment-viewer-control" :href="attachmentUrl(base, image.id, true)"
          :download="image.name" aria-label="Скачать" title="Скачать"
        >
          <UIcon name="i-lucide-download" class="size-5" aria-hidden="true" />
        </a>
        <button
          ref="closeButton" type="button" class="attachment-viewer-control" aria-label="Закрыть" title="Закрыть"
          autofocus @click="close"
        >
          <UIcon name="i-lucide-x" class="size-5" aria-hidden="true" />
        </button>
      </header>
      <div class="attachment-viewer-stage" @click.self="close">
        <img
          v-if="image && failed !== image.id" :key="image.id" :src="attachmentUrl(base, image.id)"
          :alt="image.name" draggable="false" @error="markImageFailed"
        >
        <p v-else-if="image" role="status">Изображение не открылось</p>
        <button
          v-if="index > 0" ref="previous" type="button" class="attachment-viewer-control attachment-viewer-prev"
          aria-label="Предыдущее изображение" title="Предыдущее изображение" @click="move(-1)"
        >
          <UIcon name="i-lucide-chevron-left" class="size-5" aria-hidden="true" />
        </button>
        <button
          v-if="index < images.length - 1" ref="next" type="button" class="attachment-viewer-control attachment-viewer-next"
          aria-label="Следующее изображение" title="Следующее изображение" @click="move(1)"
        >
          <UIcon name="i-lucide-chevron-right" class="size-5" aria-hidden="true" />
        </button>
      </div>
    </dialog>
  </Teleport>
</template>

<style scoped>
.attachment-viewer {
  position: fixed;
  inset: 0;
  width: 100%;
  height: 100%;
  max-width: none;
  max-height: none;
  margin: 0;
  padding: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left);
  overflow: hidden;
  background: #0f1012;
  color: #f6f7fa;
}

.attachment-viewer[open] { display: flex; flex-direction: column; }

.attachment-viewer-header {
  display: flex;
  flex: 0 0 52px;
  align-items: center;
  gap: 4px;
  padding: 0 10px 0 18px;
}

.attachment-viewer-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 14px;
}

.attachment-viewer-control {
  display: grid;
  flex: none;
  place-items: center;
  width: 44px;
  height: 44px;
  border-radius: 8px;
  color: #d5d8df;
}

.attachment-viewer-control:hover { background: rgb(255 255 255 / 14%); color: white; }
.attachment-viewer-control:focus-visible { outline: 2px solid #75aafa; outline-offset: -2px; }

.attachment-viewer-stage {
  position: relative;
  display: grid;
  flex: 1;
  place-items: center;
  grid-template: minmax(0, 1fr) / minmax(0, 1fr);
  min-height: 0;
  padding: 0 60px 28px;
}

.attachment-viewer-stage img { max-width: 100%; max-height: 100%; border-radius: 4px; }
.attachment-viewer-prev,
.attachment-viewer-next { position: absolute; top: calc(50% - 36px); }
.attachment-viewer-prev { left: 12px; }
.attachment-viewer-next { right: 12px; }

@media (max-width: 820px) {
  .attachment-viewer-stage { padding: 0 0 28px; }
  .attachment-viewer-stage:has(button) { padding-bottom: 56px; }
  .attachment-viewer-prev,
  .attachment-viewer-next { top: auto; bottom: 8px; }
}
</style>
