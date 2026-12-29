<script setup lang="ts">
import type { ChatItem } from '#shared/chat'

const props = defineProps<{ chat: ChatItem }>()
const trigger = useTemplateRef('trigger')
const context = computed(() => props.chat.contextTokens === null ? '' : formatTokenCount(props.chat.contextTokens))
const cost = computed(() => {
  const { cost, unknown } = props.chat.totalCost
  return cost === null ? '' : (unknown ? 'от ' : '') + formatUsd(cost)
})
const caption = computed(() => {
  const hasTokens = context.value || props.chat.newTokens.tokens !== null || props.chat.cachedTokens.tokens !== null
  const size = hasTokens ? 'Контекст ' + (context.value || '—') : ''
  return [size, cost.value && cost.value + ' за чат'].filter(Boolean).join(' · ')
})

function total({ tokens, unknown }: ChatItem['newTokens']) {
  return tokens === null ? '—' : (unknown ? 'от ' : '') + formatTokenCount(tokens)
}

function restoreFocus(event: Event) {
  event.preventDefault()
  // При нажатии на другой элемент управления оставляем фокус там, где он нужен.
  if (document.activeElement?.matches('button, input, textarea, [contenteditable="true"]')) return
  trigger.value?.focus({ preventScroll: true })
}
</script>

<template>
  <UPopover
    v-if="caption"
    :content="{ align: 'start', prioritizePosition: true, sticky: 'always', onCloseAutoFocus: restoreFocus }"
    :ui="{ content: 'w-[304px] max-w-(--reka-popover-content-available-width) max-h-(--reka-popover-content-available-height) overflow-auto rounded-[10px] shadow-[0_6px_18px_#1a22381f]' }"
  >
    <!-- Потеря фокуса поля ввода на mousedown сдвигает шапку над клавиатурой до click. -->
    <button
      ref="trigger" type="button" data-testid="chat-context" :aria-label="caption + '. Подробнее о токенах и стоимости'"
      class="block max-w-full truncate rounded-sm text-left text-[13px] leading-5 text-muted underline decoration-dotted underline-offset-[3px]"
      @mousedown.left.prevent
    >{{ caption }}</button>
    <template #content>
      <dl class="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1.5 p-3 text-[13px] leading-4 text-muted">
        <dt>Контекст сейчас</dt><dd>{{ context || '—' }}</dd>
        <dt>Новых токенов за чат</dt><dd>{{ total(chat.newTokens) }}</dd>
        <dt>Повторно из кеша</dt><dd>{{ total(chat.cachedTokens) }}</dd>
        <dt>Стоимость</dt><dd>{{ cost || '—' }}</dd>
      </dl>
    </template>
  </UPopover>
</template>

<style scoped>
button { min-block-size: 24px; }
button:focus-visible { outline-offset: 1px; }
dd { color: var(--ui-text-highlighted); text-align: right; font-variant-numeric: tabular-nums; }
</style>
