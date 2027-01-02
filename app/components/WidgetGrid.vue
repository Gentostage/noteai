<script setup lang="ts">
import type { GoalView } from '#shared/goals'
import type { Catalog } from '#shared/model'
import type { WidgetCommand, WidgetSource, WidgetView } from '#shared/widgets'
import { RequestError } from '~/composables/useNoteApi'
import type { WidgetPlacement } from '~/composables/useWidgetArrange'
import type { ManualWidgetCommand, WidgetSelection } from '~/utils/widget-render'

const props = defineProps<{
  items: WidgetView[]
  goals?: GoalView[]
  home?: boolean
  desktop?: boolean
  catalog: Catalog
  timeZone: string
  editing: boolean
  save: (command: WidgetCommand, clientId?: string) => Promise<void>
}>()
const emit = defineEmits<{
  open: [source: WidgetSource, widget: WidgetView]
  openCalculation: [widget: WidgetView, opener: HTMLElement]
  openGoal: [goal: GoalView, opener: HTMLElement]
  startEditing: []
}>()
const grid = useTemplateRef('grid')
const region = useTemplateRef('region')
const pending = ref(false)
const actionError = ref('')
const notice = ref('')
const selection = shallowRef<WidgetSelection>()

// Подсветка чисел привязана к исходному снимку виджета. Ширину держим отдельно.
const layout = computed<WidgetPlacement[]>(() => {
  const autoSize = props.desktop && (props.items.length > 1 || props.goals?.length) ? 'medium' : 'full'
  return props.items.map(widget => ({
    widget, size: props.home ? widget.homeSize ?? autoSize : widget.style.size,
  }))
})
const { items: arranged, draggingId, sizingId, onResizeKeydown } = useWidgetArrange(
  grid, layout, toRef(props, 'editing'), pending, () => emit('startEditing'), change,
)

function menuButton(widgetId: string | undefined) {
  return grid.value?.querySelector<HTMLElement>(`[data-widget-id="${widgetId}"] [data-testid="widget-menu"]`)
}

function pageCommand(command: ManualWidgetCommand): WidgetCommand {
  if (props.home) {
    if (command.op === 'move') return { ...command, op: 'moveHome' }
    if (command.op === 'resize') return { ...command, op: 'resizeHome' }
    if (command.op === 'remove') return { ...command, op: 'removeHome' }
  }
  return command
}

async function change(command: ManualWidgetCommand, clientId?: string) {
  if (pending.value) return
  const target = selection.value?.widget ?? props.items.find(widget => widget.id === command.widgetId)
  const index = props.items.findIndex(widget => widget.id === command.widgetId)
  pending.value = true
  actionError.value = ''
  notice.value = ''
  try {
    await props.save(pageCommand(command), clientId)
    await nextTick()
    if (!target) return
    const actions = {
      configure: 'Карточка сохранена', edit: 'Карточка сохранена', pin: 'Закрепление обновлено', resize: 'Размер изменён',
      move: 'Виджет перемещён', remove: props.home ? 'Виджет убран с Главной' : 'Виджет убран',
    }
    notice.value = `${actions[command.op]} · ${target.title}`
    if (command.op === 'remove' && selection.value) {
      const current = props.items[Math.min(index, props.items.length - 1)]
      const focus = menuButton(current?.id) ?? region.value
      if (focus) selection.value.opener = focus
    }
  }
  catch (error) {
    if (selection.value) throw error
    actionError.value = error instanceof RequestError && error.code === 'CONFLICT'
      ? (props.home ? 'Карточку уже изменили. Проверьте Главную.' : 'Карточку уже изменили. Проверьте обновлённый обзор.')
      : error instanceof RequestError ? error.message : 'Не удалось сохранить. Проверьте подключение.'
  }
  finally {
    pending.value = false
  }
}
</script>

<template>
  <div ref="region" tabindex="-1" class="widget-region min-w-0">
    <UAlert v-if="actionError" color="error" variant="soft" :description="actionError" class="mb-3" />
    <p aria-live="polite" class="sr-only">{{ notice }}</p>
    <div
      v-if="arranged.length || goals?.length" ref="grid" data-testid="widget-grid" class="widget-grid relative min-w-0"
      :class="{ 'home-grid': home }" @keydown="onResizeKeydown"
    >
      <WidgetCard
        v-for="{ widget, size } in arranged" :key="widget.id"
        :widget="widget" :size="size" :home="home" :data-auto-width="home && !widget.homeSize || undefined"
        :catalog="catalog" :time-zone="timeZone" :pending="pending" :editing="editing"
        :sizing="sizingId === widget.id" :class="{ 'opacity-30': draggingId === widget.id }"
        @open="source => emit('open', source, widget)"
        @open-calculation="opener => emit('openCalculation', widget, opener)"
        @settings="selection = $event"
      />
      <GoalRows v-if="goals?.length" :goals="goals" @open="(goal, opener) => emit('openGoal', goal, opener)" />
    </div>
    <LazyWidgetSettingsDialog
      v-if="selection" :selection="selection" :items="items" :home="home" :catalog="catalog" :time-zone="timeZone"
      :save="change" @closed="selection = undefined"
    />
  </div>
</template>

<style scoped>
.widget-region { container-type: inline-size; }
.widget-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}
.home-grid { gap: 14px; }
.widget-grid > [data-widget-size], .widget-grid > .goal-card { grid-column: 1 / -1; }
.widget-grid > [data-widget-size="small"] { grid-column: span 1; }
/* Прежние две колонки Главной помещались от 242 + 14 + 242 px. */
@container (498px <= width < 600px) {
  .home-grid > [data-auto-width][data-widget-size="medium"],
  .home-grid > [data-auto-width][data-widget-size="medium"]:first-child + .goal-card { grid-column: span 1; }
}
@container (min-width: 600px) {
  .widget-grid { grid-template-columns: repeat(6, minmax(0, 1fr)); }
  .widget-grid > [data-widget-size="small"] { grid-column: span 2; }
  .widget-grid > [data-widget-size="medium"] { grid-column: span 3; }
  .widget-grid > [data-widget-size="wide"] { grid-column: span 4; }
  .widget-grid > [data-widget-size="small"]:first-child + .goal-card { grid-column: span 4; }
  .widget-grid > [data-widget-size="medium"]:first-child + .goal-card { grid-column: span 3; }
  .widget-grid > [data-widget-size="wide"]:first-child + .goal-card { grid-column: span 2; }
}
</style>
