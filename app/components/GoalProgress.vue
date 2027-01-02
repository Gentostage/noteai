<script setup lang="ts">
import type { GoalView } from '#shared/goals'

defineProps<{ goal: GoalView, showStatus?: boolean }>()
</script>

<template>
  <span class="block">
    <span class="block h-1.5 overflow-hidden rounded-full bg-accented" aria-hidden="true">
      <span class="block h-full rounded-full" :class="goalExceeded(goal) ? 'bg-error' : 'bg-primary'" :style="{ width: goal.percent + '%' }" />
    </span>
    <span v-if="showStatus" class="mt-1.5 block text-[13px] wrap-anywhere" :class="goalExceeded(goal) ? 'text-error' : 'text-muted'">
      {{ goalStatus(goal) }}
    </span>
  </span>
</template>
