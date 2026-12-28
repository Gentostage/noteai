<script setup lang="ts">
const props = defineProps<{ revision: number, exporting: boolean }>()
const session = useSession()
const picker = useTemplateRef<HTMLInputElement>('picker')
const modalBody = useTemplateRef('modalBody')
const uploadButton = useTemplateRef('uploadButton')
let opener: HTMLElement | undefined

const { dialog, backups, loadingBackups, operation, cancelling, error, listError, dialogError, confirmationBlocked,
  loadBackups, upload, close, chooseBackup, showBackups, confirm } = useRestoreArchive()
const latest = computed(() => backups.value[0])
const expired = computed(() => {
  const current = dialog.value
  return current?.kind === 'undo' && !backups.value.some(backup => backup.id === current.backup.id)
})
const formatter = computed(() => {
  const timeZone = session.value?.timeZone
  const options = { timeZone, day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' } as const
  const backupOptions = { ...options, second: '2-digit' } as const
  return {
    year: new Intl.DateTimeFormat('ru-RU', { timeZone, year: 'numeric' }),
    short: new Intl.DateTimeFormat('ru-RU', options),
    full: new Intl.DateTimeFormat('ru-RU', { ...options, year: 'numeric' }),
    shortBackup: new Intl.DateTimeFormat('ru-RU', backupOptions),
    fullBackup: new Intl.DateTimeFormat('ru-RU', { ...backupOptions, year: 'numeric' }),
  }
})
const numbers = new Intl.NumberFormat('ru-RU')

function dateLabel(value: string, backup = false) {
  const date = new Date(value)
  const format = formatter.value
  const sameYear = format.year.format(date) === format.year.format(new Date())
  if (backup) return (sameYear ? format.shortBackup : format.fullBackup).format(date)
  return (sameYear ? format.short : format.full).format(date)
}

const title = computed(() => {
  if (operation.value) return operation.value === 'apply' ? 'Восстанавливаю…' : 'Возвращаю данные…'
  const current = dialog.value
  if (current?.kind === 'undo') return `Вернуть данные до ${dateLabel(current.backup.createdAt, true)}?`
  if (current?.kind === 'preview') return `Архив от ${dateLabel(current.archive.exportedAt)}`
  if (current?.kind === 'backups') return 'Копии данных'
  return 'Проверяю архив…'
})
const summary = computed(() => {
  if (dialog.value?.kind !== 'preview') return []
  const { tables, records, links, notes, tasks, files, chats } = dialog.value.archive.counts
  return [
    ['Таблицы', `${numbers.format(tables)}, строк ${numbers.format(records)}`],
    ['Связи и формулы', numbers.format(links)],
    ['Заметки', numbers.format(notes)],
    ['Дела', numbers.format(tasks)],
    ['Картинки и файлы', numbers.format(files)],
    ['Чаты', numbers.format(chats)],
  ]
})

const copyNotice = 'Нынешние данные сохранятся отдельной копией, к ним можно вернуться в течение 7 дней.'

function openPicker(event: MouseEvent) {
  if (props.exporting || operation.value || dialog.value || cancelling.value) return
  opener = event.currentTarget as HTMLElement
  picker.value?.click()
}

function picked(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (file) void upload(file)
}

function openLatest(event: MouseEvent) {
  if (!latest.value || operation.value || dialog.value) return
  opener = event.currentTarget as HTMLElement
  chooseBackup(latest.value)
}

function restoreFocus(event: Event) {
  const target = opener?.isConnected ? opener : uploadButton.value?.$el as HTMLElement | undefined
  if (!target) return
  event.preventDefault()
  target.focus({ preventScroll: true })
}

watch([() => dialog.value?.kind, operation], async ([kind]) => {
  if (!kind) return
  await nextTick()
  modalBody.value?.querySelector<HTMLElement>('[data-restore-focus]')?.focus({ preventScroll: true })
})
watch(() => props.revision, loadBackups)
onMounted(loadBackups)
</script>

<template>
  <div class="flex flex-col items-start justify-between gap-x-3 text-[15px] min-[821px]:flex-row min-[821px]:items-center">
    <span class="min-h-11 content-center">Мои данные</span>
    <div class="-mx-2 flex flex-wrap items-center gap-x-2">
      <slot />
      <UButton
        ref="uploadButton" type="button" variant="link" class="shrink-0 px-2 aria-disabled:cursor-default aria-disabled:opacity-75"
        aria-haspopup="dialog" :aria-disabled="exporting || !!operation || !!dialog || cancelling" @click="openPicker"
      >Загрузить архив</UButton>
      <input ref="picker" type="file" accept=".zip,application/zip" hidden @change="picked">
    </div>
  </div>
  <UButton v-if="latest" type="button" variant="link" class="-ms-2 max-w-full px-2 text-start" aria-haspopup="dialog" @click="openLatest">
    Вернуть данные до {{ dateLabel(latest.createdAt, true) }}
  </UButton>
  <p v-if="error" role="alert" class="text-sm text-error">{{ error }}</p>
  <div v-if="listError" class="flex flex-wrap items-center gap-x-1">
    <p role="alert" class="text-sm text-error">{{ listError }}</p>
    <UButton type="button" variant="link" class="-ms-2 px-2" :loading="loadingBackups" @click="loadBackups">Обновить</UButton>
  </div>

  <UModal
    :open="!!dialog" :title="title" :close="false" :dismissible="!operation"
    :content="{ onCloseAutoFocus: restoreFocus }"
    :ui="{
      overlay: 'bg-[rgb(10_14_22_/_.35)] dark:bg-black/50',
      content: 'top-[12dvh] max-h-[calc(88dvh-1rem)] max-w-[580px] translate-y-0 divide-none sm:max-h-[calc(88dvh-1rem)]',
      header: 'min-h-0 px-[22px] pt-5 pb-0 sm:px-[22px]', title: 'text-lg font-semibold',
      body: 'min-h-0 px-[22px] pt-3 pb-5 sm:px-[22px] sm:pt-3 sm:pb-5',
    }"
    @update:open="!$event && close()"
  >
    <template #body>
      <div v-if="dialog" ref="modalBody">
        <div v-if="operation || dialog.kind === 'upload'" class="space-y-2">
          <UProgress size="sm" aria-hidden="true" />
          <p v-if="operation" role="status" tabindex="-1" data-restore-focus class="text-sm text-muted outline-none">
            <span class="sr-only">{{ title }} </span>
            Не закрывайте NoteAI.
          </p>
          <p v-else role="status" class="sr-only">Загрузка и проверка архива</p>
        </div>
        <template v-else-if="dialog.kind === 'preview'">
          <dl class="mb-4 grid grid-cols-[minmax(0,1fr)_auto] gap-x-5 gap-y-1.5 leading-6">
            <template v-for="[label, count] in summary" :key="label">
              <dt class="text-highlighted">{{ label }}</dt>
              <dd class="tabular-nums text-muted">{{ count }}</dd>
            </template>
          </dl>
          <p class="mb-3.5">Всё, что сейчас в NoteAI, заменится содержимым архива.</p>
          <p class="text-sm/6 text-muted">{{ copyNotice }}</p>
        </template>
        <template v-else-if="dialog.kind === 'undo'">
          <p v-if="expired" role="alert" class="text-sm text-error">Копия больше недоступна.</p>
          <template v-else>
            <p class="mb-3.5">Всё, что сейчас в NoteAI, заменится данными из этой копии.</p>
            <p class="text-sm/6 text-muted">{{ copyNotice }}</p>
          </template>
        </template>
        <template v-else-if="dialog.kind === 'backups'">
          <ul v-if="backups.length" class="divide-y divide-default">
            <li v-for="backup in backups" :key="backup.id">
              <UButton
                type="button" color="neutral" variant="ghost" class="w-full text-start"
                @click="chooseBackup(backup)"
              >{{ dateLabel(backup.createdAt, true) }}</UButton>
            </li>
          </ul>
          <p v-else class="text-sm text-muted">Доступных копий нет.</p>
        </template>
        <p v-if="dialogError" role="alert" class="mt-3 text-sm text-error">{{ dialogError }}</p>
        <div v-if="!operation" class="mt-3.5 flex flex-wrap items-center justify-end gap-2">
          <UButton v-if="dialog.kind === 'undo' && backups.length > 1" type="button" variant="link" class="me-auto px-0" @click="showBackups">
            Другие копии
          </UButton>
          <UButton type="button" color="neutral" variant="outline" class="rounded-lg px-3" data-restore-focus @click="close">
            {{ dialog.kind === 'backups' ? 'Закрыть' : 'Отмена' }}
          </UButton>
          <UButton
            v-if="dialog.kind === 'preview' || dialog.kind === 'undo'" type="button" class="rounded-lg px-3.5"
            :disabled="confirmationBlocked || expired" @click="confirm"
          >{{ dialog.kind === 'preview' ? 'Заменить' : 'Вернуть' }}</UButton>
        </div>
      </div>
    </template>
  </UModal>
</template>
