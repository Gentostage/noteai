<script setup lang="ts">
const props = defineProps<{ value: string, fit?: boolean }>()

const groups = computed(() => {
  const values = props.value.split(' · ')
  const parts: { text: string, unit?: string, separator?: string }[] = []
  for (const [index, value] of values.entries()) {
    const number = /^(−?\d+(?:\u00a0\d{3})*)(,\d+)?(\u00a0.+)?$/u.exec(value)
    if (!number) return undefined
    const [, whole = '', fraction = '', unit = ''] = number
    const digits = whole.split('\u00a0')
    // Последняя группа остаётся вместе с дробной частью и единицей измерения.
    parts.push(...digits.map((digit, position) => position < digits.length - 1
      ? { text: digit + '\u00a0' }
      : { text: digit + fraction, unit, separator: index < values.length - 1 ? ' · ' : '' }))
  }
  return parts
})
</script>

<template>
  <span
    v-if="groups"
    class="formatted-number min-w-0 max-w-full"
    :class="{ 'formatted-number-fit': fit && value.length >= 20 }"
  >
    <template v-for="(group, index) in groups" :key="index">
      <wbr v-if="index">
      <span class="whitespace-nowrap">{{ group.text }}<span v-if="group.unit" class="formatted-unit">{{ group.unit }}</span>{{ group.separator }}</span>
    </template>
    <slot />
  </span>
  <span v-else class="min-w-0 wrap-anywhere whitespace-normal">{{ value }}<slot /></span>
</template>

<style scoped>
.formatted-number {
  display: inline-block;
  overflow-x: auto;
  overflow-wrap: normal;
  white-space: normal;
}

.formatted-number-fit {
  font-size: min(1em, clamp(0.875rem, calc((100cqi - 2rem) / 14), 1.25rem));
}
</style>
