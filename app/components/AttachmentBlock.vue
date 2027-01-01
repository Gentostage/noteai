<script setup lang="ts">
import { DropdownMenuContent, DropdownMenuItem, DropdownMenuPortal, DropdownMenuRoot, DropdownMenuTrigger } from 'reka-ui'
import { isPicture, type FileInfo } from '#shared/files'

const props = defineProps<{
  name: string
  file?: FileInfo
  progress?: number
  error?: string
  retryable?: boolean
  loading?: boolean
  readOnly?: boolean
}>()
const emit = defineEmits<{ open: [], remove: [], retry: [] }>()
const attachmentUrl = useAttachmentUrl()
const menuButton = useTemplateRef('menuButton')
const failedImage = ref<string>()
let openAfterMenu = false

const uploading = computed(() => props.progress !== undefined)
const file = computed(() => uploading.value || props.error ? undefined : props.file)
const name = computed(() => file.value?.name ?? props.name)
const pdf = computed(() => file.value?.type === 'application/pdf')
const downloadUrl = computed(() => file.value ? attachmentUrl(file.value.id, true) : undefined)
const openUrl = computed(() => pdf.value && file.value ? attachmentUrl(file.value.id) : downloadUrl.value)
const picture = computed(() => {
  const image = file.value
  if (!image?.width || !image.height || failedImage.value === image.id || !isPicture(image)) return
  const width = Math.min(image.width, image.width * 440 / image.height)
  return {
    id: image.id,
    src: attachmentUrl(image.id),
    // У маленькой картинки оставляем место для нажатия рядом с кнопкой меню.
    style: { width: `min(100%, max(104px, ${width}px))`, aspectRatio: `${image.width} / ${image.height}` },
  }
})
const size = computed(() => {
  const bytes = file.value?.size ?? 0
  if (bytes < 1024) return `${bytes} Б`
  if (bytes < 1024 ** 2) return `${Math.round(bytes / 1024)} КБ`
  return `${(bytes / 1024 ** 2).toFixed(1).replace('.', ',')} МБ`
})
const status = computed(() => {
  if (uploading.value) return 'Загружается…'
  if (props.error) return props.error
  if (!props.loading && !file.value) return 'Файл не найден'
  return ''
})

function openPicture(event: MouseEvent) {
  if (event.currentTarget instanceof HTMLElement) event.currentTarget.focus({ preventScroll: true })
  emit('open')
}

function markImageFailed(event: Event) {
  const image = event.currentTarget
  const preview = picture.value
  if (preview && image instanceof HTMLImageElement && image.getAttribute('src') === preview.src) {
    failedImage.value = preview.id
  }
}

function closeMenuFocus(event: Event) {
  if (!openAfterMenu) return
  event.preventDefault()
  openAfterMenu = false
  menuButton.value?.focus({ preventScroll: true })
  emit('open')
}
</script>

<template>
  <div
    contenteditable="false" class="attachment"
    :class="picture ? 'attachment-picture' : 'attachment-row'" :style="picture?.style"
    :aria-busy="loading && !file && !status ? true : undefined"
  >
    <button
      v-if="picture" type="button" class="attachment-preview" :aria-label="'Открыть ' + name"
      @click="openPicture"
    >
      <img :key="picture.id" :src="picture.src" :alt="name" loading="lazy" draggable="false" @error="markImageFailed">
    </button>
    <a
      v-else-if="file" class="attachment-main" :href="openUrl" :target="pdf ? '_blank' : undefined"
      :rel="pdf ? 'noopener' : undefined" :download="pdf ? undefined : name" :title="name"
      :aria-label="`${pdf ? 'Открыть' : 'Скачать'} ${name}, ${size}`"
    >
      <UIcon name="i-lucide-file" class="size-4 shrink-0 text-muted" aria-hidden="true" />
      <span class="attachment-name">{{ name }}</span>
      <span class="attachment-size">{{ size }}</span>
    </a>
    <div v-else class="attachment-main">
      <UIcon name="i-lucide-file" class="size-4 shrink-0 text-muted" aria-hidden="true" />
      <div class="attachment-description">
        <span class="attachment-name" :title="name">{{ name }}</span>
        <span v-if="status" class="attachment-status" :class="{ 'is-error': !uploading }">{{ status }}</span>
      </div>
    </div>

    <DropdownMenuRoot v-if="file" :modal="false">
      <DropdownMenuTrigger as-child>
        <button ref="menuButton" type="button" class="attachment-action" :aria-label="'Меню, ' + name" title="Меню">
          <UIcon name="i-lucide-ellipsis" class="size-4" aria-hidden="true" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuPortal>
        <DropdownMenuContent
          class="attachment-menu" align="end" :side-offset="4" :collision-padding="8" loop
          @close-auto-focus="closeMenuFocus"
        >
          <DropdownMenuItem v-if="picture" @select="openAfterMenu = true">Открыть</DropdownMenuItem>
          <DropdownMenuItem v-else as-child>
            <a :href="openUrl" :target="pdf ? '_blank' : undefined" :rel="pdf ? 'noopener' : undefined" :download="pdf ? undefined : name">
              Открыть
            </a>
          </DropdownMenuItem>
          <DropdownMenuItem as-child>
            <a :href="downloadUrl" :download="name">Скачать</a>
          </DropdownMenuItem>
          <DropdownMenuItem v-if="!readOnly" class="is-danger" @select="emit('remove')">Убрать</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenuPortal>
    </DropdownMenuRoot>
    <template v-else-if="status">
      <button v-if="retryable && !uploading" type="button" class="attachment-retry" @click="emit('retry')">
        Повторить
      </button>
      <button
        v-if="!readOnly" type="button" class="attachment-action" :aria-label="uploading ? 'Отменить загрузку' : 'Убрать ' + name"
        :title="uploading ? 'Отменить загрузку' : 'Убрать'" @click="emit('remove')"
      >
        <UIcon name="i-lucide-x" class="size-4" aria-hidden="true" />
      </button>
    </template>
    <div
      v-if="progress !== undefined" class="attachment-progress" role="progressbar"
      :aria-label="'Загрузка ' + name" :aria-valuenow="Math.round(progress * 100)" :style="{ width: progress * 100 + '%' }"
    />
  </div>
</template>

<style scoped>
.attachment {
  position: relative;
  line-height: 1.4;
  border-radius: 10px;
}

.attachment-picture { min-height: 56px; max-height: 440px; margin: 14px 0; }
.attachment-preview {
  position: absolute;
  inset: 0;
  display: block;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  background: var(--ui-bg-muted);
  border-radius: inherit;
  cursor: zoom-in;
}

.attachment-preview img {
  display: block;
  width: 100%;
  height: 100%;
  border-radius: inherit;
  object-fit: scale-down;
}

.attachment-row {
  display: flex;
  align-items: center;
  gap: 4px;
  width: min(460px, 100%);
  min-height: 44px;
  padding-inline-end: 6px;
  margin: 8px 0;
  background: var(--ui-bg-muted);
}

.attachment-row:has(a.attachment-main):hover { background: var(--ui-bg-elevated); }

.attachment .attachment-main {
  display: flex;
  align-items: center;
  flex: 1;
  gap: 10px;
  min-width: 0;
  min-height: 44px;
  padding: 5px 0 5px 12px;
  border-radius: inherit;
  color: var(--ui-text-highlighted);
  text-decoration: none;
}

.attachment-description { display: flex; flex: 1; align-items: baseline; gap: 10px; min-width: 0; }
.attachment-name { display: block; flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.attachment-status,
.attachment-size { color: var(--ui-text-muted); font-size: 13px; }
.attachment-size { white-space: nowrap; }
.attachment-status { max-width: 60%; overflow-wrap: anywhere; }
.attachment-status.is-error { color: var(--ui-error); }

.attachment-action,
.attachment-retry {
  display: grid;
  flex: none;
  place-items: center;
  min-width: 0;
  min-height: 0;
  height: 36px;
  border-radius: 8px;
  color: var(--ui-text-muted);
}

.attachment-action { width: 36px; }
.attachment-retry { padding-inline: 8px; color: var(--ui-primary); font-size: 13px; }
.attachment-action:hover,
.attachment-retry:hover { background: var(--ui-bg-elevated); color: var(--ui-text-highlighted); }

.attachment-picture .attachment-action {
  position: absolute;
  top: 8px;
  right: 8px;
  color: white;
  background: rgb(18 19 21 / 62%);
  opacity: 0;
  transition: opacity 120ms;
}

.attachment-picture .attachment-action:hover { background: rgb(18 19 21 / 85%); }
.attachment-picture:hover .attachment-action,
.attachment-picture:focus-within .attachment-action,
.attachment-picture .attachment-action[aria-expanded='true'] { opacity: 1; }

.attachment-preview:focus-visible,
a.attachment-main:focus-visible,
.attachment-action:focus-visible,
.attachment-retry:focus-visible { outline: 2px solid var(--ui-primary); outline-offset: -2px; }

.attachment-progress {
  position: absolute;
  inset-inline-start: 0;
  inset-block-end: 0;
  height: 2px;
  border-radius: 10px;
  background: var(--ui-primary);
}

@media (max-width: 820px), (pointer: coarse), (hover: none) {
  .attachment-picture .attachment-action { opacity: 1; }
  .attachment-picture .attachment-action::after { position: absolute; inset: -4px; content: ''; }
  .attachment-row { min-height: 52px; }
  .attachment-row .attachment-action { width: 44px; }
  .attachment-row .attachment-action,
  .attachment-retry { height: 44px; }
}

@media (prefers-reduced-motion: reduce) {
  .attachment-picture .attachment-action { transition: none; }
}
</style>

<style>
.attachment-menu {
  z-index: 80;
  display: grid;
  min-width: 180px;
  max-height: var(--reka-dropdown-menu-content-available-height);
  overflow: auto;
  padding: 6px;
  border: 1px solid var(--ui-border);
  border-radius: 12px;
  background: var(--ui-bg);
  box-shadow: 0 10px 30px rgb(23 29 43 / 14%);
}

.attachment-menu [role='menuitem'] {
  min-height: 0;
  padding: 7px 12px;
  border-radius: 8px;
  color: var(--ui-text-highlighted);
  font-size: 14px;
}

.attachment-menu .is-danger { color: var(--ui-error); }
.attachment-menu [data-highlighted] { background: var(--ui-bg-elevated); }

@media (max-width: 820px), (pointer: coarse) {
  .attachment-menu [role='menuitem'] { min-height: 44px; padding: 11px 14px; }
}
</style>
