<script setup lang="ts">
import type { GoalView } from '#shared/goals'
import type { Catalog } from '#shared/model'
import type { WidgetSize, WidgetSource, WidgetView } from '#shared/widgets'
import type { ManualWidgetCommand } from '~/utils/widget-render'

const props = defineProps<{
  items?: WidgetView[]
  goals?: GoalView[]
  error: boolean
  catalog: Catalog
  timeZone: string
  sectionName: string
  hasCollections: boolean
  editing: boolean
  save: (command: ManualWidgetCommand) => Promise<void>
}>()
const emit = defineEmits<{
  open: [source: WidgetSource, widget: WidgetView]
  openCalculation: [widget: WidgetView, opener: HTMLElement]
  openGoal: [goal: GoalView, opener: HTMLElement]
  retry: []
  suggest: [text: string]
}>()
const grid = useTemplateRef('grid')
const region = useTemplateRef('overview')
const pending = ref(false)
const actionError = ref('')
const notice = ref('')
const dragTarget = ref<string>()
let pointer: { id: number, x: number, y: number, widgetId: string, button: HTMLElement, moved: boolean } | undefined
let suppressClick = false

function menuButton(widgetId: string | undefined) {
  return grid.value?.querySelector<HTMLElement>(`[data-widget-id="${widgetId}"] [data-testid="widget-menu"]`)
}

async function change(command: ManualWidgetCommand) {
  if (pending.value) return
  const target = props.items?.find(widget => widget.id === command.widgetId)
  if (!target) return
  const index = props.items?.indexOf(target) ?? 0
  pending.value = true
  actionError.value = ''
  notice.value = ''
  try {
    await props.save(command)
    await nextTick()
    const actions = { pin: 'Закрепление обновлено', resize: 'Размер изменён', move: 'Виджет перемещён', remove: 'Виджет убран' }
    notice.value = `${actions[command.op]} · ${target.title}`
    if ((command.op === 'move' || command.op === 'remove') && document.activeElement === document.body && region.value?.offsetParent) {
      const current = props.items?.[Math.min(index, (props.items?.length ?? 0) - 1)]
      const focus = menuButton(command.op === 'move' ? target.id : current?.id) ?? region.value
      focus.focus({ preventScroll: true })
    }
  }
  catch (error) {
    actionError.value = error instanceof Error ? error.message : 'Не удалось сохранить виджет.'
  }
  finally {
    pending.value = false
  }
}

function resize(widget: WidgetView, size: WidgetSize) {
  return change({ op: 'resize', widgetId: widget.id, sectionId: widget.sectionId, expectedVersion: widget.version, size })
}

function move(widgetId: string, destination: number) {
  const items = props.items ?? []
  const current = items.findIndex(widget => widget.id === widgetId)
  const target = items[current]
  if (!target || destination === current || destination < 0 || destination >= items.length) return
  const beforeId = items[destination + (current < destination ? 1 : 0)]?.id ?? null
  return change({ op: 'move', widgetId, sectionId: target.sectionId, expectedVersion: target.version, beforeId })
}

function startPointer(event: PointerEvent) {
  suppressClick = false
  if (pointer || pending.value || !event.isPrimary || event.button !== 0 || !(event.target instanceof Element)
    || (event.pointerType === 'touch' && !props.editing)) return
  const button = event.target.closest<HTMLElement>('[data-testid="widget-menu"]')
  const widgetId = button?.closest<HTMLElement>('[data-widget-id]')?.dataset.widgetId
  if (!button || !widgetId || (props.items?.length ?? 0) < 2) return
  pointer = { id: event.pointerId, x: event.clientX, y: event.clientY, widgetId, button, moved: false }
  button.setPointerCapture(event.pointerId)
}

function movePointer(event: PointerEvent) {
  const current = pointer
  if (!current || event.pointerId !== current.id) return
  if (!current.moved && Math.hypot(event.clientX - current.x, event.clientY - current.y) < 8) return
  current.moved = true
  const target = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('[data-widget-id]')
  dragTarget.value = target && grid.value?.contains(target) ? target.dataset.widgetId : undefined
}

function endPointer(event: PointerEvent) {
  const current = pointer
  if (!current || event.pointerId !== current.id) return
  pointer = undefined
  const target = dragTarget.value
  dragTarget.value = undefined
  if (!current.moved) return
  suppressClick = true
  if (!target || event.type !== 'pointerup') return
  const destination = props.items?.findIndex(widget => widget.id === target) ?? -1
  void move(current.widgetId, destination)
}

function filterClick(event: MouseEvent) {
  if (!suppressClick || !event.detail) return
  suppressClick = false
  event.preventDefault()
  event.stopPropagation()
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
      v-if="items?.length" ref="grid" data-testid="widget-grid" class="widget-grid min-w-0"
      @pointerdown="startPointer" @pointermove="movePointer" @pointerup="endPointer" @pointercancel="endPointer"
      @lostpointercapture="endPointer" @click.capture="filterClick"
    >
      <WidgetCard
        v-for="(widget, index) in items" :key="widget.id"
        :widget="widget" :catalog="catalog" :time-zone="timeZone" :pending="pending" :editing="editing"
        :has-previous="index > 0" :has-next="index < items.length - 1"
        :class="{ 'widget-drop-target': dragTarget === widget.id && pointer?.widgetId !== widget.id }"
        @open="source => emit('open', source, widget)"
        @open-calculation="opener => emit('openCalculation', widget, opener)"
        @resize="size => resize(widget, size)"
        @move="direction => move(widget.id, index + direction)"
        @change="change"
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
  </section>
</template>

<style scoped>
.section-overview { container-type: inline-size; }
.widget-grid {
  --widget-grid-gap: 0.75rem;
  display: flex;
  flex-wrap: wrap;
  gap: var(--widget-grid-gap);
}
.widget-grid > [data-widget-size] { flex: 1 1 var(--widget-card-basis, 100%); }
.widget-drop-target { outline: 2px solid var(--ui-primary); outline-offset: 2px; }
@container (min-width: 312px) {
  .widget-grid > [data-widget-size="small"] { --widget-card-basis: calc((100% - var(--widget-grid-gap)) / 2); }
}
@container (min-width: 600px) {
  .widget-grid > [data-widget-size="small"] { --widget-card-basis: calc((100% - 2 * var(--widget-grid-gap)) / 3); }
  /* Соседние средняя и широкая карточки могут занять один ряд. */
  .widget-grid > [data-widget-size="medium"] { --widget-card-basis: calc((100% - var(--widget-grid-gap)) * 0.42); }
  .widget-grid > [data-widget-size="wide"] { --widget-card-basis: calc((100% - var(--widget-grid-gap)) * 0.58); }
}
</style>
