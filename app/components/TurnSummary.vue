<script setup lang="ts">
import type { TurnOutcome } from '#shared/chat'

const props = defineProps<{ outcome: TurnOutcome, question?: string }>()
const expanded = defineModel<boolean>('open', { default: false })
const showMore = ref(false)
const detailsId = useId()
const rowsId = useId()
const limit = 5
const shownDetails = computed(() => showMore.value ? props.outcome.details : props.outcome.details.slice(0, limit))
const remaining = computed(() => props.outcome.details.length - limit)
const canExpand = computed(() => props.outcome.details.length > 0 || !!props.outcome.usage)
const seconds = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 })

const usage = computed(() => {
  const data = props.outcome.usage
  if (!data) return
  const { cost, input, cached, output, durationMs } = data
  const tokenCount = input !== null && output !== null ? formatTokens(input + output) : ''
  const cacheShare = input !== null && input > 0 && cached !== null ? Math.round(cached / input * 100) + '% из кеша' : ''
  return [
    cost === null ? 'цена неизвестна' : formatUsd(cost),
    [tokenCount, cacheShare].filter(Boolean).join(', '),
    durationMs === null ? '' : durationMs < 1000 ? '<1 с' : seconds.format(durationMs / 1000) + ' с',
  ].filter(Boolean).join(' · ')
})

watch(expanded, (open) => {
  if (!open) showMore.value = false
})
</script>

<template>
  <div data-testid="turn-outcome" class="min-w-0 text-[13px] leading-5 text-muted">
    <p v-if="question" class="text-sm text-highlighted" :class="expanded || !canExpand ? 'wrap-anywhere whitespace-pre-wrap' : 'truncate'">
      {{ question }}
    </p>
    <div class="flex items-start">
      <div v-if="$slots.prefix" class="flex min-h-11 shrink-0 items-center gap-1.5 pe-1.5">
        <slot name="prefix" />
      </div>
      <UButton
        v-if="canExpand" type="button" variant="link" color="neutral"
        class="min-h-11 min-w-11 gap-1.5 px-0 py-2 text-start text-[13px] leading-5 font-normal text-muted outline-primary hover:text-highlighted"
        :aria-expanded="expanded" :aria-controls="detailsId" @click="expanded = !expanded"
      >
        <InlineText :text="outcome.label" class="min-w-0 wrap-anywhere" />
        <UIcon :name="expanded ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'" class="size-3.5 shrink-0" aria-hidden="true" />
      </UButton>
      <p v-else class="flex min-h-11 items-center wrap-anywhere"><InlineText :text="outcome.label" /></p>
      <div v-if="$slots.actions" class="ms-auto shrink-0 ps-3">
        <slot name="actions" />
      </div>
    </div>
    <div v-if="canExpand" v-show="expanded" :id="detailsId">
      <div v-if="expanded && outcome.details.length" data-testid="outcome-details">
        <dl :id="rowsId" class="divide-y divide-default border-b border-default text-default">
          <div v-for="(detail, index) in shownDetails" :key="index" class="flex items-baseline justify-between gap-3 py-1.5">
            <dt class="min-w-0 wrap-anywhere"><InlineText :text="detail.label" /></dt>
            <dd v-if="detail.value" class="max-w-[65%] shrink-0 wrap-anywhere text-end tabular-nums"><InlineText :text="detail.value" /></dd>
          </div>
        </dl>
        <UButton
          v-if="remaining > 0" type="button" variant="link" color="neutral"
          class="min-h-11 min-w-11 px-0 text-[13px] font-normal text-muted outline-primary hover:text-highlighted"
          :aria-expanded="showMore" :aria-controls="rowsId" @click="showMore = !showMore"
        >
          {{ showMore ? 'Свернуть' : `Ещё ${remaining}` }}
        </UButton>
      </div>
      <slot v-if="expanded" name="detailsActions" />
      <p v-if="expanded && usage" data-testid="outcome-usage" class="pt-1.5 pb-1 text-[12px] leading-5 wrap-anywhere tabular-nums">
        {{ usage }}
      </p>
    </div>
  </div>
</template>
