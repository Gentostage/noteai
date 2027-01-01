<script setup lang="ts">
import { afterLogin } from '~/utils/siteAddress'

const props = defineProps<{ inviteToken?: string, expired?: boolean, oldSession?: boolean }>()
const api = useNoteApi()
const form = reactive({ name: '', password: '', repeat: '' })
const invitation = computed(() => props.inviteToken !== undefined)
const inviteName = ref('')
const reveal = ref(false)
const previewing = ref(false)
const loading = ref(false)
const lockingError = ref('')
const error = ref('')
const request = new AbortController()

async function preview() {
  if (previewing.value || !invitation.value) return
  if (!props.inviteToken) {
    lockingError.value = 'В ссылке нет приглашения.'
    return
  }
  previewing.value = true
  lockingError.value = ''
  error.value = ''
  try {
    const { name } = await api<{ name: string }>('/auth/invite/preview', {
      method: 'POST', body: { token: props.inviteToken }, signal: request.signal,
    })
    inviteName.value = name
  }
  catch (failure) {
    lockingError.value = failure instanceof RequestError ? failure.message : 'Не удалось проверить ссылку. Проверьте подключение.'
  }
  finally { previewing.value = false }
}

async function submit() {
  if (loading.value || !form.password || (!invitation.value && !form.name.trim())) return
  error.value = ''
  if (invitation.value && form.password !== form.repeat) {
    error.value = 'Пароли не совпадают.'
    return
  }
  loading.value = true
  try {
    const body = invitation.value
      ? { token: props.inviteToken, password: form.password, mode: 'cookie' }
      : { name: form.name.trim(), password: form.password, mode: 'cookie' }
    await api(invitation.value ? '/auth/invite' : '/auth/login', { method: 'POST', body, signal: request.signal })
    notifySessionChanged()
    window.history.replaceState(window.history.state, '', afterLogin(new URL(window.location.href)))
    window.location.reload()
  }
  catch (failure) {
    error.value = failure instanceof RequestError ? failure.message : 'Не удалось подключиться к серверу. Повторите вход.'
  }
  finally { loading.value = false }
}

onMounted(preview)
onBeforeUnmount(() => request.abort())
</script>

<template>
  <main class="relative flex min-h-dvh items-center justify-center bg-default px-7 py-20">
    <ThemeToggle class="absolute top-[max(1rem,env(safe-area-inset-top))] right-5" />
    <div class="w-full max-w-[340px] pb-[6vh]">
      <h1 class="mb-[22px] text-center text-[32px] leading-tight"><NoteBrand /></h1>
      <p v-if="previewing || (invitation && !inviteName && !lockingError)" class="text-center text-muted" role="status">Проверяем ссылку…</p>
      <template v-else-if="lockingError">
        <p class="mb-4 text-sm text-error" role="alert">{{ lockingError }}</p>
        <div class="flex flex-wrap gap-3">
          <UButton v-if="inviteToken" variant="soft" @click="preview">Повторить</UButton>
          <UButton href="#in" variant="ghost" color="neutral">Ко входу</UButton>
        </div>
      </template>
      <UForm v-else :state="form" class="grid gap-3.5" @submit="submit">
        <p v-if="invitation" class="mb-2.5 text-center wrap-anywhere">{{ inviteName }}, придумайте пароль для входа.</p>
        <p v-else-if="expired" class="text-sm text-muted" role="status">
          Сеанс завершён. Войдите по имени и паролю.
          <template v-if="oldSession">Имя по умолчанию — admin.</template>
        </p>
        <UFormField v-if="!invitation" label="Имя" name="name" :ui="{ label: 'sr-only', container: 'mt-0' }">
          <UInput
            v-model="form.name" name="name" autocomplete="username" size="xl" placeholder="Имя"
            variant="soft" class="w-full" :ui="{ base: 'h-[52px] rounded-[14px] px-4' }"
            :disabled="loading" :maxlength="50" required
          />
        </UFormField>
        <UFormField label="Пароль" name="password" :ui="{ label: 'sr-only', container: 'mt-0' }">
          <UInput
            v-model="form.password" :type="reveal ? 'text' : 'password'" name="password"
            :autocomplete="invitation ? 'new-password' : 'current-password'"
            size="xl" :placeholder="invitation ? 'Пароль, от 8 знаков' : 'Пароль'" variant="soft"
            class="w-full" :ui="{ base: 'h-[52px] rounded-[14px] px-4 pe-14', trailing: 'pe-1' }"
            :disabled="loading" :minlength="invitation ? 8 : undefined" required
          >
            <template #trailing>
              <UButton
                variant="ghost" color="neutral" size="md" type="button" class="size-11 justify-center"
                :aria-label="reveal ? 'Скрыть пароль' : 'Показать пароль'"
                :icon="reveal ? 'i-lucide-eye-off' : 'i-lucide-eye'"
                @click="reveal = !reveal"
              />
            </template>
          </UInput>
        </UFormField>
        <UFormField v-if="invitation" label="Пароль ещё раз" name="repeat" :ui="{ label: 'sr-only', container: 'mt-0' }">
          <UInput
            v-model="form.repeat" type="password" name="repeat" autocomplete="new-password" size="xl"
            placeholder="Ещё раз" variant="soft" class="w-full" :ui="{ base: 'h-[52px] rounded-[14px] px-4' }"
            :disabled="loading" :minlength="8" required
          />
        </UFormField>
        <p v-if="error" class="text-sm text-error" role="alert">{{ error }}</p>
        <UButton
          class="h-[52px] justify-center rounded-[14px] text-base" type="submit"
          :loading="loading" :disabled="invitation && !inviteName" size="xl" block
        >Войти</UButton>
      </UForm>
    </div>
  </main>
</template>
