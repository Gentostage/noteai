<script setup lang="ts">
import type { AgentCallDetails, AgentCallPage, AgentCallView, AgentFilter, AgentIssue } from '#shared/agent-calls'

const props = defineProps<{ timeZone: string, fullscreen: boolean, issue?: AgentIssue }>()
const emit = defineEmits<{ clearIssue: [], undone: [] }>()
const api = useNoteApi()
const filter = ref<AgentFilter>('all')
const filters = [
  { value: 'all', label: 'Все' }, { value: 'writes', label: 'Правки' },
  { value: 'errors', label: 'Ошибки' }, { value: 'slow', label: 'Медленные' },
] as const
const outcomes = { ok: '', error: 'Ошибка', timeout: 'Превышено время ожидания', aborted: 'Вызов прерван' }
const items = shallowRef<AgentCallView[]>([])
const before = ref<string | null>(null)
const loading = ref(false)
const loadError = ref('')
const filterGroup = useTemplateRef('filterGroup')
const id = useId()
let listRequest: AbortController | undefined
let callRequest: AbortController | undefined
let opener: HTMLElement | undefined
const selected = shallowRef<AgentCallView>()
const details = shallowRef<AgentCallDetails>()
const current = computed(() => details.value ?? selected.value)
const detailError = ref('')
const undoError = ref('')
const undoing = ref(false)
const undoIds = new Map<string, string>()
const undoneStatus = useTemplateRef('undoneStatus')
const lifetime = new AbortController()
const clock = computed(() => new Intl.DateTimeFormat('ru-RU', { timeZone: props.timeZone, timeStyle: 'short' }))
const date = computed(() => new Intl.DateTimeFormat('ru-RU', { timeZone: props.timeZone, dateStyle: 'medium' }))
const dateTime = computed(() => new Intl.DateTimeFormat('ru-RU', { timeZone: props.timeZone, dateStyle: 'medium', timeStyle: 'short' }))
const numberFormat = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 })
const duration = (ms: number) => ms < 1000 ? `${ms} мс` : `${numberFormat.format(ms / 1000)} с`
const size = (bytes: number) => bytes < 1024 ? `${bytes} Б` : `${numberFormat.format(bytes / 1024)} КБ`

function time(instant: string) {
  const when = new Date(instant)
  const day = date.value.format(when)
  return day === date.value.format(new Date()) ? clock.value.format(when) : day + ', ' + clock.value.format(when)
}

async function load(cursor = before.value, focus?: HTMLElement) {
  if (listRequest) return
  const query = new URLSearchParams([props.issue ? ['issue', props.issue.id] : ['filter', filter.value]])
  if (cursor) query.set('before', cursor)
  const controller = new AbortController()
  listRequest = controller
  loading.value = true
  loadError.value = ''
  try {
    const page = await api<AgentCallPage>('/agents/calls?' + query, { signal: controller.signal })
    if (controller.signal.aborted) return
    items.value = cursor ? [...items.value, ...page.items] : page.items
    before.value = page.nextBefore
    if (focus && page.items[0]) {
      await nextTick()
      if (!controller.signal.aborted && (document.activeElement === focus || !focus.isConnected)) {
        document.getElementById(id + '-' + page.items[0].id)?.focus()
      }
    }
  }
  catch (error) {
    if (!controller.signal.aborted) loadError.value = error instanceof RequestError ? error.message : 'Не удалось загрузить обращения.'
  }
  finally {
    if (listRequest === controller) {
      listRequest = undefined
      loading.value = false
    }
  }
}

watch([filter, () => props.issue?.id], () => {
  listRequest?.abort()
  listRequest = undefined
  items.value = []
  before.value = null
  void load()
}, { immediate: true })

function clearIssue() {
  emit('clearIssue')
  void nextTick(() => filterGroup.value?.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus())
}

async function readDetails() {
  const call = selected.value
  if (!call || callRequest) return
  const controller = new AbortController()
  callRequest = controller
  detailError.value = ''
  try {
    const data = await api<AgentCallDetails>('/agents/call?' + new URLSearchParams({ id: call.id }), { signal: controller.signal })
    if (!controller.signal.aborted) details.value = data
  }
  catch (error) {
    if (!controller.signal.aborted) detailError.value = error instanceof RequestError ? error.message : 'Не удалось загрузить подробности.'
  }
  finally {
    if (callRequest === controller) callRequest = undefined
  }
}

function openCall(item: AgentCallView, event: MouseEvent) {
  opener = event.currentTarget as HTMLElement
  details.value = undefined
  undoError.value = ''
  selected.value = item
  void readDetails()
}

function close() {
  if (undoing.value) return
  callRequest?.abort()
  callRequest = undefined
  selected.value = undefined
  details.value = undefined
}

function restoreFocus(event: Event) {
  if (!opener?.isConnected) return
  event.preventDefault()
  opener.focus({ preventScroll: true })
}

async function undoEdit() {
  const call = details.value
  if (!call?.groupId || call.undo !== 'available' || undoing.value) return
  const groupId = call.groupId
  undoing.value = true
  undoError.value = ''
  const clientId = undoIds.get(groupId) ?? newUuid()
  undoIds.set(groupId, clientId)
  try {
    await api('/undo', { method: 'POST', notifySelf: true, signal: lifetime.signal, body: { clientId, groupId } })
    if (lifetime.signal.aborted) return
    undoIds.delete(groupId)
    details.value = { ...call, undo: 'undone' }
    emit('undone')
    void nextTick(() => undoneStatus.value?.focus())
  }
  catch (error) {
    if (lifetime.signal.aborted) return
    undoError.value = error instanceof RequestError ? error.message : 'Не удалось отменить правку.'
    if (error instanceof RequestError && error.status === 409) void readDetails()
  }
  finally { undoing.value = false }
}

onBeforeUnmount(() => {
  lifetime.abort()
  listRequest?.abort()
  callRequest?.abort()
})
</script>

<template>
  <div ref="filterGroup" role="group" aria-label="Отбор обращений" class="flex flex-wrap gap-1.5 pt-1 pb-1">
    <UButton
      v-if="issue" type="button" aria-label="Снять фильтр" :aria-description="issue.title" trailing-icon="i-lucide-x"
      class="min-h-11 max-w-full rounded-lg text-start wrap-anywhere" @click="clearIssue"
    >{{ issue.title }}</UButton>
    <template v-else>
      <UButton
        v-for="item in filters" :key="item.value" type="button" :aria-pressed="item.value === filter"
        :color="item.value === filter ? 'primary' : 'neutral'" :variant="item.value === filter ? 'solid' : 'soft'"
        class="min-h-11 rounded-lg" @click="filter = item.value"
      >{{ item.label }}</UButton>
    </template>
  </div>
  <p v-if="loading && !items.length" class="py-3 text-sm text-muted" role="status">Загрузка…</p>
  <p v-else-if="!loadError && !items.length" class="py-3 text-sm text-muted">Обращений пока нет</p>
  <ul v-if="items.length" aria-label="Обращения агентов">
    <li v-for="item in items" :key="item.id">
      <button :id="id + '-' + item.id" type="button" class="agent-row" @click="openCall(item, $event)">
        <span class="min-w-0 flex-1">
          <span class="block text-[15px] font-medium wrap-anywhere text-highlighted">{{ item.title }}</span>
          <span class="block text-[13px] wrap-anywhere text-muted">{{ item.keyName }}</span>
          <span v-if="item.outcome !== 'ok'" class="block text-[13px] wrap-anywhere text-error">{{ item.reason || outcomes[item.outcome] }}</span>
          <span v-else-if="item.gap" class="block text-[13px] wrap-anywhere text-muted">{{ item.gap.wanted }}</span>
        </span>
        <span class="max-w-[35%] shrink-0 text-end text-[13px] wrap-anywhere text-muted tabular-nums">
          <time :datetime="item.startedAt" class="block">{{ time(item.startedAt) }}</time>
          <span class="block">{{ duration(item.durationMs) }}</span>
        </span>
      </button>
    </li>
  </ul>
  <div v-if="loadError" class="flex flex-wrap items-center gap-x-3">
    <p class="py-2 text-sm text-error" role="alert">{{ loadError }}</p>
    <UButton variant="link" class="min-h-11 px-0" @click="load()">Повторить</UButton>
  </div>
  <UButton
    v-if="before !== null && !loadError" variant="link" class="min-h-11 px-0" :loading="loading"
    @click="load(before, $event.currentTarget as HTMLElement)"
  >Показать предыдущие</UButton>

  <UModal
    :open="!!current" :title="current?.title" :fullscreen="fullscreen" :dismissible="!undoing"
    :close="{ disabled: undoing }" :content="{ onCloseAutoFocus: restoreFocus }"
    :ui="{
      content: fullscreen ? 'divide-none rounded-none pt-[env(safe-area-inset-top)]' : 'divide-none max-w-[480px]',
      header: 'min-h-16 py-2', wrapper: 'min-w-0 flex-1', title: 'text-lg font-semibold wrap-anywhere',
      close: 'static size-11 shrink-0 justify-center',
      body: 'min-h-0 overscroll-contain pt-0 pb-[max(1.25rem,env(safe-area-inset-bottom))]',
    }"
    @update:open="!$event && close()"
  >
    <template #body>
      <template v-if="current">
        <dl class="call-details text-sm wrap-anywhere">
          <div><dt>Ключ</dt><dd>{{ current.keyName }}</dd></div>
          <div><dt>Команда</dt><dd>{{ current.tool }}</dd></div>
          <div><dt>Время</dt><dd><time :datetime="current.startedAt">{{ dateTime.format(new Date(current.startedAt)) }}</time></dd></div>
          <div><dt>Заняло</dt><dd>{{ duration(current.durationMs) }}</dd></div>
          <div><dt>Ответ</dt><dd>{{ size(current.responseBytes) }}</dd></div>
          <div v-if="current.collectionName"><dt>Таблица</dt><dd>{{ current.collectionName }}</dd></div>
          <div v-if="current.outcome !== 'ok'">
            <dt>Причина</dt>
            <dd><span v-if="current.code" class="block text-muted">{{ current.code }}</span>{{ current.reason || outcomes[current.outcome] }}</dd>
          </div>
          <template v-if="current.gap">
            <div><dt>Агент хотел</dt><dd>{{ current.gap.wanted }}</dd></div>
            <div><dt>Обход</dt><dd>{{ current.gap.workaround }}</dd></div>
          </template>
          <div v-if="details?.details.length">
            <dt>Изменил</dt>
            <dd>
              <ul class="space-y-1">
                <li v-for="(row, index) in details.details" :key="index">
                  <InlineText :text="row.label" /><template v-if="row.value"> — <InlineText :text="row.value" /></template>
                </li>
              </ul>
            </dd>
          </div>
        </dl>
        <p v-if="!details && !detailError" class="pt-3 text-sm text-muted" role="status">Загрузка подробностей…</p>
        <div v-if="detailError" class="flex flex-wrap items-center gap-x-3">
          <p class="py-2 text-sm text-error" role="alert">{{ detailError }}</p>
          <UButton variant="link" class="min-h-11 px-0" @click="readDetails">Повторить</UButton>
        </div>
        <p v-if="undoError" class="pt-3 text-sm text-error" role="alert">{{ undoError }}</p>
        <div v-if="details?.undo" class="flex justify-end pt-4">
          <UButton v-if="details.undo === 'available'" type="button" color="neutral" variant="ghost" :loading="undoing" @click="undoEdit">
            Отменить правку
          </UButton>
          <p v-else ref="undoneStatus" tabindex="-1" role="status" class="py-2 text-sm text-muted">Отменено</p>
        </div>
      </template>
    </template>
  </UModal>
</template>

<style scoped>
.call-details > div {
  display: grid;
  grid-template-columns: minmax(0, 6.5rem) minmax(0, 1fr);
  gap: 12px;
  padding: 8px 0;
  border-bottom: 1px solid var(--ui-border);
}
.call-details dt { color: var(--ui-text-muted); }
</style>
