<script setup lang="ts">
const props = defineProps<{ modelValue: boolean, locked?: boolean }>()
const emit = defineEmits<{ 'update:modelValue': [checked: boolean] }>()
const animate = ref(false)
watch(() => props.modelValue, value => { animate.value = value })

function update(value: unknown) {
  if (!props.locked) emit('update:modelValue', value === true)
}
</script>

<template>
  <UCheckbox
    class="task-check" :class="{ 'task-check-changing': animate }"
    :model-value="modelValue" :aria-disabled="locked || undefined" :ui="plannerCheck"
    @update:model-value="update"
  />
</template>

<style>
.task-check [data-slot='base']::before,
.task-check [data-slot='indicator'] {
  width: 18px;
  height: 18px;
  border-radius: 6px;
}

.task-check-changing [data-slot='indicator'] {
  animation: task-check-in 250ms ease-out;
}

.task-title {
  background: linear-gradient(currentColor, currentColor) 0 55% / 0 1.5px no-repeat;
  -webkit-box-decoration-break: clone;
  box-decoration-break: clone;
  transition: background-size 300ms ease-out, color 180ms ease-out;
}

.task-title[data-done='true'] {
  color: var(--ui-text-muted);
  background-size: 100% 1.5px;
}

@keyframes task-check-in {
  from { transform: scale(.65); }
  65% { transform: scale(1.1); }
}

@media (prefers-reduced-motion: reduce) {
  .task-check-changing [data-slot='indicator'] { animation: none; }
  .task-title { transition: none; }
}
</style>
