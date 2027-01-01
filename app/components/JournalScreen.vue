<script setup lang="ts">
import { parseDate } from '@internationalized/date'
import type { JournalEntry, JournalPage } from '#shared/chat'
import { formatCell } from '#shared/format'
import { RequestError } from '~/composables/useNoteApi'

const props = defineProps<{ timeZone: string, fullscreen: boolean, opener?: HTMLElement, revision: number }>()
const open = defineModel<boolean>('open', { required: true })
const api = useNoteApi()
const toast = useToast()
const undoing = ref<string>()
const undoIds = new Map<string, string>()
const items = shallowRef<JournalEntry[]>([])
const totals = shallowRef<JournalPage['days']>({})
const month = shallowRef<JournalPage['month']>()
const before = ref<number | null>(null)
const loading = ref(false)
const failed = ref(false)
const entryId = useId()
let request: AbortController | undefined
let invalidated = false

const days = computed(() => {
  const grouped = new Map<string, JournalEntry[]>()
  for (const item of items.value) {
    const entries = grouped.get(item.day)
    if (entries) entries.push(item)
    else grouped.set(item.day, [item])
  }
  return Array.from(grouped, ([date, entries]) => ({
    date, entries,
    label: formatCell(date, { type: 'date', unit: null }, props.timeZone),
    total: formatJournalTotal(totals.value[date]),
  }))
})

const monthFormat = new Intl.DateTimeFormat('ru-RU', { timeZone: 'UTC', month: 'long' })
const heading = computed(() => {
  if (!month.value) return
  const label = monthFormat.format(parseDate(month.value.start).toDate('UTC'))
  return { label: label[0]!.toLocaleUpperCase('ru-RU') + label.slice(1), total: formatJournalTotal(month.value.total) }
})

const clock = computed(() => new Intl.DateTimeFormat('ru-RU', {
  timeZone: props.timeZone, hour: '2-digit', minute: '2-digit',
}))

async function load(event?: MouseEvent) {
  if (request || !open.value) return
  const cursor = event ? before.value : null
  const control = event?.currentTarget
  const controller = new AbortController()
  request = controller
  loading.value = !!event || !items.value.length
  failed.value = false
  try {
    // Во время набора меняется и содержание уже раскрытого шага.
    // Обновляем все показанные страницы за один проход, сохраняя их ключи.
    const wanted = cursor === null ? Math.max(20, items.value.length) : 20
    const rows: JournalEntry[] = []
    const days: JournalPage['days'] = {}
    let page: JournalPage
    let next = cursor
    do {
      const limit = Math.min(50, wanted - rows.length)
      const query = '/journal?limit=' + limit + (next === null ? '' : '&before=' + next)
      page = await api<JournalPage>(query, { signal: controller.signal })
      if (controller.signal.aborted) return
      rows.push(...page.items)
      Object.assign(days, page.days)
      next = page.nextBefore
    } while (next !== null && rows.length < wanted)
    items.value = cursor === null ? rows : [...items.value, ...rows]
    totals.value = cursor === null ? days : { ...totals.value, ...days }
    before.value = page.nextBefore
    month.value = page.month
    if (cursor !== null && page.items[0] && control === document.activeElement) {
      await nextTick()
      if (open.value) document.getElementById(entryId + '-' + page.items[0].messageId)?.focus()
    }
  }
  catch {
    if (!controller.signal.aborted) failed.value = true
  }
  finally {
    if (request === controller) {
      request = undefined
      loading.value = false
      if (invalidated) {
        invalidated = false
        void load()
      }
    }
  }
}

watch(() => props.revision, () => {
  if (request) invalidated = true
  else void load()
})
watch(open, (shown) => {
  request?.abort()
  request = undefined
  invalidated = false
  loading.value = false
  if (shown) {
    items.value = []
    totals.value = {}
    month.value = undefined
    before.value = null
    void load()
  }
})
onBeforeUnmount(() => request?.abort())

async function undoEdit(entry: JournalEntry) {
  const groupId = entry.manualGroupId
  if (!groupId || undoing.value) return
  undoing.value = groupId
  const clientId = undoIds.get(groupId) ?? newUuid()
  undoIds.set(groupId, clientId)
  try {
    await api('/undo', { method: 'POST', notifySelf: true, body: { clientId, groupId } })
    undoIds.delete(groupId)
    items.value = items.value.map(item => item.manualGroupId === groupId
      ? { ...item, manualGroupId: undefined, outcome: { ...item.outcome, label: 'Отменено' } }
      : item)
    await nextTick()
    document.getElementById(entryId + '-' + entry.messageId)?.focus()
  }
  catch (error) {
    toast.add({ title: error instanceof RequestError ? error.message : 'Не удалось отменить изменение записи', color: 'error' })
  }
  finally { undoing.value = undefined }
}

function restoreFocus(event: Event) {
  if (!props.opener?.isConnected) return
  event.preventDefault()
  props.opener.focus()
}
</script>

<template>
  <UModal
    v-model:open="open" title="Журнал" :fullscreen="fullscreen"
    :content="{ onCloseAutoFocus: restoreFocus }"
    :ui="{
      content: fullscreen
        ? 'divide-none rounded-none pt-[env(safe-area-inset-top)]'
        : 'divide-none max-w-md',
      header: 'min-h-16 gap-3 py-2 ps-[max(1.25rem,env(safe-area-inset-left))] pe-[max(1.25rem,env(safe-area-inset-right))]',
      close: 'static size-11 shrink-0 justify-center outline-primary',
      title: 'text-base',
      body: 'min-h-0 overscroll-contain pt-0 pb-[max(1.25rem,env(safe-area-inset-bottom))] ps-[max(1.25rem,env(safe-area-inset-left))] pe-[max(1.25rem,env(safe-area-inset-right))]',
    }"
  >
    <template #actions>
      <p class="ms-auto min-w-0 text-end text-[13px] leading-5 wrap-anywhere text-muted tabular-nums">
        <template v-if="heading">
          {{ heading.label }} <span v-if="heading.total" data-testid="journal-month-total">{{ heading.total }}</span>
        </template>
      </p>
    </template>
    <template #body>
      <p v-if="loading && !items.length" role="status" class="py-4 text-sm text-muted">Загрузка журнала…</p>
      <p v-if="month && !items.length" class="py-4 text-sm text-muted">Журнал пока пуст.</p>
      <section v-for="day in days" :key="day.date" data-testid="journal-day" class="mt-3 first:mt-0" :aria-labelledby="entryId + '-' + day.date">
        <div class="flex items-baseline justify-between gap-3 pb-1 text-[13px] leading-5 text-muted">
          <h3 :id="entryId + '-' + day.date" class="shrink-0">
            <time :datetime="day.date">{{ day.label }}</time>
          </h3>
          <span v-if="day.total" data-testid="journal-day-total" class="wrap-anywhere text-end tabular-nums">{{ day.total }}</span>
        </div>
        <article
          v-for="item in day.entries" :id="entryId + '-' + item.messageId" :key="item.messageId"
          data-testid="journal-entry" tabindex="-1"
          class="border-b border-default pt-2 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary"
        >
          <p v-if="item.agentName" class="text-[13px] leading-5 wrap-anywhere text-muted">Агент «{{ item.agentName }}»</p>
          <TurnSummary :outcome="item.outcome" :question="item.text">
            <template #prefix>
              <span class="max-w-28 truncate" data-testid="journal-section" :title="item.sectionName ?? 'Главная'">{{ item.sectionName ?? 'Главная' }}</span>
              <span aria-hidden="true">·</span>
              <time :datetime="item.createdAt" class="tabular-nums">{{ clock.format(new Date(item.createdAt)) }}</time>
              <span aria-hidden="true">·</span>
            </template>
            <template v-if="item.manualGroupId" #detailsActions>
              <UButton
                variant="link" color="neutral" class="min-h-11 px-0 text-[13px] outline-primary"
                :loading="undoing === item.manualGroupId" :aria-disabled="!!undoing || undefined" @click="undoEdit(item)"
              >
                Отменить
              </UButton>
            </template>
          </TurnSummary>
        </article>
      </section>
      <UAlert
        v-if="failed" title="Не удалось загрузить журнал" color="error" variant="soft" class="mt-3"
        :actions="[{ label: 'Повторить', onClick: () => load() }]"
      />
      <UButton
        v-if="before !== null && !failed" type="button" variant="link" color="neutral"
        class="mt-2 min-h-11 min-w-11 px-0 text-muted outline-primary hover:text-highlighted"
        :aria-disabled="loading || undefined" @click="load"
      >
        {{ loading ? 'Загрузка…' : 'Показать предыдущие' }}
      </UButton>
    </template>
  </UModal>
</template>
