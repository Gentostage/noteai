<script setup lang="ts">
import type { InsideField } from '#shared/commands'
import type { FieldMeta } from '#shared/model'

defineProps<{ groups: FieldMeta[], orders: FieldMeta[], blockedBy?: string, disabled?: boolean }>()
const inside = defineModel<InsideField | null>({ required: true })
let last: InsideField | null = inside.value

const enabled = computed({
  get: () => inside.value !== null,
  set: (value) => {
    if (value) inside.value = last ?? {}
    else {
      last = inside.value
      inside.value = null
    }
  },
})
const group = computed({
  get: () => inside.value?.groupFieldId ?? '',
  set: (value: string) => { inside.value = { ...inside.value, groupFieldId: value || undefined } },
})
const order = computed({
  get: () => inside.value?.orderFieldId ?? '',
  set: (value: string) => { inside.value = { ...inside.value, orderFieldId: value || undefined } },
})
</script>

<template>
  <div class="space-y-2">
    <label class="flex min-h-11 items-center justify-between gap-3 border-b border-default">
      Показывать строками внутри записи
      <input
        v-model="enabled" type="checkbox" :disabled="disabled || !!blockedBy"
        class="me-1 size-4 min-h-0! min-w-0! shrink-0 accent-primary"
      >
    </label>
    <p v-if="blockedBy" class="text-sm text-muted wrap-anywhere">
      Уже настроено у столбца «{{ blockedBy }}».
    </p>
    <div v-if="enabled" class="grid min-w-0 grid-cols-2 gap-2">
      <label class="grid min-w-0 gap-1 text-sm text-muted">
        Группа
        <select
          v-model="group" :disabled="disabled"
          class="h-11 w-full rounded-lg border border-default bg-default px-2 text-base text-default outline-primary"
        >
          <option value="">Без группы</option>
          <option v-for="field in groups" :key="field.id" :value="field.id">{{ field.name }}</option>
        </select>
      </label>
      <label class="grid min-w-0 gap-1 text-sm text-muted">
        Порядок
        <select
          v-model="order" :disabled="disabled"
          class="h-11 w-full rounded-lg border border-default bg-default px-2 text-base text-default outline-primary"
        >
          <option value="">Обычный</option>
          <option v-for="field in orders" :key="field.id" :value="field.id">{{ field.name }}</option>
        </select>
      </label>
    </div>
  </div>
</template>
