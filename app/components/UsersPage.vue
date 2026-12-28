<script setup lang="ts">
import type { AccountInfo } from '#shared/accounts'

type Invitation = { token: string, name: string }
type Dialog = { kind: 'new' } | { kind: 'edit', user: AccountInfo } | { kind: 'invite', link: Invitation }

const emit = defineEmits<{ updated: [] }>()
const api = useNoteApi()
const toast = useToast()
const users = shallowRef<AccountInfo[]>([])
const loading = ref(false)
const error = ref('')
const dialog = shallowRef<Dialog>()
const failure = ref('')
const busy = ref(false)
const confirming = ref<'disable' | 'reset'>()
const form = reactive({ name: '', sharedKey: false, monthlyLimit: '', quotaMb: '' })
const heading = useTemplateRef('heading')
const choices = [
  { label: 'Общий ключ', value: 'shared' },
  { label: 'Без общего ключа', value: 'none' },
]
const model = computed({ get: () => form.sharedKey ? 'shared' : 'none', set: (value: string) => { form.sharedKey = value === 'shared' } })
const selected = computed(() => dialog.value?.kind === 'edit' ? dialog.value.user : undefined)
const link = computed(() => dialog.value?.kind === 'invite'
  ? `${window.location.origin}${window.location.pathname}#invite=${encodeURIComponent(dialog.value.link.token)}` : '')
const title = computed(() => {
  const current = dialog.value
  if (confirming.value === 'disable') return 'Выключить доступ?'
  if (confirming.value === 'reset') return 'Сбросить пароль?'
  return current?.kind === 'new' ? 'Новый пользователь' : current?.kind === 'edit' ? current.user.name : 'Ссылка для входа'
})

async function load() {
  if (loading.value) return
  loading.value = true
  error.value = ''
  try { users.value = (await api<{ items: AccountInfo[] }>('/users')).items }
  catch (failure) { error.value = failure instanceof RequestError ? failure.message : 'Не удалось загрузить пользователей.' }
  finally { loading.value = false }
}

function show(user?: AccountInfo) {
  form.name = user?.name ?? ''
  form.sharedKey = user?.sharedKey ?? true
  form.monthlyLimit = user ? user.monthlyLimit ?? '' : '5'
  form.quotaMb = user ? String(user.quotaMb ?? '') : '500'
  failure.value = ''
  confirming.value = undefined
  dialog.value = user ? { kind: 'edit', user } : { kind: 'new' }
}

function close() {
  if (busy.value) return
  if (confirming.value) {
    confirming.value = undefined
    failure.value = ''
  }
  else dialog.value = undefined
}

async function submit() {
  const current = dialog.value
  if (!current || current.kind === 'invite' || busy.value) return
  const user = selected.value
  const name = form.name.trim()
  const quota = String(form.quotaMb).trim()
  const quotaMb = user?.admin && quota === '' ? null : Number(quota)
  const monthlyLimit = form.sharedKey ? String(form.monthlyLimit).trim().replace(',', '.') : null
  if (!user && (!name || name.length > 50 || /[\p{Cc}]/u.test(name))) {
    failure.value = 'Введите имя от 1 до 50 знаков.'
    return
  }
  if (quotaMb !== null && (!/^\d+$/.test(quota) || quotaMb < 1 || quotaMb > 1_000_000)) {
    failure.value = 'Укажите целое число от 1 до 1 000 000 МБ.'
    return
  }
  if (!user?.admin && form.sharedKey && (!monthlyLimit || !/^\d+(?:\.\d{1,6})?$/.test(monthlyLimit) || Number(monthlyLimit) <= 0)) {
    failure.value = 'Введите положительный месячный предел с точностью до 6 знаков после запятой.'
    return
  }
  busy.value = true
  failure.value = ''
  try {
    if (user) {
      await api('/users', {
        method: 'PATCH', body: { id: user.id, quotaMb, ...(!user.admin && { sharedKey: form.sharedKey, monthlyLimit }) },
      })
      dialog.value = undefined
      if (user.admin) emit('updated')
    }
    else {
      const invite = await api<Invitation>('/users', { method: 'POST', body: { name, quotaMb, sharedKey: form.sharedKey, monthlyLimit } })
      dialog.value = { kind: 'invite', link: invite }
    }
    void load()
  }
  catch (error) {
    failure.value = error instanceof RequestError ? error.message : 'Не удалось сохранить. Проверьте подключение.'
    void load()
  }
  finally { busy.value = false }
}

async function reissue() {
  const user = selected.value
  if (!user || busy.value) return
  if (!user.pending && confirming.value !== 'reset') {
    confirming.value = 'reset'
    failure.value = ''
    return
  }
  busy.value = true
  failure.value = ''
  try {
    const invite = await api<Invitation>('/users/invite', { method: 'POST', body: { id: user.id } })
    confirming.value = undefined
    dialog.value = { kind: 'invite', link: invite }
    void load()
  }
  catch (error) { failure.value = error instanceof RequestError ? error.message : 'Не удалось создать ссылку. Повторите попытку.' }
  finally { busy.value = false }
}

async function toggleAccess() {
  const user = selected.value
  if (!user || busy.value) return
  if (user.enabled && confirming.value !== 'disable') {
    confirming.value = 'disable'
    failure.value = ''
    return
  }
  busy.value = true
  failure.value = ''
  try {
    const enabled = !user.enabled
    await api('/users', { method: 'PATCH', body: { id: user.id, enabled } })
    confirming.value = undefined
    dialog.value = undefined
    toast.add({ title: enabled ? 'Доступ включён' : 'Доступ выключен' })
    void load()
  }
  catch (error) { failure.value = error instanceof RequestError ? error.message : 'Не удалось изменить доступ. Повторите попытку.' }
  finally { busy.value = false }
}

async function copy() {
  failure.value = ''
  try {
    await navigator.clipboard.writeText(link.value)
    toast.add({ title: 'Ссылка скопирована' })
  }
  catch { failure.value = 'Не удалось скопировать ссылку. Выделите текст и скопируйте вручную.' }
}

function userStatus(user: AccountInfo) {
  if (user.migrationFailed) return 'Ошибка обновления базы'
  if (!user.enabled) return 'Выключен'
  if (user.pending) return 'Ждёт входа'
  return accountSpending(user)
}

onMounted(() => {
  void load()
  heading.value?.focus({ preventScroll: true })
})
</script>

<template>
  <main class="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain px-[18px] pt-2 pb-8 lg:px-8">
    <div class="mx-auto max-w-[780px]">
      <div class="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h1
          ref="heading" tabindex="-1"
          class="rounded-sm text-[23px] leading-tight font-semibold tracking-tight text-highlighted focus-visible:outline-2 focus-visible:outline-offset-3 focus-visible:outline-primary lg:text-[27px]"
        >
          Пользователи
        </h1>
        <UButton variant="link" class="min-h-11" @click="show()">Добавить</UButton>
      </div>
      <p v-if="loading && !users.length" class="py-3 text-sm text-muted" role="status">Загрузка…</p>
      <div v-if="error" class="flex flex-wrap items-center gap-x-3">
        <p class="py-2 text-sm text-error" role="alert">{{ error }}</p>
        <UButton variant="link" class="min-h-11 px-0" @click="load">Повторить</UButton>
      </div>
      <ul>
        <li v-for="user in users" :key="user.id">
          <button
            type="button" class="-mx-2.5 grid min-h-[60px] w-[calc(100%+20px)] grid-cols-[minmax(0,1fr)_minmax(0,auto)] items-center gap-x-5 gap-y-1 rounded-[10px] px-2.5 py-3 text-start hover:bg-elevated focus-visible:outline-2 focus-visible:outline-primary sm:min-h-12 sm:grid-cols-[minmax(0,1fr)_150px_150px]"
            @click="show(user)"
          >
            <span class="min-w-0 truncate font-medium" :class="user.enabled ? 'text-highlighted' : 'text-muted'">{{ user.name }}</span>
            <span class="text-end text-sm tabular-nums wrap-anywhere" :class="user.migrationFailed ? 'text-error' : 'text-muted'">{{ userStatus(user) }}</span>
            <span class="col-span-2 text-sm text-muted tabular-nums sm:col-span-1 sm:text-end">{{ accountSpace(user) }}</span>
          </button>
        </li>
      </ul>
    </div>
  </main>
  <UModal
    :open="!!dialog" :title="title" :close="false" :dismissible="!busy" :ui="{ content: 'max-w-sm' }"
    @update:open="!$event && close()"
  >
    <template #body>
      <div v-if="dialog?.kind === 'invite'" class="space-y-4">
        <p class="text-sm wrap-anywhere">{{ dialog.link.name }} откроет ссылку и задаст пароль. Ссылка сработает один раз в течение 7 дней.</p>
        <UFormField label="Ссылка для входа" :ui="{ label: 'sr-only', container: 'mt-0' }">
          <UInput :model-value="link" class="w-full" readonly @focus="($event.target as HTMLInputElement).select()" />
        </UFormField>
        <p v-if="failure" class="text-sm text-error" role="alert">{{ failure }}</p>
        <div class="flex flex-wrap justify-end gap-2">
          <UButton type="button" variant="soft" color="neutral" @click="copy">Копировать</UButton>
          <UButton type="button" @click="close">Готово</UButton>
        </div>
      </div>
      <div v-else-if="confirming" class="space-y-4">
        <p class="text-sm">Активные сеансы завершатся. {{ confirming === 'reset' ? 'Новая ссылка позволит задать пароль.' : 'Вход будет закрыт до включения доступа.' }}</p>
        <p v-if="failure" class="text-sm text-error" role="alert">{{ failure }}</p>
        <div class="flex flex-wrap justify-end gap-2">
          <UButton type="button" variant="ghost" color="neutral" :disabled="busy" @click="close">Отмена</UButton>
          <UButton v-if="confirming === 'disable'" type="button" color="error" :loading="busy" @click="toggleAccess">Выключить</UButton>
          <UButton v-else type="button" :loading="busy" @click="reissue">Сбросить пароль</UButton>
        </div>
      </div>
      <UForm v-else-if="dialog" :state="form" class="space-y-4" @submit="submit">
        <UFormField v-if="dialog.kind === 'new'" label="Имя для входа" name="name">
          <UInput v-model="form.name" class="w-full" :disabled="busy" :maxlength="50" required />
        </UFormField>
        <p v-else-if="selected" class="text-sm text-muted">
          {{ selected.pending || selected.migrationFailed || !selected.enabled ? userStatus(selected) : `Расход за месяц: ${accountSpending(selected)}` }} · {{ accountSpace(selected) }}
        </p>
        <div v-if="!selected?.admin" class="grid grid-cols-2 gap-3">
          <UFormField label="Модель" name="sharedKey">
            <USelect v-model="model" :items="choices" class="w-full" :disabled="busy" />
          </UFormField>
          <UFormField label="Предел в месяц, $" name="monthlyLimit">
            <UInput
              v-model="form.monthlyLimit" inputmode="decimal" class="w-full" :disabled="busy || !form.sharedKey"
              :required="form.sharedKey"
            />
          </UFormField>
        </div>
        <UFormField label="Место, МБ" name="quotaMb">
          <UInput
            v-model="form.quotaMb" inputmode="numeric" class="w-full" :disabled="busy"
            :placeholder="selected?.admin ? 'Без ограничения' : undefined" :required="!selected?.admin"
          />
        </UFormField>
        <div v-if="selected && !selected.admin" class="flex flex-wrap gap-2">
          <UButton type="button" variant="soft" color="neutral" :disabled="busy || !selected.enabled" @click="reissue">
            {{ selected.pending ? 'Новая ссылка' : 'Сбросить пароль' }}
          </UButton>
          <UButton type="button" variant="soft" :color="selected.enabled ? 'error' : 'neutral'" :disabled="busy" @click="toggleAccess">
            {{ selected.enabled ? 'Выключить доступ' : 'Включить доступ' }}
          </UButton>
        </div>
        <p v-if="failure" class="text-sm text-error" role="alert">{{ failure }}</p>
        <div class="flex flex-wrap justify-end gap-2">
          <UButton type="button" variant="ghost" color="neutral" :disabled="busy" @click="close">Отмена</UButton>
          <UButton type="submit" :loading="busy">{{ dialog.kind === 'new' ? 'Создать' : 'Сохранить' }}</UButton>
        </div>
      </UForm>
    </template>
  </UModal>
</template>
