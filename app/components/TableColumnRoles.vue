<script setup lang="ts">
import type { ColumnRoleControl, ColumnRoles } from '~/utils/columnRoles'

defineProps<{ controls: ColumnRoleControl[], disabled?: boolean }>()
const roles = defineModel<ColumnRoles>({ required: true })
const id = useId()
</script>

<template>
  <div v-if="controls.length" role="group" aria-label="Назначения">
    <label v-for="{ role, label, previous, locked } in controls" :key="role" class="flex min-h-11 items-center gap-3 border-b border-default py-1.5">
      <span class="min-w-0 flex-1 wrap-anywhere">
        {{ label }}
        <small v-if="previous || locked" :id="`${id}-${role}`" class="block text-muted">
          {{ locked || `Сейчас у столбца «${previous}».` }}
        </small>
      </span>
      <input
        v-model="roles[role]" type="checkbox" :aria-label="label" :aria-describedby="previous || locked ? `${id}-${role}` : undefined"
        :disabled="disabled || !!locked" class="me-1 size-4 min-h-0! min-w-0! shrink-0 accent-primary"
      >
    </label>
  </div>
</template>
