<script setup lang="ts">
import { fromDate, toCalendarDate, today } from '@internationalized/date'
import type { EntryResult, NotebookVersion, NotebookVersionDetail, NotebookVersions } from '#shared/planner'
import { RequestError } from '~/composables/useNoteApi'
import { calendarLocale, calendarTime } from '~/utils/plannerCalendar'
import type { NotebookDiff } from '~/utils/notebook-diff-preview'
import { prepareNotebookDiff } from '~/utils/notebook-diff-request'
import NotebookVersionText from './NotebookVersionText.vue'

const props = defineProps<{
  id: string
  title: string
  timeZone: string
  desktop: boolean
  selected?: number
  revision: number
}>()
const emit = defineEmits<{ back: [], select: [version: number], restored: [] }>()
const api = useNoteApi()
const heading = useTemplateRef('heading')
const listPane = useTemplateRef('listPane')
const detailPane = useTemplateRef('detailPane')
const dateId = useId()
const page = shallowRef<NotebookVersions>()
const localVersion = ref(props.selected)
const activeVersion = computed(() => page.value && (props.desktop
  ? localVersion.value ?? page.value.items[0]?.version
  : props.selected))
const oldVersion = computed(() => activeVersion.value !== undefined && activeVersion.value !== page.value?.items[0]?.version)
const showList = computed(() => props.desktop || props.selected === undefined)
const showDetail = computed(() => props.desktop || props.selected !== undefined)
const detailRead = ref(0)
const comparison = shallowRef<NotebookDiff>()
const showTitle = computed(() => comparison.value?.title.some(part => part.kind !== 'same' || part.text !== props.title))
const listLoading = ref(false)
const detailLoading = ref(false)
const listError = ref('')
const moreError = ref(false)
const detailError = ref('')
const restoreError = ref('')
const restoring = ref(false)
const conflict = ref(false)
const reviewedVersion = ref<number>()
const outdated = computed(() => conflict.value || (
  reviewedVersion.value !== undefined && reviewedVersion.value !== page.value?.entryVersion
))
type RestoreAttempt = { id: string, version: number, expectedVersion: number, clientId: string }
const retry = shallowRef<RestoreAttempt>()
const canReview = computed(() => !!comparison.value && !detailLoading.value && !listLoading.value && !listError.value)
const canRestore = computed(() => oldVersion.value && canReview.value && !outdated.value && !restoring.value && !retry.value)
const pageSize = 30
let listRequest: AbortController | undefined
let detailRequest: AbortController | undefined
let disposed = false

const clock = computed(() => calendarTime(props.timeZone))
const groups = computed(() => {
  const current = today(props.timeZone)
  const shortDate = new Intl.DateTimeFormat(calendarLocale, { timeZone: props.timeZone, day: 'numeric', month: 'long' })
  const fullDate = new Intl.DateTimeFormat(calendarLocale, { timeZone: props.timeZone, day: 'numeric', month: 'long', year: 'numeric' })
  const days = new Map<string, { heading: string, items: NotebookVersion[] }>()
  for (const item of page.value?.items ?? []) {
    const instant = new Date(item.at)
    const day = toCalendarDate(fromDate(instant, props.timeZone))
    const key = day.toString()
    const group = days.get(key)
    if (group) group.items.push(item)
    else days.set(key, {
      heading: day.compare(current) === 0 ? 'Сегодня' : (day.year === current.year ? shortDate : fullDate).format(instant),
      items: [item],
    })
  }
  return days
})

async function loadList(append = false) {
  const current = page.value
  const cursor = append ? current?.items.at(-1)?.version : undefined
  if (append && (!current?.more || cursor === undefined || listLoading.value)) return
  listRequest?.abort()
  const controller = new AbortController()
  listRequest = controller
  listLoading.value = true
  listError.value = ''
  moreError.value = false
  const focused = document.activeElement
  try {
    // При внешней правке перечитываем уже раскрытую часть списка с начала.
    const wanted = append ? pageSize : Math.max(pageSize, current?.items.length ?? 0)
    const items: NotebookVersion[] = []
    let before = cursor
    let result: NotebookVersions
    let entryVersion: number | undefined
    do {
      const query = new URLSearchParams({ id: props.id, limit: String(Math.min(pageSize, wanted - items.length)) })
      if (before !== undefined) query.set('before', String(before))
      result = await api<NotebookVersions>('/planner/versions?' + query, { signal: controller.signal })
      if (controller.signal.aborted) return
      if (append && result.entryVersion !== current?.entryVersion) {
        void loadList()
        return
      }
      entryVersion ??= result.entryVersion
      items.push(...result.items)
      before = result.items.at(-1)?.version
    } while (result.more && items.length < wanted && before !== undefined)
    page.value = { items: append && current ? [...current.items, ...items] : items, more: result.more, entryVersion }
    if (!append) detailRead.value++
    else if (items[0] && focused?.matches('.version-more')) {
      await nextTick()
      if (document.activeElement === focused || document.activeElement === document.body) focusVersion(items[0].version)
    }
  }
  catch (error) {
    if (controller.signal.aborted) return
    if (error instanceof RequestError && error.status === 404) {
      page.value = undefined
      listError.value = 'Заметка больше недоступна.'
    }
    else if (append) moreError.value = true
    else listError.value = 'Не удалось загрузить прошлые версии.'
  }
  finally {
    if (listRequest === controller) listLoading.value = false
  }
}

async function loadDetail(version: number | undefined, keepPreview = false) {
  detailRequest?.abort()
  if (!keepPreview) comparison.value = undefined
  detailError.value = ''
  detailLoading.value = version !== undefined
  if (version === undefined) return
  const controller = new AbortController()
  detailRequest = controller
  try {
    const query = new URLSearchParams({ id: props.id, version: String(version) })
    const detail = await api<NotebookVersionDetail>('/planner/version?' + query, { signal: controller.signal })
    if (controller.signal.aborted) return
    const { title, body, previous } = detail
    const result = await prepareNotebookDiff({ title, body, previous }, controller.signal)
    if (!controller.signal.aborted) comparison.value = result
  }
  catch (error) {
    if (controller.signal.aborted) return
    comparison.value = undefined
    detailError.value = error instanceof RequestError && error.status === 404
      ? 'Эта версия больше недоступна. Выберите другую версию.'
      : 'Не удалось загрузить версию.'
  }
  finally {
    if (!controller.signal.aborted) detailLoading.value = false
  }
}

function focusVersion(version: number) {
  listPane.value?.querySelector<HTMLElement>(`[data-version="${version}"]`)?.focus({ preventScroll: true })
}

function selectVersion(version: number) {
  if (!props.desktop) emit('select', version)
  else localVersion.value = version
}

function reviewAgain() {
  if (!canReview.value) return
  reviewedVersion.value = page.value?.entryVersion
  conflict.value = false
}

async function restore() {
  if (restoring.value || disposed) return
  const version = activeVersion.value
  const expectedVersion = reviewedVersion.value
  const attempt = retry.value ?? (canRestore.value && version !== undefined && expectedVersion !== undefined
    ? { id: props.id, version, expectedVersion, clientId: newClientId() }
    : undefined)
  if (!attempt) return
  restoring.value = true
  restoreError.value = ''
  try {
    const { id, version: restoreVersion, expectedVersion, clientId } = attempt
    await api<EntryResult>('/planner/entries', {
      method: 'POST', notifySelf: true,
      body: { clientId, commands: [{ op: 'update', id, expectedVersion, restoreVersion }] },
    })
    if (disposed || props.id !== id) return
    retry.value = undefined
    emit('restored')
  }
  catch (error) {
    if (disposed || props.id !== attempt.id) return
    if (error instanceof RequestError && error.status >= 400 && error.status < 500 && ![408, 429].includes(error.status)) {
      retry.value = undefined
      if (error.status === 409) {
        conflict.value = true
        void loadList()
      }
      else {
        restoreError.value = error.message
        if (error.status === 404) void loadList()
      }
    }
    else {
      retry.value = attempt
      restoreError.value = 'Не удалось получить подтверждение возврата. Повторите запрос.'
    }
  }
  finally {
    if (!disposed && props.id === attempt.id) restoring.value = false
  }
}

watch(() => props.id, () => {
  page.value = undefined
  localVersion.value = props.selected
  reviewedVersion.value = undefined
  restoreError.value = ''
  retry.value = undefined
  restoring.value = conflict.value = false
  void loadList()
})
watch(() => props.revision, () => { void loadList() })
watch(() => props.desktop, (desktop) => {
  if (desktop) localVersion.value = props.selected
})
watch(() => props.selected, async (version, previous) => {
  if (props.desktop) {
    if (version !== undefined) localVersion.value = version
    return
  }
  await nextTick()
  if (version === undefined && previous !== undefined && listPane.value?.querySelector(`[data-version="${previous}"]`)) {
    focusVersion(previous)
  }
  else heading.value?.focus({ preventScroll: true })
})
watch([activeVersion, detailRead], ([version], [previous]) => {
  if (version !== previous) {
    reviewedVersion.value = page.value?.entryVersion
    conflict.value = false
    if (!retry.value) restoreError.value = ''
    detailPane.value?.scrollTo(0, 0)
  }
  void loadDetail(version, version === previous)
})
onMounted(() => {
  void loadList()
  heading.value?.focus({ preventScroll: true })
})
onBeforeUnmount(() => {
  disposed = true
  listRequest?.abort()
  detailRequest?.abort()
})
</script>

<template>
  <main class="versions-view" aria-label="Прошлые версии">
    <Teleport to="#page-actions">
      <UButton
        type="button" icon="i-lucide-chevron-left" variant="ghost" color="neutral" class="size-11 shrink-0 justify-center"
        :aria-label="desktop || selected === undefined ? 'Назад к заметке' : 'Назад к версиям'"
        :title="desktop || selected === undefined ? 'Назад к заметке' : 'Назад к версиям'"
        :disabled="restoring" @click="emit('back')"
      />
      <h1 ref="heading" tabindex="-1" class="page-title flex-1" :title="title">{{ title || 'Без названия' }}</h1>
      <UButton
        v-if="oldVersion && comparison"
        type="button" label="Вернуть эту версию" size="sm" class="version-restore min-h-11 shrink-0"
        :disabled="!canRestore" :loading="restoring" @click="restore"
      />
    </Teleport>
    <div v-if="listError || restoreError || (oldVersion && outdated)" class="version-alerts">
      <UAlert
        v-if="listError" :title="listError" color="error" variant="soft" role="alert"
        :actions="[{ label: 'Повторить', onClick: () => loadList() }]"
      />
      <UAlert
        v-if="restoreError" :title="restoreError" color="error" variant="soft" role="alert"
        :actions="retry ? [{ label: 'Повторить', disabled: restoring, onClick: restore }] : undefined"
      />
      <UAlert
        v-if="oldVersion && outdated && !retry" title="Заметку изменили. Проверьте обновлённую версию перед возвратом."
        color="warning" variant="soft" role="alert"
        :actions="[{ label: 'Продолжить', disabled: !canReview, onClick: reviewAgain }]"
      />
    </div>
    <div class="version-columns" :class="{ 'version-columns-wide': desktop }">
      <section v-show="showList" ref="listPane" class="version-list" aria-label="Список версий">
        <h2 class="version-list-title">Прошлые версии</h2>
        <p v-if="!page && listLoading" class="version-message" role="status">Загрузка…</p>
        <p v-else-if="page && !page.items.length" class="version-message">Прошлых версий пока нет.</p>
        <template v-for="[date, group] in groups" :key="date">
          <h3 :id="`${dateId}-${date}`" class="version-day">{{ group.heading }}</h3>
          <ul>
            <li v-for="item in group.items" :key="item.version">
              <button
                type="button" class="version-list-row" :data-version="item.version" :disabled="restoring"
                :aria-current="item.version === activeVersion ? true : undefined"
                :aria-describedby="`${dateId}-${date}`"
                @click="selectVersion(item.version)"
              >
                <time :datetime="item.at">{{ clock.format(new Date(item.at)) }}</time>
                <span v-if="item.version === page?.items[0]?.version" class="version-badge">сейчас</span>
                <span v-if="item.chat" class="version-badge">чат</span>
              </button>
            </li>
          </ul>
        </template>
        <p v-if="moreError" class="version-message" role="alert">Не удалось загрузить ещё версии.</p>
        <UButton
          v-if="page?.more" type="button" class="version-more" variant="ghost" :disabled="restoring" :loading="listLoading"
          @click="loadList(true)"
        >{{ moreError ? 'Повторить' : 'Ещё' }}</UButton>
      </section>
      <section v-show="showDetail" ref="detailPane" class="version-detail" aria-label="Текст версии" tabindex="0">
        <UAlert
          v-if="detailError" :title="detailError" color="error" variant="soft" role="alert"
          :actions="[{ label: 'Повторить', onClick: () => loadDetail(activeVersion) }]"
        />
        <p v-else-if="!comparison && (detailLoading || listLoading)" class="text-sm text-muted" role="status">Загрузка…</p>
        <article v-if="comparison" class="version-document">
          <NotebookVersionText v-if="showTitle" :parts="comparison.title" heading class="version-title" />
          <h2 v-else-if="!comparison.title.length" class="version-title">Без названия</h2>
          <NotebookVersionText v-if="comparison.body.length" :parts="comparison.body" />
          <p v-else class="text-sm text-muted">В этой версии нет текста.</p>
        </article>
      </section>
    </div>
  </main>
</template>

<style scoped>
.versions-view {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  background: var(--ui-bg);
  padding-bottom: var(--workspace-bottom-inset, 0px);
}

.version-columns {
  display: grid;
  flex: 1;
  min-height: 0;
  grid-template: minmax(0, 1fr) / minmax(0, 1fr);
}

.version-columns-wide {
  grid-template-columns: clamp(10rem, 27%, 11.25rem) minmax(0, 1fr);
}

.version-list,
.version-detail {
  overflow: auto;
  overscroll-behavior: contain;
}

.version-list {
  padding: 8px 8px 24px;
  background: var(--ui-bg-muted);
}

.version-columns-wide .version-list {
  border-inline-end: 1px solid var(--ui-border);
}

.version-list-title {
  padding: 8px 10px 4px;
  color: var(--ui-text-highlighted);
  font-size: 15px;
  font-weight: 650;
}

.version-day,
.version-message {
  padding: 8px 10px 4px;
  color: var(--ui-text-muted);
  font-size: 13px;
}

.version-day {
  font-weight: 500;
}

.version-list-row {
  display: flex;
  gap: 6px;
  align-items: center;
  width: 100%;
  min-height: 44px;
  padding-inline: 10px;
  border-radius: 8px;
  text-align: start;
  font-size: 14px;
  font-variant-numeric: tabular-nums;
}

.version-list-row:hover {
  background: var(--ui-bg-elevated);
}

@media (pointer: fine) {
  .version-columns-wide .version-list-row { min-height: 34px; }
  .version-restore { min-height: 34px; }
}

.version-list-row[aria-current] {
  background: color-mix(in srgb, var(--ui-primary) 14%, var(--ui-bg-muted));
  color: var(--ui-primary);
}

.version-list-row time {
  flex: 1;
}

.version-badge {
  font-size: 12px;
  color: var(--ui-text-muted);
}

.version-detail {
  padding: 16px 18px 48px;
  outline-offset: -2px;
}

.version-columns-wide .version-detail {
  padding-inline: clamp(18px, 2vw, 32px);
}

.version-document {
  max-width: 780px;
  margin-inline: auto;
  color: var(--ui-text);
  font-size: 15px;
  line-height: 1.65;
}

.version-title {
  margin-block-end: 12px;
  color: var(--ui-text-highlighted);
  font-size: 20px;
  font-weight: 650;
  line-height: 1.35;
}

.version-alerts {
  display: grid;
  gap: 8px;
  padding: 8px 12px;
}

@media (max-width: 480px) {
  .version-restore {
    padding-inline: 8px;
    font-size: 12px;
  }
}
</style>
