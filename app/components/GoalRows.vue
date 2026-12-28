<script setup lang="ts">
import { formatDecimal } from '#shared/format'
import type { GoalView } from '#shared/goals'

defineProps<{ goals: GoalView[] }>()
const emit = defineEmits<{ open: [goal: GoalView, opener: HTMLElement] }>()
const { vChatNumber } = useChatHighlights()
</script>

<template>
  <div class="goal-card min-w-0 rounded-[14px] border border-default bg-default px-3.5 py-1">
    <div class="grid min-w-0 gap-x-6">
      <button
        v-for="goal in goals" :key="goal.id" type="button" data-testid="goal-row"
        class="flex min-w-0 flex-col py-2.5 text-start text-sm text-highlighted focus-visible:outline-2 focus-visible:outline-primary"
        :class="{ exceeded: goal.direction === 'atMost' && !goal.met }"
        @click="emit('open', goal, $event.currentTarget as HTMLElement)"
      >
        <span class="flex flex-1 flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 wrap-anywhere">
          <span>{{ goal.name + ' ' }}</span>
          <span class="amount ms-auto text-end tabular-nums">
            <strong
              v-chat-number="{ snapshot: goal, value: goalValue(goal), target: 'goals' }"
              class="font-semibold"
            >{{ goalValue(goal) }}</strong>{{ ' ' }}
            <span class="text-[13px]">
              {{ goal.direction === 'atMost' && !goal.met ? 'больше ' : 'из ' }}
              <span v-chat-number="{ snapshot: goal, value: goal.target, target: 'goals' }">{{ formatDecimal(goal.target) }}</span>
              <template v-if="goal.direction === 'atMost' && !goal.met">
                {{ ' на ' }}<span v-chat-number="{ snapshot: goal, value: goal.over, target: 'goals' }">{{ formatDecimal(goal.over) }}</span>
              </template>
              <template v-else-if="goal.direction === 'atLeast' && goal.met"> · Выполнено</template>
            </span>
          </span>
        </span>
        <span class="mt-2 block h-1.5 overflow-hidden rounded-full bg-accented" aria-hidden="true">
          <span class="fill block h-full rounded-full" :style="{ width: goal.percent + '%' }" />
        </span>
      </button>
    </div>
  </div>
</template>

<style scoped>
.goal-card { container-type: inline-size; }
.fill { background: var(--ui-primary); }
.amount > span { color: var(--ui-text-muted); }
.exceeded .amount, .exceeded .amount > span { color: light-dark(#b42432, #ff8c8c); }
.exceeded .fill { background: var(--ui-error); }
button:hover > span:first-child > span:first-child { text-decoration: underline; }
button + button { border-top: 1px solid var(--ui-border); }
@container (min-width: 38rem) {
  .grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  button:nth-child(2) { border-top: 0; }
  button:last-child:nth-child(odd) { grid-column: 1 / -1; }
}
</style>
