<script setup lang="ts">
import type { GoalView } from '#shared/goals'
import type { Session } from '#shared/model'
import type { WidgetSource, WidgetView } from '#shared/widgets'
import { overviewTab } from '~/composables/useWorkspaceSection'

const props = defineProps<{
  active: ReturnType<typeof useWorkspaceSection>
  data: ReturnType<typeof useWorkspaceData>
  session: Session
}>()
const emit = defineEmits<{
  open: [source: WidgetSource, widget: WidgetView]
  openCalculation: [widget: WidgetView, opener: HTMLElement]
  openGoal: [goal: GoalView, opener: HTMLElement]
  suggest: [text: string]
}>()
const {
  catalog, section, collections, collection, fields, tabId, selectTab, overviewEditing, widgetSource, requestedRecordId,
} = props.active
const { overview, overviewError, revision, failure, refresh, refreshOverview, invalidateOverview, saveWidget } = props.data
const records = useTemplateRef('records')
const addRecordButton = useTemplateRef('addRecordButton')
const sectionBody = useTemplateRef('sectionBody')
const sectionTabs = useTemplateRef('sectionTabs')
const creation = shallowRef<{ kind: 'table' | 'goal', sectionId: string, opener: HTMLElement }>()
const tabs = computed(() => [
  { label: 'Обзор', value: overviewTab },
  ...collections.value.map(c => ({ label: c.name, value: c.id })),
])

async function changeTab(value: string | number) {
  if (records.value && !await records.value.finishEdit()) return
  selectTab(value)
}

function selectedTab() {
  return sectionTabs.value?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
}

function scrollToTab() {
  if (sectionBody.value) sectionBody.value.scrollTop = 0
  selectedTab()?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
}

function focusTab() {
  selectedTab()?.focus({ preventScroll: true })
}

async function openCreate(opener: HTMLElement, kind: 'table' | 'goal' = 'table') {
  const id = section.value?.id
  if (!id || (records.value && !await records.value.finishEdit()) || section.value?.id !== id) return
  creation.value = { kind, sectionId: id, opener }
}

function closeCreate(id?: string) {
  const opener = creation.value?.opener
  creation.value = undefined
  if (id && collections.value.some(table => table.id === id)) {
    selectTab(id)
    void nextTick(focusTab)
  }
  else if (opener?.isConnected) opener.focus({ preventScroll: true })
  else focusTab()
}

async function refreshAfterTableAction() {
  const opened = collection.value?.id
  await refresh()
  if (opened && !collection.value && tabId.value === overviewTab) await nextTick(focusTab)
}

function clearSource() {
  widgetSource.value = undefined
  void nextTick(focusTab)
}

defineExpose({ records, scrollToTab, focusTab })
</script>

<template>
  <main
    ref="sectionBody"
    class="section-data min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain" data-testid="section-data"
  >
    <div data-testid="section-content" class="mx-auto max-w-[1060px] pb-8">
      <UAlert
        v-if="failure" title="Не удалось обновить раздел" color="error" variant="soft" class="mb-4"
        :actions="[{ label: 'Повторить', onClick: refresh }]"
      />
      <div v-if="catalog && section" :key="section.id" ref="sectionTabs" class="relative">
        <UTabs
          :model-value="tabId" :items="tabs" :unmount-on-hide="false" variant="link" size="lg"
          :ui="{
            list: collection ? 'self-start max-w-[calc(100%_-_8.5rem)] overflow-x-auto gap-4 p-0 border-none'
              : 'max-w-[calc(100%_-_3rem)] overflow-x-auto gap-4 p-0 border-none',
            trigger: 'min-h-11 flex-none px-1 first-of-type:justify-start first-of-type:ps-0',
            indicator: 'bottom-0 h-0.5', label: 'max-w-60 truncate',
          }"
          @update:model-value="changeTab"
        >
          <template #content="{ item }">
            <SectionOverview
              v-if="item.value === overviewTab"
              :items="overview?.items" :goals="overview?.goals" :error="overviewError" :catalog="catalog!" :time-zone="session.timeZone"
              :section-name="section!.name" :has-collections="collections.length > 0" :editing="overviewEditing" :save="saveWidget"
              @start-editing="active.configureOverview(true)" @retry="refreshOverview" @open="(source, widget) => emit('open', source, widget)"
              @open-calculation="(widget, opener) => emit('openCalculation', widget, opener)"
              @open-goal="(goal, opener) => emit('openGoal', goal, opener)" @suggest="emit('suggest', $event)" @create-table="openCreate"
            />
            <LazyCollectionRecords
              v-else-if="collection && collection.id === item.value" ref="records"
              :collection="collection" :catalog="catalog!" :fields="fields" :revision="revision" :refresh-catalog="refresh"
              :currency="session.currency" :time-zone="session.timeZone" :widget-source="widgetSource"
              :add-button="addRecordButton?.$el" :requested-record-id="requestedRecordId" @record-closed="requestedRecordId = undefined"
              @clear-source="clearSource" @changed="invalidateOverview"
            />
          </template>
        </UTabs>
        <div v-if="collection" class="absolute end-0 top-0 flex">
          <UButton
            type="button" aria-label="Поиск и отбор" title="Поиск и отбор" icon="i-lucide-search"
            :aria-expanded="records?.filterOpen ?? false" :aria-controls="records?.filterOpen ? records.filterId : undefined"
            color="neutral" :variant="records?.filterOpen || records?.filterActive ? 'soft' : 'ghost'"
            class="size-11 justify-center" :disabled="!records" @click="records?.toggleFilter($event)"
          />
          <TableActions
            :key="collection.id" :collection="collection" :schema-version="catalog.schemaVersion" :fields="fields"
            :sort="records?.sort" :group-by="records?.groupBy" :disabled="!records" :refresh="refreshAfterTableAction"
            @sort="(key, direction) => records?.changeSort(key, direction)" @group="records?.changeGroup($event)"
            @columns="records?.openColumns($event)" @select="records?.selectRecords()" @create-table="openCreate"
          />
          <UButton
            ref="addRecordButton" aria-label="Добавить запись" title="Добавить запись" icon="i-lucide-plus"
            color="neutral" variant="ghost" class="size-11 justify-center" :disabled="!records" @click="records?.openAdd($event)"
          />
        </div>
        <OverviewActions
          v-else-if="!overviewEditing" :section-id="section.id" :catalog="catalog" :session="session" :save="saveWidget"
          @create-table="openCreate" @create-goal="openCreate($event, 'goal')"
        />
      </div>
    </div>
    <LazyTableCreateDialog
      v-if="creation?.kind === 'table' && catalog" :section-id="creation.sectionId" :catalog="catalog" :refresh="refresh"
      @closed="closeCreate"
    />
    <LazyGoalEditorDialog
      v-if="creation?.kind === 'goal' && catalog" :section-id="creation.sectionId" :catalog="catalog" :currency="session.currency"
      :revision="revision" :refresh="refreshOverview" :reload="refresh" @closed="closeCreate()"
    />
  </main>
</template>

<style scoped>
.section-data { padding: 8px 18px max(16px, env(safe-area-inset-bottom)); }
.section-data :deep([role='tablist']) { border-bottom: 1px solid var(--ui-border); }
@media (min-width: 821px) {
  .section-data { padding: 14px 32px 32px; }
}
</style>
