<script setup lang="ts">
import type { DueReminder } from '#shared/reminders'

const props = defineProps<{ card: ReturnType<typeof useReminders>['card'] }>()
const fresh = computed(() => props.card.items.filter(item => !item.missed))
const missed = computed(() => props.card.items.filter(item => item.missed))
function snooze(item: DueReminder) {
  return [
    { label: postponements['10m'], onSelect: () => props.card.respond('10m', item) },
    { label: postponements['1h'], onSelect: () => props.card.respond('1h', item) },
    { label: postponements.tomorrow, onSelect: () => props.card.respond('tomorrow', item) },
  ]
}
</script>

<template>
  <section
    role="region" aria-label="Напоминания" aria-live="polite" :aria-busy="card.busy"
    class="reminder-card flex max-h-[min(60%,500px)] flex-col rounded-[14px] border border-default bg-default"
  >
    <UButton
      icon="i-lucide-x" variant="ghost" color="neutral" class="absolute end-2 top-2 size-11 justify-center text-muted"
      :ui="{ leadingIcon: 'size-[17px]' }" :disabled="card.busy" aria-label="Закрыть напоминание"
      @click="card.respond('dismiss')"
    />
    <div class="overflow-y-auto overscroll-contain pt-[14px] pb-2 ps-[18px] pe-2">
      <div v-for="(item, index) in fresh" :key="item.clientId" class="pb-0.5">
        <button
          type="button" class="block w-full rounded-md pt-0.5 text-start" :class="index === 0 ? 'pe-14' : 'pe-2'"
          :disabled="card.busy" @click="card.open(item)"
        >
          <InlineText :text="item.title" class="block leading-snug font-semibold wrap-anywhere text-highlighted" />
          <span class="text-[13.5px] text-muted">{{ card.caption(item) }}</span>
        </button>
        <div class="-ms-2.5 mt-1.5 flex gap-0.5">
          <UButton v-if="item.done === false" variant="link" :disabled="card.busy" @click="card.complete(item)">Выполнено</UButton>
          <UDropdownMenu :items="snooze(item)" :content="{ side: 'top', align: 'end', collisionPadding: 8 }" :ui="{ content: 'min-w-[180px] z-50' }">
            <UButton variant="link" :disabled="card.busy">Отложить</UButton>
          </UDropdownMenu>
        </div>
      </div>
      <template v-if="missed.length">
        <h2 class="mb-2 min-h-9 pe-12 pt-0.5 font-semibold text-highlighted">Пока вас не было</h2>
        <button
          v-for="item in missed" :key="item.clientId" type="button"
          class="-ms-2.5 flex min-h-11 w-full items-center gap-3 rounded-lg px-2.5 text-start hover:bg-elevated"
          :disabled="card.busy" @click="card.open(item)"
        >
          <span class="min-w-0 flex-1 truncate text-highlighted">{{ item.title }}</span>
          <span class="shrink-0 text-[13.5px] text-muted">{{ card.caption(item) }}</span>
        </button>
      </template>
    </div>
  </section>
</template>

<style scoped>
.reminder-card { box-shadow: 0 8px 32px rgb(15 23 42 / 14%); }
@media (prefers-reduced-motion: no-preference) {
  .reminder-card { animation: remind 220ms ease-out; }
  @keyframes remind { from { opacity: 0; transform: translateY(12px); } }
}
</style>
