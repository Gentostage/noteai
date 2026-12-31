<script setup lang="ts">
import type { GoalView } from '#shared/goals'
import type { Catalog } from '#shared/model'
import type { WidgetSource, WidgetView } from '#shared/widgets'
import { RequestError } from '~/composables/useNoteApi'
import type { ManualWidgetCommand, WidgetSelection } from '~/utils/widget-render'

const props = defineProps<{
  items?: WidgetView[]
  goals?: GoalView[]
  error: boolean
  catalog: Catalog
  timeZone: string
  sectionName: string
  hasCollections: boolean
  editing: boolean
  save: (command: ManualWidgetCommand, clientId?: string) => Promise<void>
}>()
const emit = defineEmits<{
  open: [source: WidgetSource, widget: WidgetView]
  openCalculation: [widget: WidgetView, opener: HTMLElement]
  openGoal: [goal: GoalView, opener: HTMLElement]
  retry: []
  startEditing: []
  suggest: [text: string]
}>()
const grid = useTemplateRef('grid')
const region = useTemplateRef('overview')
const pending = ref(false)
const actionError = ref('')
const notice = ref('')
const selection = shallowRef<WidgetSelection>()
const { items: arranged, draggingId, sizingId, onResizeKeydown } = useWidgetArrange(
  grid, props, pending, () => emit('startEditing'), change,
)

function menuButton(widgetId: string | undefined) {
  return grid.value?.querySelector<HTMLElement>(`[data-widget-id="${widgetId}"] [data-testid="widget-menu"]`)
}

async function change(command: ManualWidgetCommand, clientId?: string) {
  if (pending.value) return
  const target = selection.value?.widget ?? props.items?.find(widget => widget.id === command.widgetId)
  const index = props.items?.findIndex(widget => widget.id === command.widgetId) ?? 0
  pending.value = true
  actionError.value = ''
  notice.value = ''
  try {
    await props.save(command, clientId)
    await nextTick()
    if (!target) return
    const actions = { configure: 'Карточка сохранена', pin: 'Закрепление обновлено', resize: 'Размер изменён', move: 'Виджет перемещён', remove: 'Виджет убран' }
    notice.value = `${actions[command.op]} · ${target.title}`
    if (command.op === 'remove' && selection.value) {
      const current = props.items?.[Math.min(index, (props.items?.length ?? 0) - 1)]
      const focus = menuButton(current?.id) ?? region.value
      if (focus) selection.value.opener = focus
    }
  }
  catch (error) {
    if (selection.value) throw error
    actionError.value = error instanceof RequestError && error.code === 'CONFLICT'
      ? 'Карточку уже изменили. Проверьте обновлённый обзор.'
      : error instanceof RequestError ? error.message : 'Не удалось сохранить. Проверьте подключение.'
  }
  finally {
    pending.value = false
  }
}
</script>

<template>
  <section ref="overview" data-testid="section-overview" tabindex="-1" aria-label="Обзор раздела" class="section-overview min-w-0 pb-4">
    <UAlert
      v-if="error" title="Не удалось обновить обзор" color="error" variant="soft" class="mb-3"
      :actions="[{ label: 'Повторить', onClick: () => emit('retry') }]"
    />
    <UAlert v-if="actionError" color="error" variant="soft" :description="actionError" class="mb-3" />
    <p aria-live="polite" class="sr-only">{{ notice }}</p>
    <GoalRows v-if="goals?.length" :goals="goals" class="mb-3" @open="(goal, opener) => emit('openGoal', goal, opener)" />
    <div
      v-if="arranged.length" ref="grid" data-testid="widget-grid" class="widget-grid relative min-w-0"
      @keydown="onResizeKeydown"
    >
      <WidgetCard
        v-for="widget in arranged" :key="widget.id"
        :widget="widget" :catalog="catalog" :time-zone="timeZone" :pending="pending" :editing="editing"
        :sizing="sizingId === widget.id" :class="{ 'opacity-30': draggingId === widget.id }"
        @open="source => emit('open', source, widget)"
        @open-calculation="opener => emit('openCalculation', widget, opener)"
        @settings="selection = $event"
      />
    </div>
    <div v-else-if="items && !goals?.length" class="space-y-2 py-5 text-sm text-muted">
      <p>Здесь появятся виджеты раздела.</p>
      <UButton
        color="neutral" variant="ghost" class="-ms-2 min-h-11 px-2 text-start font-normal text-highlighted"
        icon="i-lucide-message-circle" @click="emit('suggest', hasCollections ? 'Добавь виджет на обзор раздела' : 'Создай таблицу записей')"
      >
        <span class="min-w-0 wrap-anywhere">{{ hasCollections ? 'Добавить виджет через чат' : `Создай таблицу записей в «${sectionName}»` }}</span>
      </UButton>
    </div>
    <p v-else-if="!error && !items" role="status" class="py-5 text-sm text-muted">Загружаем обзор…</p>
    <LazyWidgetSettingsDialog
      v-if="selection" :selection="selection" :items="items ?? []" :catalog="catalog" :time-zone="timeZone"
      :save="change" @closed="selection = undefined"
    />
  </section>
</template>

<style scoped>
.section-overview { container-type: inline-size; }
.widget-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}
.widget-grid > [data-widget-size] { grid-column: span 2; }
.widget-grid > [data-widget-size="small"] { grid-column: span 1; }
@container (min-width: 600px) {
  .widget-grid { grid-template-columns: repeat(6, minmax(0, 1fr)); }
  .widget-grid > [data-widget-size="small"] { grid-column: span 2; }
  .widget-grid > [data-widget-size="medium"] { grid-column: span 3; }
  .widget-grid > [data-widget-size="wide"] { grid-column: span 4; }
  .widget-grid > [data-widget-size="full"] { grid-column: 1 / -1; }
}
</style>
