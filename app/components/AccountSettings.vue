<script setup lang="ts">
import type { AccountInfo } from '#shared/accounts'

const props = defineProps<{ info?: AccountInfo, error: string, loading: boolean }>()
const emit = defineEmits<{ agents: [], users: [], refresh: [], updated: [info: AccountInfo] }>()
const api = useNoteApi()
const session = useSession().value!
const storage = useAccountStorage()
const toast = useToast()
const dialog = ref<'key' | 'password' | 'zone' | 'cleanup' | 'delete'>()
const titles = {
  key: 'Ключ модели', password: 'Сменить пароль', zone: 'Часовой пояс',
  cleanup: 'Очистить удалённое', delete: 'Удалить аккаунт',
}
const form = reactive({ currentPassword: '', newPassword: '', apiKey: '', timeZone: '' })
const busy = ref(false)
const failure = ref('')
const loggingOut = ref(false)
const quota = computed(() => accountQuotaWarning(props.info))
const progress = computed(() => props.info ? Math.min(100, accountSpacePercent(props.info)) : 0)
const zones = computed(() => [...new Set([session.timeZone, 'UTC', ...(Intl.supportedValuesOf?.('timeZone') ?? [])])])

function show(next?: typeof dialog.value) {
  if (busy.value) return
  form.apiKey = ''
  form.currentPassword = ''
  form.newPassword = ''
  form.timeZone = props.info?.timeZone ?? session.timeZone
  failure.value = ''
  dialog.value = next
}

function reload() {
  forgetPending(storage)
  notifySessionChanged()
  window.location.reload()
}

async function logout() {
  if (loggingOut.value) return
  loggingOut.value = true
  try {
    await api('/auth/logout', { method: 'POST' })
    reload()
  }
  catch (error) {
    toast.add({ title: error instanceof RequestError ? error.message : 'Не удалось выйти. Проверьте подключение.', color: 'error' })
  }
  finally { loggingOut.value = false }
}

async function submit(removeKey = false) {
  const action = dialog.value
  if (busy.value || !action || (action === 'key' && !form.apiKey.trim() && !removeKey)) return
  failure.value = ''
  busy.value = true
  try {
    if (action === 'delete') {
      await api('/account', { method: 'DELETE', body: { password: form.currentPassword } })
      reload()
      return
    }
    if (action === 'cleanup') {
      emit('updated', await api<AccountInfo>('/account/cleanup', { method: 'POST', body: {} }))
      toast.add({ title: 'Удалённое очищено' })
    }
    else {
      const body = action === 'key' ? { apiKey: removeKey ? null : form.apiKey.trim() }
        : action === 'password' ? { currentPassword: form.currentPassword, newPassword: form.newPassword }
          : { timeZone: form.timeZone }
      emit('updated', await api<AccountInfo>('/account', { method: 'PATCH', body }))
      if (action !== 'zone') {
        toast.add({ title: action === 'password' ? 'Пароль изменён' : removeKey ? 'Свой ключ удалён' : 'Ключ сохранён' })
      }
    }
    dialog.value = undefined
    Object.assign(form, { currentPassword: '', newPassword: '', apiKey: '' })
  }
  catch (error) {
    failure.value = error instanceof RequestError ? error.message : 'Не удалось сохранить. Проверьте подключение.'
  }
  finally { busy.value = false }
}
</script>

<template>
  <section class="mt-7" aria-label="Аккаунт">
    <div class="mb-2 flex items-baseline justify-between gap-3">
      <h2 class="font-semibold text-highlighted">Аккаунт</h2>
      <span class="min-w-0 text-end text-sm wrap-anywhere text-muted">{{ session.account.name }}</span>
    </div>
    <p v-if="loading && !info" class="py-2 text-sm text-muted" role="status">Загрузка…</p>
    <div v-if="error" class="flex flex-wrap items-center gap-x-3">
      <p class="py-2 text-sm text-error" role="alert">{{ error }}</p>
      <UButton variant="link" class="min-h-11 px-0" @click="emit('refresh')">Повторить</UButton>
    </div>
    <template v-if="info">
      <div class="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1 py-2 text-[15px]">
        <span class="grow">Занято места</span>
        <UProgress
          v-if="info.quotaMb !== null" :model-value="progress" :color="progress >= 80 ? 'warning' : 'primary'"
          aria-label="Занято места" class="w-16 shrink-0 sm:w-24"
        />
        <span class="text-sm text-muted">{{ accountSpace(info) }}</span>
      </div>
      <p v-if="quota" class="pb-2 text-sm text-warning" role="status">{{ quota }}</p>
      <UButton v-if="info.usedBytes > 0" variant="ghost" color="neutral" class="account-setting" @click="show('cleanup')">
        Очистить удалённое
      </UButton>
      <UButton variant="ghost" color="neutral" class="account-setting justify-between" @click="show('key')">
        Ключ модели <span class="text-end text-sm text-muted">{{ accountModelKey(info) }}</span>
      </UButton>
    </template>
    <UButton variant="ghost" color="neutral" class="account-setting" @click="emit('agents')">Агенты</UButton>
    <UButton v-if="info" variant="ghost" color="neutral" class="account-setting justify-between" @click="show('zone')">
      Часовой пояс <span class="text-end text-sm wrap-anywhere text-muted">{{ info.timeZone }}</span>
    </UButton>
    <UButton variant="ghost" color="neutral" class="account-setting" @click="show('password')">Сменить пароль</UButton>
    <UButton v-if="session.account.admin" variant="ghost" color="neutral" class="account-setting" @click="emit('users')">
      Пользователи
    </UButton>
    <UButton v-if="!session.localAccess" variant="ghost" color="neutral" class="account-setting" :loading="loggingOut" @click="logout">
      Выйти
    </UButton>
    <UButton v-if="!session.account.admin" variant="ghost" color="error" class="account-setting" @click="show('delete')">
      Удалить аккаунт
    </UButton>
  </section>
  <UModal
    :open="!!dialog" :title="dialog ? titles[dialog] : undefined" :dismissible="!busy" :close="false"
    :ui="{ content: 'max-w-sm' }" @update:open="!$event && show()"
  >
    <template #body>
      <UForm v-if="dialog" :state="form" class="space-y-4" @submit="submit()">
        <template v-if="dialog === 'key' && info">
          <p class="text-sm text-muted">{{ accountModelKey(info) }}.</p>
          <template v-if="info.canSetKey">
            <UFormField label="Свой ключ OpenAI" name="apiKey">
              <UInput
                v-model="form.apiKey" type="password" name="apiKey" class="w-full"
                autocomplete="off" placeholder="sk-…" :disabled="busy"
              />
            </UFormField>
            <p class="text-sm text-muted">Со своим ключом расход идёт на ваш счёт OpenAI. Ключ хранится зашифрованным.</p>
          </template>
          <p v-else class="text-sm text-muted">Хранение личного ключа пока недоступно.</p>
        </template>
        <template v-else-if="dialog === 'password'">
          <UFormField label="Нынешний пароль" name="currentPassword">
            <UInput
              v-model="form.currentPassword" type="password" name="currentPassword"
              autocomplete="current-password" class="w-full" :disabled="busy" required
            />
          </UFormField>
          <UFormField label="Новый пароль" name="newPassword">
            <UInput
              v-model="form.newPassword" type="password" name="newPassword" autocomplete="new-password"
              class="w-full" :disabled="busy" :minlength="8" placeholder="От 8 знаков" required
            />
          </UFormField>
          <p class="text-sm text-muted">На других устройствах понадобится войти заново.</p>
        </template>
        <UFormField v-else-if="dialog === 'zone'" label="Часовой пояс" name="timeZone">
          <USelectMenu
            v-model="form.timeZone" :items="zones" :search-input="{ placeholder: 'Найти часовой пояс' }"
            class="w-full" :disabled="busy" required
          />
        </UFormField>
        <p v-else-if="dialog === 'cleanup'" class="text-sm">
          Сохраните открытые правки с вложениями. Файлы без ссылок в записях, сообщениях и журнале за последние 30 дней удалятся безвозвратно.
        </p>
        <template v-else-if="dialog === 'delete'">
          <p class="text-sm">Все записи, файлы и чаты удалятся навсегда. Сначала можно скачать архив в «Мои данные».</p>
          <UFormField label="Пароль" name="currentPassword">
            <UInput
              v-model="form.currentPassword" type="password" name="currentPassword"
              autocomplete="current-password" class="w-full" :disabled="busy" required
            />
          </UFormField>
        </template>
        <p v-if="failure" class="text-sm text-error" role="alert">{{ failure }}</p>
        <div class="flex flex-wrap justify-end gap-2">
          <UButton
            v-if="dialog === 'key' && info?.key === 'own'" type="button" variant="ghost" color="error"
            class="me-auto" :disabled="busy" @click="submit(true)"
          >Удалить свой ключ</UButton>
          <UButton type="button" variant="ghost" color="neutral" :disabled="busy" @click="show()">
            {{ dialog === 'key' && !info?.canSetKey ? 'Закрыть' : 'Отмена' }}
          </UButton>
          <UButton
            v-if="dialog !== 'key' || info?.canSetKey" type="submit" :loading="busy"
            :color="dialog === 'delete' || dialog === 'cleanup' ? 'error' : 'primary'"
            :disabled="(dialog === 'key' && !form.apiKey.trim()) || (dialog === 'zone' && (!form.timeZone || form.timeZone === info?.timeZone))"
          >{{ dialog === 'delete' ? 'Удалить навсегда' : dialog === 'cleanup' ? 'Очистить' : dialog === 'password' ? 'Сменить' : 'Сохранить' }}</UButton>
        </div>
      </UForm>
    </template>
  </UModal>
</template>

<style scoped>
.account-setting { display: flex; padding-inline: 0; width: 100%; min-height: 44px; font-size: 15px; font-weight: 400; }
</style>
