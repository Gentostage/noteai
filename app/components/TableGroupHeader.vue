<script setup lang="ts">
import type { BoardColor } from '#shared/boards'
import type { FieldMeta, TableGroup } from '#shared/model'
import { isDateField } from '~/utils/collectionColumns'
import type { formattedTotals } from '~/utils/tableTotals'

const props = defineProps<{
  group: TableGroup
  field?: FieldMeta
  color?: BoardColor
  collapsed: boolean
  formatTotals: ReturnType<typeof formattedTotals>
}>()
defineEmits<{ toggle: [] }>()
const { vChatNumber } = useChatHighlights()
const sums = computed(() => props.formatTotals(props.group))
const label = computed(() => {
  const { field, group } = props
  if (!field || !isDateField(field) || !group.key) return group.label
  const month = new Date(group.key).toLocaleDateString('ru-RU', { month: 'long', year: 'numeric', timeZone: 'UTC' })
  return month.charAt(0).toUpperCase() + month.slice(1)
})
</script>

<template>
  <button
    type="button" class="flex min-h-11 w-full items-center gap-2 rounded-md px-1 py-1 text-start outline-primary hover:bg-elevated"
    :aria-expanded="!collapsed" data-testid="table-group" @click="$emit('toggle')"
  >
    <UIcon :name="collapsed ? 'i-lucide-chevron-right' : 'i-lucide-chevron-down'" class="size-4 shrink-0 text-muted" />
    <OptionDot :color="color" />
    <span class="min-w-0 font-semibold wrap-anywhere">{{ label }}</span>
    <span v-chat-number="{ snapshot: group, value: group.count }" class="text-sm font-normal text-muted">{{ group.count }}</span>
    <span v-if="sums.length" class="ms-auto flex max-w-[55%] flex-wrap justify-end gap-x-3 text-end font-semibold tabular-nums">
      <span v-for="sum in sums" :key="sum.key" class="wrap-anywhere">
        <span v-if="sums.length > 1" class="font-normal text-muted">{{ sum.name }}&nbsp;</span>
        <span v-chat-number="{ snapshot: group, value: sum.value }">{{ sum.value }}</span>
      </span>
    </span>
  </button>
</template>
