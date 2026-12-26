<script setup lang="ts">
import type { Session } from '#shared/model'

const api = useNoteApi()
const session = useSession()
const loading = ref(true)
const error = ref('')
async function checkSession() {
  error.value = ''
  loading.value = true
  try {
    session.value = await api<Session>('/auth/session')
  }
  catch (e) {
    if (!(e instanceof RequestError && e.status === 401)) error.value = 'Не удалось подключиться к серверу.'
  }
  finally { loading.value = false }
}
onMounted(checkSession)
</script>

<template>
  <main v-if="loading || error" class="flex min-h-dvh flex-col items-center justify-center gap-4">
    <NoteBrand />
    <UIcon v-if="loading" name="i-lucide-loader-circle" class="size-6 animate-spin text-muted" aria-label="Загрузка" />
    <template v-else>
      <p>{{ error }}</p>
      <UButton icon="i-lucide-refresh-cw" @click="checkSession">
        Повторить
      </UButton>
    </template>
  </main>
  <LazyNoteWorkspace v-else-if="session" :session="session" />
  <LoginPanel v-else />
</template>
