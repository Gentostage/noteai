<script setup lang="ts">
import type { ChatItem } from '#shared/chat'
import { formatCell } from '#shared/format'
import { hasChatDraft, type ChatArea, type ChatView } from '~/composables/useChatAreas'
import { RequestError } from '~/composables/useNoteApi'

const props = defineProps<{
  area: ChatArea
  timeZone: string
  fullscreen: boolean
  opener?: HTMLElement
  reload: () => void
  save: (item: ChatItem, change: { title: string } | { archived: true }) => Promise<void>
}>()
const open = defineModel<boolean>('open', { required: true })
const emit = defineEmits<{ select: [item: ChatItem], selectDraft: [state: ChatView], create: [] }>()
const selection = shallowRef<{ item: ChatItem, archive: boolean }>()
const name = ref('')
const error = ref('')
const busy = ref(false)
const modalBody = useTemplateRef('modalBody')
const id = useId()
const title = computed(() => {
  if (!selection.value) return 'Прошлые чаты'
  return selection.value.archive ? 'Отправить чат в архив?' : 'Переименовать чат'
})
const drafts = computed(() => props.area.drafts.filter(state => hasChatDraft(state) || state.pending))

function choose(item: ChatItem) {
  open.value = false
  emit('select', item)
}

function chooseDraft(state: ChatView) {
  open.value = false
  emit('selectDraft', state)
}

function create() {
  open.value = false
  emit('create')
}

async function edit(item: ChatItem, archive: boolean) {
  selection.value = { item, archive }
  name.value = item.title
  error.value = ''
  await nextTick()
  modalBody.value?.querySelector<HTMLElement>('[data-chat-edit-focus], input')?.focus()
}

async function cancelEdit() {
  const item = selection.value?.item
  selection.value = undefined
  await nextTick()
  if (item) document.getElementById(id + '-' + item.id)?.focus()
}

async function submit() {
  if (!selection.value || busy.value) return
  const { item, archive } = selection.value
  const title = name.value.trim()
  if (!archive && !title) return
  if (!archive && title === item.title) {
    await cancelEdit()
    return
  }
  busy.value = true
  error.value = ''
  try {
    await props.save(item, archive ? { archived: true } : { title })
    await cancelEdit()
    if (archive) modalBody.value?.querySelector<HTMLElement>('button')?.focus()
  }
  catch (e) {
    error.value = e instanceof RequestError ? e.message : 'Не удалось сохранить. Проверьте подключение.'
  }
  finally { busy.value = false }
}

watch(open, (shown) => {
  if (!shown) selection.value = undefined
})

function restoreFocus(event: Event) {
  if (!props.opener?.isConnected) return
  event.preventDefault()
  props.opener.focus()
}

function dateLabel(item: ChatItem) {
  const date = formatCell(item.updatedAt, { type: 'datetime', unit: null }, props.timeZone)
  return date.slice(0, date.lastIndexOf(','))
}
</script>

<template>
  <UModal
    v-model:open="open" :title="title" :fullscreen="fullscreen" :dismissible="!busy"
    :description="selection?.item.title ?? 'Переписки в открытой области'"
    :content="{ onCloseAutoFocus: restoreFocus }"
    :ui="{
      content: fullscreen
        ? 'divide-none rounded-none pt-[env(safe-area-inset-top)]'
        : 'divide-none max-w-md',
      header: 'min-h-16 gap-2 py-2',
      close: 'static size-11 shrink-0 justify-center outline-primary',
      title: 'text-base',
      description: 'sr-only',
      body: 'min-h-0 overscroll-contain pt-0 pb-[max(1.25rem,env(safe-area-inset-bottom))]',
    }"
  >
    <template #actions>
      <UButton
        v-if="!selection" type="button" color="neutral" variant="ghost" icon="i-lucide-plus"
        aria-label="Новый чат" title="Новый чат" class="ms-auto size-11 justify-center" @click="create"
      />
    </template>
    <template #body>
      <div ref="modalBody">
        <UForm v-if="selection" :state="{ name }" class="space-y-4" @submit="submit">
          <p v-if="selection.archive" class="wrap-anywhere">{{ selection.item.title }}</p>
          <UFormField v-else label="Название" name="name">
            <UInput v-model="name" class="w-full" required :maxlength="80" />
          </UFormField>
          <p v-if="error" role="alert" class="text-sm text-error">{{ error }}</p>
          <div class="flex justify-end gap-3">
            <UButton
              type="button" variant="ghost" color="neutral" :disabled="busy" data-chat-edit-focus
              @click="cancelEdit"
            >
              Отмена
            </UButton>
            <UButton type="submit" :loading="busy" :disabled="!selection.archive && !name.trim()">
              {{ selection.archive ? 'В архив' : 'Сохранить' }}
            </UButton>
          </div>
        </UForm>
        <template v-else>
          <p v-if="!area.loaded && !area.error" role="status" class="py-4 text-sm text-muted">Загрузка чатов…</p>
          <p v-if="area.loaded && !area.items.length && !drafts.length" class="py-4 text-sm text-muted">Прошлых чатов пока нет.</p>
          <UAlert
            v-if="area.error" color="error" variant="soft" :description="area.error"
            :actions="[{ label: 'Повторить', onClick: reload }]"
          />
          <ul class="divide-y divide-default">
            <li v-for="state in drafts" :key="state.key" data-testid="chat-draft-item">
              <UButton
                type="button" color="neutral" variant="ghost"
                class="w-full min-w-0 flex-col items-start gap-0 px-2 py-2.5 text-start"
                :aria-current="area.selected === state ? 'true' : undefined"
                @click="chooseDraft(state)"
              >
                <span class="max-w-full truncate text-sm font-medium text-highlighted">
                  {{ (state.pending?.text ?? state.draft).trim() || (state.pending?.photos?.length || state.photos.length ? 'Фото' : 'Голосовой черновик') }}
                </span>
                <span class="text-[13px] text-muted">{{ state.pending ? 'Ожидает отправки' : 'Черновик' }}</span>
              </UButton>
            </li>
            <li v-for="item in area.items" :key="item.id" class="flex min-w-0 items-center gap-1" data-testid="chat-history-item">
              <UButton
                type="button" color="neutral" variant="ghost"
                class="min-w-0 flex-1 flex-col items-start gap-0 px-2 py-2.5 text-start"
                :aria-label="item.title" :aria-describedby="id + '-activity-' + item.id"
                :aria-current="area.selected?.chatId === item.id ? 'true' : undefined"
                @click="choose(item)"
              >
                <span class="max-w-full truncate text-sm font-medium text-highlighted">{{ item.title }}</span>
                <span :id="id + '-activity-' + item.id" class="text-[13px] text-muted">
                  <time :datetime="item.updatedAt">{{ dateLabel(item) }}</time>
                  <template v-if="item.totalTokens.tokens !== null">
                    · {{ item.totalTokens.unknown ? 'от ' : '' }}{{ formatTokens(item.totalTokens.tokens) }}
                  </template>
                </span>
              </UButton>
              <UDropdownMenu
                :content="{ align: 'end', sideOffset: 4 }"
                :items="[
                  { label: 'Переименовать чат', onSelect: () => edit(item, false) },
                  { label: 'В архив', onSelect: () => edit(item, true) },
                ]"
              >
                <UButton
                  :id="id + '-' + item.id" type="button" color="neutral" variant="ghost" icon="i-lucide-ellipsis"
                  :aria-label="'Меню чата: ' + item.title" class="size-11 shrink-0 justify-center"
                />
              </UDropdownMenu>
            </li>
          </ul>
        </template>
      </div>
    </template>
  </UModal>
</template>
