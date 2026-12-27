<script setup lang="ts">
import { formatCell, formatDecimal } from '#shared/format'
import type { GoalDetail, GoalRecord, GoalView } from '#shared/goals'
import { RequestError } from '~/composables/useNoteApi'

const props = defineProps<{
  initial: GoalView
  back: string
  opener: HTMLElement
  fullscreen: boolean
  revision: number
  timeZone: string
}>()
const emit = defineEmits<{
  close: []
  edit: []
  removed: []
  record: [id: string]
}>()
const api = useNoteApi()
const open = ref(true)
const detail = shallowRef<GoalDetail>()
const goal = computed(() => detail.value?.goal ?? props.initial)
const exceeded = computed(() => goal.value.direction === 'atMost' && !goal.value.met)
const failed = ref('')
const loading = ref(false)
const removing = ref(false)
const schedule = useTimeBoundary(() => { void load() }, 'sse')
const clientId = newClientId()
const menu = [
  { label: 'Изменить через чат', onSelect: () => leave(() => emit('edit')) },
  { label: 'Убрать цель', onSelect: remove, color: 'error' as const },
]
let request: AbortController | undefined
let destination: (() => void) | undefined

function recordInfo(record: GoalRecord) {
  const date = record.date && formatCell(record.date, { type: record.date.length === 10 ? 'date' : 'datetime', unit: null }, props.timeZone)
  return [date, record.value && goalValue(goal.value, record.value)].filter(Boolean).join(', ')
}

async function load(offset = 0) {
  if (!open.value || removing.value) return
  request?.abort()
  const controller = new AbortController()
  request = controller
  loading.value = true
  failed.value = ''
  try {
    const page = await api<GoalDetail>('/goals/detail', {
      method: 'POST', body: { goalId: props.initial.id, offset }, signal: controller.signal,
    })
    if (controller.signal.aborted) return
    if (offset && detail.value) page.records = [...detail.value.records, ...page.records]
    detail.value = page
    schedule(timeBoundary(page))
  }
  catch (error) {
    if (!controller.signal.aborted) failed.value = error instanceof RequestError ? error.message : 'Не удалось обновить цель.'
  }
  finally {
    if (!controller.signal.aborted) loading.value = false
  }
}

async function remove() {
  if (removing.value) return
  removing.value = true
  request?.abort()
  try {
    await api('/plan', {
      method: 'POST',
      body: { clientId, commands: [{ op: 'removeGoal', goalId: goal.value.id, expectedVersion: goal.value.version }] },
    })
    leave(() => emit('removed'))
  }
  catch (error) {
    failed.value = error instanceof RequestError ? error.message : 'Не удалось убрать цель. Проверьте подключение.'
    loading.value = false
  }
  finally { removing.value = false }
}

function leave(next?: () => void) {
  destination = next
  open.value = false
}

function afterLeave() {
  if (destination) destination()
  else if (props.opener.isConnected) props.opener.focus({ preventScroll: true })
  emit('close')
}

function pop() { if (open.value) leave() }

watch(() => props.revision, () => { void load() })
watch(open, (shown) => {
  if (!shown && window.history.state?.noteaiGoal === props.initial.id) window.history.back()
})
onMounted(() => {
  window.history.pushState({ ...window.history.state, noteaiGoal: props.initial.id }, '')
  window.addEventListener('popstate', pop, { once: true })
  void load()
})
onBeforeUnmount(() => {
  request?.abort()
  window.removeEventListener('popstate', pop)
})
</script>

<template>
  <UModal
    v-model:open="open" :title="goal.name" :fullscreen="fullscreen" :dismissible="!removing" :close="false"
    :content="{ onCloseAutoFocus: (event: Event) => event.preventDefault() }"
    :ui="{
      content: fullscreen ? 'divide-none rounded-none pt-[env(safe-area-inset-top)]' : 'divide-none max-w-lg',
      header: 'min-h-0 flex-col-reverse items-stretch gap-0 p-0 sm:px-0',
      wrapper: 'px-4 pt-3 sm:px-5', title: 'wrap-anywhere text-xl',
      body: 'min-h-0 overscroll-contain p-0 sm:p-0',
    }"
    @after:leave="afterLeave"
  >
    <template #actions>
      <header class="flex shrink-0 items-center justify-between gap-2 border-b border-default px-2">
        <UButton
          class="min-h-11 min-w-0 px-1" variant="link" aria-label="Назад" icon="i-lucide-chevron-left"
          :disabled="removing" @click="leave()"
        ><span class="truncate">{{ back }}</span></UButton>
        <UDropdownMenu :items="menu" :content="{ align: 'end' }">
          <UButton
            aria-label="Меню цели" class="size-11 shrink-0 justify-center" color="neutral" variant="ghost"
            icon="i-lucide-ellipsis" :loading="removing"
          />
        </UDropdownMenu>
      </header>
    </template>
    <template #body>
      <div class="px-4 pt-1 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:px-5">
        <p class="mt-2 flex flex-wrap items-baseline gap-x-2 tabular-nums">
          <strong class="text-3xl font-semibold wrap-anywhere text-highlighted">{{ goalValue(goal) }}</strong>
          <span class="wrap-anywhere text-muted">из {{ formatDecimal(goal.target) }}</span>
        </p>
        <p class="mt-1 text-sm wrap-anywhere" :class="exceeded ? 'text-error' : 'text-muted'">{{ goalStatus(goal) }}</p>
        <UAlert
          v-if="failed" :title="failed" color="error" variant="soft" class="mt-4"
          :actions="[{ label: 'Обновить', onClick: () => load() }]"
        />
        <template v-if="detail">
          <GoalHistory v-if="detail.history.length > 1" :goal="goal" :history="detail.history" />
          <template v-if="detail.records.length">
            <h2 class="mt-5 text-[13px] text-muted">Записи</h2>
            <button
              v-for="record in detail.records" :key="record.id" type="button" data-testid="goal-record"
              class="flex min-h-11 w-full items-baseline justify-between gap-x-3 border-b border-default py-2.5 text-start text-sm hover:bg-muted"
              @click="leave(() => emit('record', record.id))"
            >
              <span class="min-w-0 wrap-anywhere text-highlighted">{{ record.label }}</span>
              <span class="max-w-[65%] text-end text-[13px] tabular-nums wrap-anywhere text-muted">{{ recordInfo(record) }}</span>
            </button>
            <UButton
              v-if="detail.nextOffset" class="-ms-2 min-h-11" variant="link" :loading="loading"
              @click="load(detail.nextOffset)"
            >Показать ещё</UButton>
          </template>
        </template>
        <p v-else-if="loading" role="status" class="mt-6 text-sm text-muted">Загрузка…</p>
      </div>
    </template>
  </UModal>
</template>
