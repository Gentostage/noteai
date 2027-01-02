<script setup lang="ts">
import { isPicture, maxFileSize, maxRecordFiles, type FileInfo } from '#shared/files'
import { RequestError } from '~/composables/useNoteApi'
import { FilePreparationError, prepareFileForUpload } from '~/utils/heic'

const props = defineProps<{ files?: FileInfo[], disabled: boolean, mobile: boolean }>()
const api = useNoteApi()
const attachmentUrl = useAttachmentUrl()
const fileInput = useTemplateRef('fileInput')
const cameraInput = useTemplateRef('cameraInput')
const addButton = useTemplateRef('addButton')

type Attachment = {
  key: string
  name: string
  file?: FileInfo
  source?: File
  request?: AbortController
  error?: string
  retryable?: boolean
}
const attachments = ref<Attachment[]>([])
const selectionError = ref('')
const opened = ref<string>()
const images = computed(() => attachments.value.flatMap(({ file }) => file && isPicture(file) ? [file] : []))
const openedIndex = computed(() => images.value.findIndex(file => file.id === opened.value))
const pending = computed(() => attachments.value.some(item => !item.file))
const readyIds = computed(() => attachments.value.flatMap(({ file }) => file ? [file.id] : []))
const dirty = computed(() => pending.value || readyIds.value.length !== (props.files?.length ?? 0)
  || readyIds.value.some((id, index) => id !== props.files?.[index]?.id))
const fileIds = computed(() => dirty.value && !pending.value ? readyIds.value : undefined)

watch(() => props.files, (files) => {
  for (const item of attachments.value) item.request?.abort()
  attachments.value = (files ?? []).map(file => ({ key: file.id, name: file.name, file }))
  selectionError.value = ''
}, { immediate: true })

async function uploadNext() {
  if (attachments.value.some(item => item.request)) return
  const item = attachments.value.find(item => item.source && !item.error)
  if (!item?.source) return
  const controller = new AbortController()
  item.request = controller
  try {
    const source = await prepareFileForUpload(item.source, controller.signal)
    if (controller.signal.aborted) return
    item.source = source
    item.name = source.name || 'Файл'
    const file = await api<FileInfo>('/files', {
      method: 'POST', signal: controller.signal,
      binary: {
        body: source, contentType: 'application/octet-stream', headers: {
          'X-NoteAI-Client-Id': item.key,
          'X-NoteAI-File-Name': encodeURIComponent(item.name),
        },
      },
    })
    if (controller.signal.aborted) return
    item.file = file
    item.source = undefined
  }
  catch (error) {
    if (controller.signal.aborted) return
    item.error = error instanceof RequestError || error instanceof FilePreparationError
      ? error.message : 'Не удалось загрузить файл. Проверьте подключение.'
    item.retryable = !(error instanceof FilePreparationError || error instanceof RequestError && error.status === 413)
  }
  finally {
    if (!controller.signal.aborted) {
      item.request = undefined
      void uploadNext()
    }
  }
}

function add(event: Event) {
  const input = event.currentTarget as HTMLInputElement
  const files = Array.from(input.files ?? [])
  input.value = ''
  if (props.disabled || !files.length) return
  const available = maxRecordFiles - attachments.value.length
  for (const source of files.slice(0, available)) {
    const error = !source.size ? 'Нельзя приложить пустой файл.' : source.size > maxFileSize ? 'Файл больше 50 МБ.' : undefined
    attachments.value.push({ key: newUuid(), name: source.name || 'Файл', source, error })
  }
  selectionError.value = files.length > available ? `К записи можно приложить до ${maxRecordFiles} файлов.` : ''
  void uploadNext()
}

function retry(item: Attachment) {
  item.error = undefined
  void uploadNext()
}

async function remove(item: Attachment) {
  attachments.value = attachments.value.filter(candidate => candidate.key !== item.key)
  item.request?.abort()
  selectionError.value = ''
  void uploadNext()
  await nextTick()
  addButton.value?.$el.focus({ preventScroll: true })
}

function openPicture(fileId: string, event: MouseEvent) {
  if (event.currentTarget instanceof HTMLElement) event.currentTarget.focus({ preventScroll: true })
  opened.value = fileId
}

onScopeDispose(() => { for (const item of attachments.value) item.request?.abort() })
defineExpose({ dirty, fileIds, pending })
</script>

<template>
  <div role="group" aria-label="Файлы записи" class="mt-3 space-y-2">
    <div class="flex flex-wrap items-start gap-2">
      <template v-for="item in attachments" :key="item.key">
        <div v-if="item.file" class="relative flex max-w-full items-center rounded-[10px] bg-muted">
          <button
            v-if="isPicture(item.file)" type="button" class="h-18 w-[92px] cursor-zoom-in overflow-hidden rounded-[10px]"
            :aria-label="`Открыть ${item.file.name}`" :title="item.file.name" @click="openPicture(item.file.id, $event)"
          >
            <img class="size-full object-cover" :src="attachmentUrl(item.file.id)" alt="" loading="lazy" decoding="async">
          </button>
          <a
            v-else class="flex min-h-11 min-w-0 items-center gap-2 rounded-[10px] py-2 ps-2.5 text-sm"
            :href="attachmentUrl(item.file.id, item.file.type !== 'application/pdf')" :title="item.file.name"
            :target="item.file.type === 'application/pdf' ? '_blank' : undefined"
            :rel="item.file.type === 'application/pdf' ? 'noopener' : undefined"
            :download="item.file.type === 'application/pdf' ? undefined : item.file.name"
          >
            <UIcon name="i-lucide-file" class="size-4 shrink-0 text-muted" aria-hidden="true" />
            <span class="min-w-0 truncate">{{ item.file.name }}</span>
          </a>
          <UButton
            icon="i-lucide-x" color="neutral" variant="ghost" title="Убрать" :aria-label="`Убрать ${item.file.name}`"
            :disabled="disabled" class="size-11 shrink-0 justify-center" @click="remove(item)"
          />
        </div>
        <div v-else class="flex w-full items-center gap-1 rounded-[10px] bg-muted ps-2.5 text-sm">
          <div class="min-w-0 flex-1 py-1">
            <span class="block truncate" :title="item.name">{{ item.name }}</span>
            <span :role="item.error ? 'alert' : 'status'" :class="item.error ? 'text-error' : 'text-muted'" class="text-xs wrap-anywhere">
              {{ item.error || (item.request ? 'Загружается…' : 'В очереди') }}
            </span>
          </div>
          <UButton
            v-if="item.error && item.retryable" label="Повторить" variant="ghost" class="min-h-11 shrink-0"
            :disabled="disabled" @click="retry(item)"
          />
          <UButton
            icon="i-lucide-x" color="neutral" variant="ghost" title="Убрать" :aria-label="`Убрать ${item.name}`"
            :disabled="disabled" class="size-11 shrink-0 justify-center" @click="remove(item)"
          />
        </div>
      </template>
      <UDropdownMenu
        v-if="mobile"
        :items="[
          { label: 'Выбрать файлы', onSelect: () => fileInput?.click() },
          { label: 'Снять фото', onSelect: () => cameraInput?.click() },
        ]"
        :ui="{ item: 'min-h-11' }"
      >
        <UButton
          ref="addButton" icon="i-lucide-plus" label="Файл" color="neutral" variant="ghost"
          class="min-h-18 min-w-[92px] justify-center rounded-[10px] border border-dashed border-default text-muted"
          :disabled="disabled || attachments.length >= maxRecordFiles"
        />
      </UDropdownMenu>
      <UButton
        v-else ref="addButton" icon="i-lucide-plus" label="Файл" color="neutral" variant="ghost"
        class="min-h-18 min-w-[92px] justify-center rounded-[10px] border border-dashed border-default text-muted"
        :disabled="disabled || attachments.length >= maxRecordFiles" @click="fileInput?.click()"
      />
    </div>
    <input ref="fileInput" class="hidden" type="file" multiple aria-label="Выбрать файлы" @change="add">
    <input v-if="mobile" ref="cameraInput" class="hidden" type="file" accept="image/*" capture="environment" aria-label="Снять фото" @change="add">
    <p v-if="selectionError" role="alert" class="text-sm text-error">{{ selectionError }}</p>
    <AttachmentViewer
      v-if="openedIndex >= 0" :index="openedIndex" :images="images" @update:index="opened = images[$event]?.id"
      @close="opened = undefined"
    />
  </div>
</template>
