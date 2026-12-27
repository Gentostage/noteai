<script setup lang="ts">
import type { DropdownMenuItem } from '@nuxt/ui'
import type { SectionMeta } from '#shared/model'
import { entryLines, type EntryCommand, type EntryDetail, type EntryExtension, type EntryPeriod } from '#shared/planner'
import { entryDirty, entryValidation, type EntryDraft, type EntryFields } from '~/composables/useEntryDrafts'
import type { EntryTarget } from '~/composables/usePlannerPages'
import { calendarPeriod, calendarTime } from '~/utils/plannerCalendar'
import { quickNoteDaysLeft } from '~/utils/quickNote'

const props = defineProps<{
  target: EntryTarget
  back: string
  sections: SectionMeta[]
  timeZone: string
  revision: number
  store: ReturnType<typeof useEntryDrafts>
}>()
const emit = defineEmits<{
  identify: [id: string, key: string]
  open: [target: EntryTarget, name: string]
  back: []
  changed: []
}>()
const api = useNoteApi()
const draft = shallowRef<EntryDraft>()
const detail = shallowRef<EntryDetail>()
const editor = useTemplateRef('editor')
const backButton = useTemplateRef('backButton')
const dateButton = useTemplateRef('dateButton')
const timeButton = useTemplateRef('timeButton')
const chooseTime = ref(false)
const titleBox = useTemplateRef('titleBox')
const textBox = useTemplateRef('textBox')
const conflict = useTemplateRef('conflict')
const failed = ref('')
const modal = ref<'date' | 'parent' | 'order' | 'label' | 'delete'>()
const problem = shallowRef<RequestError>()
const extension = computed(() => problem.value?.details?.extension)
const accepted: EntryExtension['command'][] = []
let proposedDate: EntryPeriod | undefined
let proposedMove: EntryCommand | undefined
const { send, pending } = useEntryAction(() => emit('changed'))
const dirty = computed(() => !!draft.value && entryDirty(draft.value))
const validation = computed(() => draft.value && (draft.value.id || dirty.value) ? entryValidation(draft.value.values) : '')
const manageable = computed(() => !!draft.value?.id && !draft.value.busy && !pending.value && !dirty.value)
const values = computed(() => draft.value?.values)
const label = computed(() => props.sections.find(section => section.id === draft.value?.labelSectionId)?.name)
const clock = computed(() => calendarTime(props.timeZone))
const period = computed(() => values.value && calendarPeriod(values.value, clock.value))
const name = computed(() => values.value?.title || values.value?.body.split(/\r?\n/)[0]?.slice(0, 60) || 'Запись')
const lines = computed(() => values.value?.checkedLines ? entryLines(values.value.body) : [])
const checked = computed(() => new Set(values.value?.checkedLines))
const now = useQuickNoteClock(() => [draft.value?.expiresAt ?? null], props.timeZone)
const days = computed(() => quickNoteDaysLeft(draft.value?.expiresAt ?? null, props.timeZone, now.value))
const expired = computed(() => !!draft.value?.expiresAt && days.value === 0)
const expiresText = computed(() => {
  const count = days.value
  const word = new Intl.PluralRules('ru').select(count)
  return `Исчезнет через ${count} ${word === 'one' ? 'день' : word === 'few' ? 'дня' : 'дней'}`
})
let request: AbortController | undefined
watch(expired, (value) => { if (value) void load() })

function edit(patch: Partial<EntryFields>) {
  if (!draft.value || pending.value || expired.value) return
  props.store.update(draft.value, patch)
}

function toggle(index: number) {
  const next = new Set(checked.value)
  if (next.has(index)) next.delete(index)
  else next.add(index)
  edit({ checkedLines: [...next].sort((a, b) => a - b) })
}

const extraLine = ref('')
const adding = ref(false)
const lineInput = useTemplateRef('lineInput')
async function addLine() {
  const value = extraLine.value.trim()
  if (values.value && value) {
    const body = values.value.body
    edit({ body: body + (body && !body.endsWith('\n') ? '\n' : '') + value })
    extraLine.value = ''
  }
  adding.value = true
  await nextTick()
  lineInput.value?.inputRef?.focus()
}

async function load(initial = false) {
  const id = draft.value?.id ?? props.target.id
  if (!id || pending.value || draft.value?.busy) return
  request?.abort()
  const controller = new AbortController()
  request = controller
  failed.value = ''
  try {
    const data = await api<EntryDetail>('/planner/entries?' + new URLSearchParams({ id }), { signal: controller.signal })
    if (controller.signal.aborted) return
    if (!draft.value) draft.value = props.store.begin(data.entry.parentId, data.entry)
    else props.store.reconcile(draft.value, data.entry)
    detail.value = data
    if (initial) {
      await nextTick()
      const childId = props.target.focusChildId
      const child = childId && editor.value?.querySelector<HTMLElement>(`[data-open-entry="${CSS.escape(childId)}"]`)
      if (child) child.focus()
      else backButton.value?.$el.focus({ preventScroll: true })
    }
  }
  catch (error) {
    if (controller.signal.aborted) return
    if (draft.value && error instanceof RequestError && error.status === 404) {
      props.store.reconcile(draft.value, null)
      return
    }
    failed.value = error instanceof RequestError ? error.message : 'Не удалось загрузить запись.'
  }
}

onMounted(async () => {
  const { id, parentId, day, startAt, endAt, draftKey } = props.target
  const local = props.store.drafts.value.find(item => draftKey === item.key || (id && item.id === id))
  if (local) {
    draft.value = local
    backButton.value?.$el.focus()
    await load()
    void props.store.flush(local)
  }
  else if (id) await load(true)
  else {
    const fresh = props.store.begin(parentId ?? null)
    // Выбор дня сам по себе ещё не создаёт запись или черновик.
    if (day) fresh.base.startDate = fresh.values.startDate = day
    if (startAt) fresh.base.startAt = fresh.values.startAt = startAt
    if (endAt) fresh.base.endAt = fresh.values.endAt = endAt
    draft.value = fresh
    await nextTick()
    titleBox.value?.textareaRef?.focus()
  }
})
onBeforeUnmount(() => {
  request?.abort()
  const item = draft.value
  if (!item) return
  if (!item.id && !item.pending && !item.busy && !item.values.title.trim() && !item.values.body.trim()) props.store.discard(item)
  else props.store.release(item)
})
watch(() => draft.value?.id, (id) => {
  if (id && draft.value && !props.target.id) emit('identify', id, draft.value.key)
})
// Пока выбирается период, сохраняем исходную версию. Чужая правка вызовет обычный конфликт.
watch(() => props.revision, () => { if (modal.value !== 'date') void load() })
watch(() => draft.value?.conflict, async (value) => {
  if (!value) return
  void textBox.value?.finish()
  await nextTick()
  conflict.value?.$el.focus()
})
function snapshot(fields: EntryFields) {
  const state = fields.done === null ? '' : fields.done ? 'Выполнено' : 'Не выполнено'
  const ticks = fields.checkedLines?.length ? 'Отмечено пунктов ' + fields.checkedLines.length : ''
  return { title: fields.title, text: fields.body, details: [calendarPeriod(fields, clock.value), state, ticks].filter(Boolean) }
}
async function resolve(local: boolean) {
  if (!draft.value) return
  await props.store.resolve(draft.value, local)
  if (!local && !draft.value.id) emit('back')
  else {
    await load()
    backButton.value?.$el.focus()
  }
}

function clearProblem() {
  problem.value = undefined
  accepted.length = 0
  proposedDate = undefined
  proposedMove = undefined
}
function openDates(time = false) {
  request?.abort()
  chooseTime.value = time
  modal.value = 'date'
}
watch(modal, (value, previous) => {
  clearProblem()
  if (!value && previous === 'date') void nextTick(() => {
    const target = chooseTime.value && timeButton.value ? timeButton.value : dateButton.value
    target?.$el.focus({ preventScroll: true })
    void load()
  })
})

async function retry() {
  const current = draft.value
  if (!current) return
  const error = await props.store.flush(current)
  // При выборе времени до ввода заголовка границы впервые проверит автосохранение.
  if (error?.details?.extension && !modal.value && current === draft.value) {
    openDates()
    await nextTick()
    const { startAt, endAt, startDate, endDate } = current.values
    proposedDate = { startAt, endAt, startDate, endDate }
    problem.value = error
  }
}

async function saveDate(period: EntryPeriod, extending = false) {
  const current = draft.value
  if (!current || current.busy || pending.value) return
  if (!extending) clearProblem()
  const { startAt, endAt, startDate, endDate } = current.values
  edit(period)
  const error = extending ? await props.store.extend(current, accepted) : await props.store.flush(current)
  if (error && !current.conflict && !current.pending) {
    // Отклонённый период остаётся в диалоге. При его закрытии черновик не повторяет неверную правку.
    edit({ startAt, endAt, startDate, endDate })
    proposedDate = period
    problem.value = error
    return
  }
  modal.value = undefined
}

async function perform(command: EntryCommand, extending = false) {
  if (!manageable.value) return
  if (!extending) clearProblem()
  request?.abort()
  const result = await send([command, ...accepted], (error) => {
    proposedMove = command
    problem.value = error
  })
  if (!result && problem.value) return
  modal.value = undefined
  if (result && (command.op === 'delete' || command.op === 'restore')) emit('back')
  else await load()
}
function extend() {
  if (!extension.value || pending.value || draft.value?.busy) return
  accepted.push(extension.value.command)
  problem.value = undefined
  if (proposedDate) void saveDate(proposedDate, true)
  else if (proposedMove) void perform(proposedMove, true)
}
function act(op: 'keep' | 'delete' | 'restore') {
  const current = draft.value
  if (current?.id) void perform({ op, id: current.id, expectedVersion: current.version })
}

const menu = computed<DropdownMenuItem[][]>(() => {
  const current = draft.value!
  const actions: DropdownMenuItem[] = [
    { label: 'Дата и время', onSelect: () => openDates() },
    { label: current.values.done === null ? 'Сделать делом' : 'Убрать галочку дела',
      onSelect: () => edit({ done: current.values.done === null ? false : null }) },
  ]
  if (current.values.checkedLines) actions.push({ label: 'Изменить список', onSelect: () => { void textBox.value?.startEditing() } })
  if (!current.id) return [actions]
  const placement: DropdownMenuItem[] = [
    { label: 'Переместить', disabled: !manageable.value, onSelect: () => { modal.value = 'parent' } },
  ]
  if (!current.expiresAt) placement.push({ label: 'Изменить порядок', disabled: !manageable.value, onSelect: () => { modal.value = 'order' } })
  if (!current.parentId && (props.sections.length || current.labelSectionId)) {
    placement.push({ label: 'Метка раздела', disabled: !manageable.value, onSelect: () => { modal.value = 'label' } })
  }
  return [actions, placement, [
    { label: 'Удалить', color: 'error', disabled: !manageable.value, onSelect: () => { modal.value = 'delete' } },
  ]]
})
</script>

<template>
  <main ref="editor" class="flex min-h-0 min-w-0 flex-col bg-default pb-[env(safe-area-inset-bottom)]" aria-label="Запись ежедневника" data-testid="planner-editor">
    <header class="shrink-0 border-b border-default px-4 lg:px-6">
      <div class="mx-auto flex min-h-11 max-w-[880px] items-center justify-between gap-2 sm:min-h-14">
        <UButton ref="backButton" icon="i-lucide-chevron-left" variant="link" class="-ms-2 min-h-11 max-w-[45%] gap-0.5 px-2" @click="emit('back')">
          <span class="truncate">{{ back }}</span>
        </UButton>
        <DocumentStatus
          v-if="draft && !expired" :draft="draft" :dirty="dirty" :validation="validation" :online="store.online.value"
          class="ms-auto flex-1" status-test-id="entry-save-status" @retry="retry"
        />
        <UDropdownMenu v-if="draft && !expired && !draft.conflict" :items="menu" :content="{ align: 'end' }">
          <UButton aria-label="Действия с записью" icon="i-lucide-ellipsis" variant="ghost" color="neutral" class="-me-2 size-11 shrink-0 justify-center" />
        </UDropdownMenu>
      </div>
    </header>
    <div class="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-6 lg:px-6">
      <div class="mx-auto max-w-[880px] pt-3">
        <UAlert
          v-if="failed" :title="failed" color="error" variant="soft"
          :actions="[{ label: 'Повторить', onClick: () => load(true) }]"
        />
        <template v-if="draft && values">
          <DocumentConflict
            v-if="draft.conflict" ref="conflict" tabindex="-1" data-testid="entry-conflict"
            :local="snapshot(values)" :remote="draft.conflict.remote && snapshot(draft.conflict.remote)"
            :busy="draft.busy" :error="draft.error" @resolve="resolve"
          />
          <div :inert="!!draft.conflict || pending || expired">
            <div class="flex items-start">
              <UCheckbox
                v-if="values.done !== null" :model-value="values.done" aria-label="Дело выполнено"
                class="-ms-3" :ui="plannerCheck"
                @update:model-value="edit({ done: $event === true })"
              />
              <UTextarea
                ref="titleBox" :model-value="values.title" placeholder="Заголовок" aria-label="Заголовок"
                :rows="1" autoresize :maxlength="300" variant="none" class="min-w-0 flex-1"
                :ui="{ base: 'min-h-11 resize-none px-0 py-2 text-xl! font-semibold tracking-tight text-highlighted focus-visible:ring-2 focus-visible:ring-primary' }"
                @update:model-value="edit({ title: String($event) })" @keydown.enter.prevent="textBox?.startEditing()"
              />
            </div>
            <div class="flex min-w-0 items-center gap-3 text-sm text-muted">
              <UButton
                ref="dateButton" variant="link" class="min-h-11 min-w-0 px-0 text-start wrap-anywhere" data-testid="planner-set-date"
                @click="openDates()"
              >{{ period || 'Дата и время' }}</UButton>
              <UButton
                v-if="values.startDate" ref="timeButton" variant="link" class="min-h-11 shrink-0 px-0"
                @click="openDates(true)"
              >Задать время</UButton>
              <span v-if="label" class="min-w-0 truncate">{{ label }}</span>
            </div>
            <DocumentText ref="textBox" label="Текст записи" :text="values.body" phones @edit="edit({ body: $event })">
              <template v-if="values.checkedLines" #default>
                <div v-for="(line, index) in lines" :key="index" class="flex min-h-11 items-center gap-1 border-b border-default text-[15px]">
                  <UCheckbox
                    :aria-label="line" :model-value="checked.has(index)"
                    class="-ms-3" :ui="plannerCheck"
                    @update:model-value="toggle(index)"
                  />
                  <PhoneText :text="line" class="min-w-0 wrap-anywhere" :class="checked.has(index) && 'text-muted line-through'" />
                </div>
                <form v-if="adding" class="mt-1 flex gap-1" @submit.prevent="addLine">
                  <UInput ref="lineInput" v-model="extraLine" aria-label="Новый пункт" class="min-w-0 flex-1" @keydown.esc="adding = false" />
                  <UButton type="submit" variant="link" :disabled="!extraLine.trim()">Добавить</UButton>
                </form>
                <UButton v-else variant="link" class="px-0" @click="addLine">Добавить</UButton>
              </template>
            </DocumentText>
            <template v-if="!draft.expiresAt && draft.id && detail">
              <h2 v-if="detail.children.length" class="mt-2 mb-1 text-[13px] text-muted">
                Подзаписи<span v-if="detail.entry.taskCount">, {{ detail.entry.doneCount }} из {{ detail.entry.taskCount }}</span>
              </h2>
              <PlannerRow
                v-for="child in detail.children" :key="child.id" :entry="child" :sections="sections" :time-zone="timeZone"
                @open="emit('open', { id: $event }, name)" @changed="emit('changed')"
              />
              <UButton
                v-if="detail.path.length < 4" variant="link" class="px-0"
                @click="emit('open', { parentId: draft.id, day: values.startDate ?? undefined, startAt: values.startAt ?? undefined }, name)"
              >Добавить подзапись</UButton>
            </template>
          </div>
        </template>
      </div>
    </div>
    <footer v-if="draft?.expiresAt" class="shrink-0 border-t border-default px-4 lg:px-6">
      <div class="mx-auto flex min-h-12 max-w-[880px] items-center justify-between gap-2">
        <UButton v-if="expired" variant="link" class="px-0" :disabled="!manageable" @click="act('restore')">Вернуть</UButton>
        <template v-else>
          <UButton variant="link" class="px-0" :disabled="!manageable" @click="act('keep')">Оставить</UButton>
          <span class="text-[13px] text-muted">{{ expiresText }}</span>
        </template>
      </div>
    </footer>
    <PlannerDates
      v-if="modal === 'date' && values" :time-zone="timeZone" :period="values" :choose-time="chooseTime"
      :busy="draft?.busy" :problem="problem?.message" :extension="extension?.label"
      @close="modal = undefined" @save="saveDate" @clear-problem="clearProblem" @extend="extend"
    />
    <UModal v-else-if="modal === 'delete'" open title="Удалить запись?" :ui="{ content: 'max-w-sm' }" @update:open="!$event && (modal = undefined)">
      <template #body>
        <p v-if="detail?.children.length" class="mb-3 text-sm">Вместе с ней удалятся все подзаписи.</p>
        <div class="flex justify-end gap-2">
          <UButton variant="ghost" color="neutral" @click="modal = undefined">Отмена</UButton>
          <UButton color="error" :loading="pending" @click="act('delete')">Удалить</UButton>
        </div>
      </template>
    </UModal>
    <PlannerPlacement
      v-else-if="modal && modal !== 'date' && draft?.id && draft.version" :id="draft.id" :mode="modal" :parent-id="draft.parentId"
      :sections="sections" :version="draft.version" :busy="pending" :problem="problem?.message" :extension="extension?.label"
      @close="modal = undefined" @save="perform" @extend="extend"
    />
  </main>
</template>
