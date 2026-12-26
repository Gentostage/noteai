<script setup lang="ts">
import type { Session } from '#shared/model'

const api = useNoteApi()
const session = useSession()
const form = reactive({ password: '' })
const reveal = ref(false)
const loading = ref(false)
const error = ref('')

async function submit() {
  if (loading.value || !form.password) return
  loading.value = true
  error.value = ''
  try {
    await api('/auth/login', { method: 'POST', body: { ...form, mode: 'cookie' } })
    form.password = ''
    session.value = await api<Session>('/auth/session')
  }
  catch (e) {
    error.value = e instanceof RequestError ? e.message : 'Не удалось подключиться к серверу. Проверьте связь и повторите вход.'
  }
  finally { loading.value = false }
}
</script>

<template>
  <main class="relative flex min-h-dvh items-center justify-center bg-default px-7 py-20">
    <ThemeToggle class="absolute top-[max(1rem,env(safe-area-inset-top))] right-5" />
    <div class="w-full max-w-[340px] pb-[6vh]">
      <h1 class="mb-9 text-center text-[34px] leading-tight">
        <NoteBrand />
      </h1>
      <UForm :state="form" class="space-y-4" @submit="submit">
        <UFormField label="Пароль" name="password" :ui="{ label: 'sr-only', container: 'mt-0' }">
          <UInput
            v-model="form.password" :type="reveal ? 'text' : 'password'" name="password"
            autocomplete="current-password" size="xl" placeholder="Пароль" variant="soft"
            class="w-full" :ui="{ base: 'h-[52px] rounded-[14px] px-4 pe-14', trailing: 'pe-1' }"
            :disabled="loading" required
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
        <p v-if="error" class="text-sm text-error" role="alert">
          {{ error }}
        </p>
        <UButton
          class="h-[52px] justify-center rounded-[14px] text-base" type="submit"
          :loading="loading" size="xl" block
        >
          Войти
        </UButton>
      </UForm>
    </div>
  </main>
</template>
