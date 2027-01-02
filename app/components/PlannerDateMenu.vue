<script setup lang="ts">
import { today } from '@internationalized/date'
import { entryTitle, type EntryPeriod, type EntryPreview, type EntryExtension } from '#shared/planner'
import { movePeriod, type MoveTarget } from '#shared/planner-move'

const props = defineProps<{
  entry: EntryPreview
  timeZone: string
  label: string
  disabled?: boolean
}>()
const emit = defineEmits<{ changed: [] }>()
const { send, pending } = useEntryAction(() => emit('changed'))
const trigger = useTemplateRef('trigger')
const menu = ref<'presets' | 'manual'>()
const source = shallowRef<EntryPreview>()
const problem = ref('')
const extension = shallowRef<EntryExtension>()
const accepted: EntryExtension['command'][] = []
let proposed: EntryPeriod | undefined

const dateFormat = new Intl.DateTimeFormat('ru-RU', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' })
const presets = shallowRef<{ label: string, date: string, caption: string }[]>([])
const title = computed(() => entryTitle(props.entry))
const dateFormatLabel = computed(() => props.label || (props.entry.startDate ? 'Весь день' : 'Без даты'))

function open() {
  if (props.disabled) return
  source.value = props.entry
  const day = today(props.timeZone)
  const weekday = (day.toDate('UTC').getUTCDay() + 6) % 7
  presets.value = [
    { label: 'Сегодня', days: 0 }, { label: 'Завтра', days: 1 },
    { label: 'В субботу', days: ((5 - weekday + 6) % 7) + 1 },
    { label: 'В понедельник', days: 7 - weekday },
  ].map(({ label, days }) => {
    const date = day.add({ days })
    return { label, date: date.toString(), caption: dateFormat.format(date.toDate('UTC')) }
  })
  menu.value = 'presets'
}

function clearProblem() {
  problem.value = ''
  extension.value = undefined
  accepted.length = 0
  proposed = undefined
}

function close() {
  if (pending.value) return
  menu.value = undefined
  clearProblem()
  void nextTick(() => trigger.value?.$el.focus({ preventScroll: true }))
}

async function save(period: EntryPeriod, extending = false) {
  const entry = source.value
  if (!entry || pending.value) return
  if (!extending) clearProblem()
  proposed = period
  const result = await send([{ op: 'update', id: entry.id, expectedVersion: entry.version, ...period }, ...accepted], (error) => {
    problem.value = error.message
    extension.value = error.details?.extension
  })
  if (result) close()
}

function extend() {
  if (!extension.value || !proposed || pending.value) return
  accepted.push(extension.value.command)
  problem.value = ''
  extension.value = undefined
  void save(proposed, true)
}

function move(target: MoveTarget) {
  if (!source.value || pending.value) return
  clearProblem()
  try { void save(movePeriod(source.value, target, props.timeZone)) }
  catch (error) {
    problem.value = error instanceof Error ? error.message : 'Не удалось выбрать дату.'
  }
}

function openManual() {
  clearProblem()
  menu.value = 'manual'
}
</script>

<template>
  <UButton
    ref="trigger" type="button" color="neutral" variant="ghost" class="min-h-11 min-w-11 max-w-[36%] shrink-0 justify-end px-1.5 text-end text-[13px] text-muted wrap-anywhere tabular-nums"
    :aria-label="`Перенести «${title}», ${dateFormatLabel}`" :title="dateFormatLabel" :disabled="disabled"
    aria-haspopup="dialog" :aria-expanded="!!menu" @click="open"
  >
    <span v-if="label">{{ label }}</span>
    <UIcon v-else name="i-lucide-calendar" class="size-4" aria-hidden="true" />
  </UButton>
  <UModal
    v-if="menu === 'presets'" open :title :description="'Выберите дату переноса'" :dismissible="!pending"
    :close="{ disabled: pending }"
    :ui="{
      content: 'max-w-sm max-[820px]:inset-x-0 max-[820px]:w-full max-[820px]:top-auto max-[820px]:bottom-0 max-[820px]:max-w-none max-[820px]:translate-x-0 max-[820px]:translate-y-0 max-[820px]:rounded-b-none',
      description: 'sr-only', header: 'px-4 sm:px-5', body: 'px-4 pt-1 pb-4 sm:px-5 sm:pt-1',
    }" @update:open="!$event && close()"
  >
    <template #body>
      <button
        v-for="preset in presets" :key="preset.label" type="button" :disabled="pending"
        class="flex min-h-11 w-full items-center justify-between gap-2 rounded-sm border-b border-default text-start text-sm hover:bg-elevated disabled:opacity-50"
        @click="move({ kind: 'date', date: preset.date })"
      >
        {{ preset.label }}
        <span class="text-muted">{{ preset.caption }}</span>
      </button>
      <UButton
        type="button" variant="ghost" color="neutral" :disabled="pending"
        class="min-h-11 w-full justify-start border-b border-default px-0"
        @click="openManual"
      >Выбрать дату и время</UButton>
      <UButton
        v-if="source?.startAt || source?.startDate" type="button" variant="ghost" color="neutral"
        :disabled="pending" class="min-h-11 w-full justify-start px-0" @click="move({ kind: 'undated' })"
      >Убрать дату</UButton>
      <p v-if="problem" role="alert" class="mt-2 text-sm text-error">{{ problem }}</p>
      <UButton
        v-if="extension" type="button" variant="link" class="min-h-11 justify-start px-0 text-start wrap-anywhere"
        :disabled="pending" @click="extend"
      >{{ extension.label }}</UButton>
    </template>
  </UModal>
  <PlannerDates
    v-else-if="menu === 'manual' && source" :period="source" :time-zone="timeZone" :busy="pending"
    :problem="problem" :extension="extension?.label" @save="save" @close="close" @clear-problem="clearProblem" @extend="extend"
  />
</template>
