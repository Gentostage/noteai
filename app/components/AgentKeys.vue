<script setup lang="ts">
import { fromDate, toCalendarDate, today } from '@internationalized/date'
import type { AgentAccess, AgentKey } from '#shared/agent-keys'
import { workspaceViewport } from '~/composables/useWorkspaceViewport'
import { calendarTime } from '~/utils/plannerCalendar'

const props = defineProps<{ timeZone: string, fullscreen: boolean }>()
type Dialog = { kind: 'new' } | { kind: 'connect', name: string, token: string } | { kind: 'revoke', key: AgentKey }
const api = useNoteApi()
const toast = useToast()
const { size } = inject(workspaceViewport)!
const lifetime = new AbortController()
const keys = shallowRef<AgentKey[]>()
const loading = ref(false)
const loadError = ref('')
const updateError = ref('')
const dialog = shallowRef<Dialog>()
const failure = ref('')
const busy = ref(false)
const name = ref('')
const access = ref<AgentAccess>('write')
const client = ref<'claude' | 'codex' | 'other'>('claude')
const clients = [
  { value: 'claude', label: 'Claude Code' }, { value: 'codex', label: 'Codex' }, { value: 'other', label: 'Другой' },
] as const
const options = [
  { value: 'write', label: 'Чтение и правки', description: 'Записи, заметки, дела, доски и настройка разделов. Правки видны в журнале и отменяются.' },
  { value: 'read', label: 'Только чтение', description: 'Смотрит и считает, ничего не меняет.' },
] as const
const id = useId()
const addButton = useTemplateRef('addButton')
const done = useTemplateRef('done')
const nameInput = useTemplateRef('nameInput')
let returnToKeyId: string | undefined
const time = computed(() => calendarTime(props.timeZone))
const dateTime = computed(() => new Intl.DateTimeFormat('ru-RU', { timeZone: props.timeZone, dateStyle: 'medium', timeStyle: 'short' }))
const atLimit = computed(() => (keys.value?.length ?? 0) >= 10)
const title = computed(() => {
  switch (dialog.value?.kind) {
    case 'connect': return `Подключить «${dialog.value.name}»`
    case 'revoke': return `Отозвать ключ «${dialog.value.key.name}»?`
    default: return 'Новый ключ'
  }
})
const connection = computed(() => {
  if (dialog.value?.kind !== 'connect') return ''
  const { token } = dialog.value
  const address = window.location.origin + '/mcp'
  const header = 'Authorization: Bearer ' + token
  if (client.value === 'claude') return `claude mcp add -s user --transport http noteai "${address}" --header "${header}"`
  if (client.value === 'codex') return `export NOTEAI_KEY="${token}"\ncodex mcp add noteai --url "${address}" --bearer-token-env-var NOTEAI_KEY`
  return `Адрес  ${address}\nЗаголовок  ${header}`
})

function usedAt(instant: string) {
  const value = new Date(instant)
  const currentDay = today(props.timeZone)
  const usedDay = toCalendarDate(fromDate(value, props.timeZone))
  if (usedDay.compare(currentDay) === 0) return `сегодня в ${time.value.format(value)}`
  if (usedDay.compare(currentDay.subtract({ days: 1 })) === 0) return `вчера в ${time.value.format(value)}`
  return dateTime.value.format(value)
}

async function load() {
  if (loading.value) return
  loading.value = true
  loadError.value = ''
  try { keys.value = await api<AgentKey[]>('/agents/keys', { signal: lifetime.signal }) }
  catch (error) {
    if (!lifetime.signal.aborted) loadError.value = error instanceof RequestError ? error.message : 'Не удалось загрузить ключи.'
  }
  finally { loading.value = false }
}

function showNew() {
  if (busy.value || !keys.value || atLimit.value) return
  name.value = ''
  access.value = 'write'
  returnToKeyId = undefined
  failure.value = ''
  dialog.value = { kind: 'new' }
}

function keyMenu(key: AgentKey) {
  return [
    { label: key.access === 'write' ? 'Оставить только чтение' : 'Разрешить правки', disabled: busy.value, onSelect: () => update(key, false) },
    { label: 'Отозвать', color: 'error' as const, disabled: busy.value, onSelect: () => {
      returnToKeyId = key.id
      failure.value = ''
      dialog.value = { kind: 'revoke', key }
    } },
  ]
}

function close() {
  if (!busy.value) dialog.value = undefined
}

function focusName(event: Event) {
  if (dialog.value?.kind !== 'new' || !nameInput.value) return
  event.preventDefault()
  nameInput.value.focus({ preventScroll: true })
}

function restoreFocus(event: Event) {
  if (lifetime.signal.aborted) return
  const trigger = (returnToKeyId && document.getElementById(id + '-' + returnToKeyId)) || addButton.value?.$el
  if (!trigger?.isConnected) return
  event.preventDefault()
  trigger.focus({ preventScroll: true })
}

const modalContent = computed(() => ({
  onOpenAutoFocus: focusName,
  onCloseAutoFocus: restoreFocus,
  style: props.fullscreen ? size.value ?? { top: '0px', height: '100dvh' } : undefined,
}))

async function create() {
  if (busy.value || !name.value.trim()) return
  const trimmed = name.value.trim()
  if (trimmed.length > 50) {
    failure.value = 'Введите название от 1 до 50 знаков.'
    return
  }
  busy.value = true
  failure.value = ''
  try {
    const { key, token } = await api<{ key: AgentKey, token: string }>('/agents/keys', {
      method: 'POST', body: { name: trimmed, access: access.value }, signal: lifetime.signal,
    })
    if (lifetime.signal.aborted) return
    keys.value = [key, ...(keys.value ?? [])]
    returnToKeyId = atLimit.value ? key.id : undefined
    client.value = 'claude'
    dialog.value = { kind: 'connect', name: key.name, token }
    void nextTick(() => done.value?.$el.focus())
  }
  catch (error) {
    if (!lifetime.signal.aborted) failure.value = error instanceof RequestError ? error.message : 'Не удалось создать ключ.'
  }
  finally { busy.value = false }
}

async function update(key: AgentKey, revoke: boolean) {
  if (busy.value) return
  const next = key.access === 'read' ? 'write' : 'read'
  busy.value = true
  failure.value = ''
  updateError.value = ''
  try {
    await api('/agents/keys', {
      method: 'PATCH', body: revoke ? { id: key.id, revoke: true } : { id: key.id, access: next }, signal: lifetime.signal,
    })
    if (lifetime.signal.aborted) return
    keys.value = revoke
      ? keys.value?.filter(item => item.id !== key.id)
      : keys.value?.map(item => item.id === key.id ? { ...item, access: next } : item)
    dialog.value = undefined
    toast.add({ title: revoke ? 'Ключ отозван' : 'Доступ изменён' })
  }
  catch (error) {
    if (lifetime.signal.aborted) return
    const message = error instanceof RequestError ? error.message : 'Не удалось изменить ключ.'
    if (revoke) failure.value = message
    else updateError.value = message
  }
  finally { busy.value = false }
}

async function copy() {
  const current = dialog.value
  if (current?.kind !== 'connect') return
  failure.value = ''
  try {
    await navigator.clipboard.writeText(connection.value)
    if (dialog.value === current) toast.add({ title: 'Скопировано' })
  }
  catch {
    if (dialog.value === current) failure.value = 'Не удалось скопировать. Выделите текст и скопируйте вручную.'
  }
}

onMounted(load)
onBeforeUnmount(() => {
  lifetime.abort()
  dialog.value = undefined
})
</script>

<template>
  <p v-if="loading" class="py-3 text-sm text-muted" role="status">Загрузка…</p>
  <div v-if="loadError" class="flex flex-wrap items-center gap-x-3">
    <p class="py-2 text-sm text-error" role="alert">{{ loadError }}</p>
    <UButton variant="link" class="min-h-11 px-0" @click="load">Повторить</UButton>
  </div>
  <p v-if="updateError" class="py-2 text-sm text-error" role="alert">{{ updateError }}</p>
  <ul v-if="keys?.length" aria-label="Ключи агентов">
    <li v-for="key in keys" :key="key.id" class="agent-row">
      <div class="min-w-0 flex-1">
        <p class="text-[15px] font-medium wrap-anywhere text-highlighted">{{ key.name }}</p>
        <p class="text-[13px] wrap-anywhere text-muted">
          {{ key.access === 'read' ? 'Только чтение' : 'Чтение и правки' }},
          <template v-if="key.lastUsedAt">
            был <time :datetime="key.lastUsedAt">{{ usedAt(key.lastUsedAt) }}</time>
          </template>
          <template v-else>ещё не подключался</template>
        </p>
      </div>
      <UDropdownMenu
        :items="keyMenu(key)" :modal="false"
        :content="{ align: 'end', onCloseAutoFocus: event => { if (dialog) event.preventDefault() } }"
      >
        <UButton
          :id="id + '-' + key.id" type="button" variant="ghost" color="neutral" icon="i-lucide-ellipsis"
          :aria-label="'Действия с ключом ' + key.name" class="size-11 shrink-0 justify-center"
        />
      </UDropdownMenu>
    </li>
  </ul>
  <p v-if="atLimit" class="pt-3 text-sm text-muted">Достигнут предел в 10 действующих ключей.</p>
  <UButton v-if="keys" ref="addButton" type="button" variant="link" class="min-h-11 px-0" :disabled="atLimit" @click="showNew">
    + Ключ
  </UButton>

  <UModal
    :open="!!dialog" :title="title" :fullscreen="fullscreen" :dismissible="!busy"
    :close="dialog?.kind === 'new' && { disabled: busy }" :content="modalContent"
    :ui="{
      content: fullscreen ? 'divide-none rounded-none pt-[env(safe-area-inset-top)]' : 'divide-none max-w-[480px]',
      header: 'min-h-16 py-2', wrapper: 'min-w-0 flex-1', title: 'text-lg font-semibold wrap-anywhere',
      close: 'static size-11 shrink-0 justify-center',
      body: 'min-h-0 overscroll-contain pt-0 pb-[max(1.25rem,env(safe-area-inset-bottom))]',
    }"
    @update:open="!$event && close()"
  >
    <template #body>
      <form v-if="dialog?.kind === 'new'" class="space-y-4" @submit.prevent="create">
        <input
          ref="nameInput" v-model="name" type="text" name="name" aria-label="Название" placeholder="Название, например Claude"
          class="w-full rounded-lg bg-elevated px-3 text-[16px] text-highlighted outline-primary focus-visible:outline-2 focus-visible:-outline-offset-2 sm:text-[15px]"
          autocomplete="off" required :maxlength="50" :disabled="busy"
        >
        <fieldset :disabled="busy" class="space-y-1">
          <legend class="sr-only">Доступ</legend>
          <label v-for="option in options" :key="option.value" class="flex min-h-11 cursor-pointer items-start gap-3 py-2">
            <input
              v-model="access" type="radio" name="access" :value="option.value"
              :aria-labelledby="id + '-' + option.value" :aria-describedby="id + '-' + option.value + '-description'"
              class="agent-access-radio mt-1 size-4 shrink-0 accent-primary outline-primary focus-visible:outline-2"
            >
            <span class="min-w-0">
              <span :id="id + '-' + option.value" class="block text-[15px] font-medium text-highlighted">{{ option.label }}</span>
              <span :id="id + '-' + option.value + '-description'" class="block text-sm leading-6 text-muted">{{ option.description }}</span>
            </span>
          </label>
        </fieldset>
        <p v-if="failure" class="text-sm text-error" role="alert">{{ failure }}</p>
        <div class="flex flex-wrap justify-end gap-2">
          <UButton type="button" color="neutral" variant="ghost" :disabled="busy" @click="close">Отмена</UButton>
          <UButton type="submit" :loading="busy" :disabled="!name.trim()">Создать</UButton>
        </div>
      </form>
      <div v-else-if="dialog?.kind === 'connect'" class="space-y-3">
        <p class="text-sm text-muted">Скопируйте сейчас. Ключ показывается один раз.</p>
        <div role="group" aria-label="Клиент" class="flex flex-wrap gap-1.5">
          <UButton
            v-for="item in clients" :key="item.value" type="button" :aria-pressed="client === item.value"
            :color="client === item.value ? 'primary' : 'neutral'" :variant="client === item.value ? 'solid' : 'soft'"
            class="min-h-11 rounded-lg" @click="client = item.value; failure = ''"
          >{{ item.label }}</UButton>
        </div>
        <div class="relative rounded-lg bg-elevated">
          <pre class="p-3 pe-14 text-[13px] leading-relaxed wrap-anywhere whitespace-pre-wrap text-highlighted"><code>{{ connection }}</code></pre>
          <UButton
            type="button" color="neutral" variant="ghost" icon="i-lucide-copy" aria-label="Скопировать"
            title="Скопировать" class="absolute end-0 top-0 size-11 justify-center" @click="copy"
          />
        </div>
        <p v-if="client === 'codex'" class="text-sm text-muted">
          Для следующих запусков Codex добавьте строку с <code>export</code> в <code>~/.zshrc</code>.
        </p>
        <p v-if="failure" class="text-sm text-error" role="alert">{{ failure }}</p>
        <div class="flex justify-end">
          <UButton ref="done" type="button" @click="close">Готово</UButton>
        </div>
      </div>
      <div v-else-if="dialog?.kind === 'revoke'" class="space-y-4">
        <p class="text-sm text-muted">Агент сразу потеряет доступ. Его правки и обращения останутся в журнале.</p>
        <p v-if="failure" class="text-sm text-error" role="alert">{{ failure }}</p>
        <div class="flex flex-wrap justify-end gap-2">
          <UButton type="button" color="neutral" variant="ghost" :disabled="busy" @click="close">Отмена</UButton>
          <UButton type="button" color="error" :loading="busy" @click="update(dialog.key, true)">Отозвать</UButton>
        </div>
      </div>
    </template>
  </UModal>
</template>

<style scoped>
.agent-access-radio {
  min-block-size: 0;
  min-inline-size: 0;
}
</style>
