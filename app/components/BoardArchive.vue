<script setup lang="ts">
import type { BoardCard } from '#shared/boards'
import { workspaceViewport } from '~/composables/useWorkspaceViewport'

const props = defineProps<{
  open: boolean
  cards: BoardCard[]
  pending: boolean
  restore: (card: BoardCard) => Promise<boolean>
}>()
const emit = defineEmits<{ close: [], closed: [], openCard: [id: string] }>()
const { wide } = inject(workspaceViewport)!
const heading = useTemplateRef<HTMLElement>('heading')
const restoring = ref<string>()
const label = useId()

function focusHeading(event?: Event) {
  event?.preventDefault()
  heading.value?.focus({ preventScroll: true })
}

function closeFocus(event: Event) {
  event.preventDefault()
  emit('closed')
}

async function restoreCard(card: BoardCard, opener: HTMLElement) {
  if (props.pending) return
  restoring.value = card.id
  let restored: boolean
  try {
    restored = await props.restore(card)
  }
  finally { restoring.value = undefined }
  await nextTick()
  if (!props.open) return
  if (restored || !opener.isConnected) focusHeading()
  else opener.focus({ preventScroll: true })
}
</script>

<template>
  <UModal
    :open="open" title="Архив" :fullscreen="!wide" :dismissible="!pending"
    :close="{ disabled: pending }"
    :content="{ onOpenAutoFocus: focusHeading, onCloseAutoFocus: closeFocus }"
    :ui="{
      content: wide ? 'max-w-[470px] rounded-[14px]' : 'rounded-none pt-[env(safe-area-inset-top)]',
      header: 'min-h-16 py-2',
      close: 'static ms-auto size-11 shrink-0 justify-center',
      body: 'min-h-0 overscroll-contain pb-[max(1rem,env(safe-area-inset-bottom))]',
    }"
    @update:open="!$event && !pending && emit('close')"
  >
    <template #title>
      <span ref="heading" tabindex="-1">Архив</span>
    </template>
    <template #body>
      <div data-testid="board-archive">
        <p v-if="!cards.length" class="text-sm text-muted" role="status">Архив пуст</p>
        <ul v-else>
          <li
            v-for="card in cards" :key="card.id" :data-entry-id="card.id" data-testid="board-archive-card"
            class="flex items-center justify-between gap-2 border-b border-default last:border-0"
          >
            <button
              :id="`${label}-${card.id}`" type="button"
              class="min-h-11 min-w-0 flex-1 wrap-anywhere rounded-md py-2 text-start hover:text-highlighted"
              :disabled="pending" @click="emit('openCard', card.id)"
            >
              {{ card.title || 'Без названия' }}
            </button>
            <UButton
              type="button" variant="link" class="min-h-11 shrink-0" :aria-describedby="`${label}-${card.id}`"
              :disabled="pending" :loading="restoring === card.id" @click="restoreCard(card, $event.currentTarget as HTMLElement)"
            >Вернуть</UButton>
          </li>
        </ul>
      </div>
    </template>
  </UModal>
</template>
