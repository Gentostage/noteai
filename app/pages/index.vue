<script setup lang="ts">
import { helpAddress, helpPath, type HelpPageAddress } from '#shared/help'
import type { Session } from '#shared/model'
import { takeReminderAddress } from '~/utils/reminderAddress'
import { afterLogin, installedApp } from '~/utils/siteAddress'

// Один экземпляр рабочей области и один поток событий при переходах по справке.
definePageMeta({ alias: ['/help/:slug?', '/roadmap', '/login'], key: 'noteai' })

const api = useNoteApi()
const session = useSession()
const toast = useToast()
const loading = ref(true)
const error = ref('')
const expired = ref(false)
const oldSession = ref(false)
const inviteToken = ref<string>()
const namedLogin = ref(false)
const guestPage = shallowRef<HelpPageAddress>()
const landing = ref(false)
// Выпущенный клиент iPhone меняет viewport до обновления head при запуске Nuxt.
const installedAtStart = installedApp()
let request: AbortController | undefined
let expires: ReturnType<typeof setTimeout> | undefined

async function checkSession(initial = false) {
  if (inviteToken.value !== undefined || namedLogin.value || (!initial && !session.value) || request) return
  const previous = session.value
  const controller = new AbortController()
  request = controller
  if (initial) {
    error.value = ''
    loading.value = true
  }
  try {
    const current = await api<Session>('/auth/session', { signal: controller.signal })
    if (controller.signal.aborted) return
    if (previous && (previous.account.id !== current.account.id || previous.generation !== current.generation
      || previous.localAccess !== current.localAccess || previous.timeZone !== current.timeZone)) {
      window.location.reload()
      return
    }
    if (initial) {
      const url = new URL(window.location.href)
      if (url.pathname === '/login' || url.pathname === '/login/') {
        window.history.replaceState(window.history.state, '', afterLogin(url))
      }
      rememberDevice()
    }
    session.value = current
  }
  catch (failure) {
    if (controller.signal.aborted) return
    if (failure instanceof RequestError && failure.status === 401) {
      if (initial) {
        const url = new URL(window.location.href)
        const notification = url.hash.startsWith('#reminder=')
        takeReminderAddress()
        guestPage.value = helpAddress(url)
        landing.value = url.pathname === '/' && !notification && !url.searchParams.has('page')
          && !knownDevice() && !installedAtStart && !installedApp()
      }
      oldSession.value = initial && failure.code === 'SESSION_EXPIRED'
      expired.value ||= oldSession.value
      session.value = null
    }
    else if (initial) error.value = failure instanceof RequestError ? failure.message : 'Не удалось подключиться к серверу.'
  }
  finally {
    if (request === controller) {
      request = undefined
      loading.value = false
    }
  }
}

watch(session, (current, previous) => {
  clearTimeout(expires)
  if (previous && !current) {
    toast.clear()
    if (!namedLogin.value && inviteToken.value === undefined) expired.value = true
  }
  if (!current?.expiresAt) return
  const deadline = Date.parse(current.expiresAt)
  function schedule() {
    const left = deadline - Date.now()
    if (left <= 0) {
      session.value = null
      return
    }
    expires = setTimeout(schedule, Math.min(left, 2_147_483_647))
  }
  schedule()
})

function readHash() {
  request?.abort()
  request = undefined
  const hash = window.location.hash
  guestPage.value = undefined
  landing.value = false
  namedLogin.value = hash === '#in'
  inviteToken.value = hash.startsWith('#invite=') ? hash.slice('#invite='.length) : undefined
  if (namedLogin.value || inviteToken.value !== undefined) {
    session.value = null
    error.value = ''
    expired.value = false
    loading.value = false
  }
  else void checkSession(true)
}

function navigateGuest(page: HelpPageAddress) {
  window.history.pushState(window.history.state, '', helpPath(page))
  guestPage.value = page
}

function onPop() {
  if (!session.value) guestPage.value = helpAddress(new URL(window.location.href))
}

function checkVisible() {
  if (!document.hidden) void checkSession()
}

onAccountSessionChanged(() => window.location.reload())
onMounted(() => {
  readHash()
  window.addEventListener('hashchange', readHash)
  window.addEventListener('popstate', onPop)
  window.addEventListener('focus', checkVisible)
  window.addEventListener('pageshow', checkVisible)
  document.addEventListener('visibilitychange', checkVisible)
})
onBeforeUnmount(() => {
  request?.abort()
  clearTimeout(expires)
  window.removeEventListener('hashchange', readHash)
  window.removeEventListener('popstate', onPop)
  window.removeEventListener('focus', checkVisible)
  window.removeEventListener('pageshow', checkVisible)
  document.removeEventListener('visibilitychange', checkVisible)
})
</script>

<template>
  <main v-if="loading || error" class="flex min-h-dvh flex-col items-center justify-center gap-4 px-6 text-center">
    <NoteBrand />
    <UIcon v-if="loading" name="i-lucide-loader-circle" class="size-6 animate-spin text-muted" aria-label="Загрузка" />
    <template v-else>
      <p role="alert">{{ error }}</p>
      <UButton icon="i-lucide-refresh-cw" @click="checkSession(true)">
        Повторить
      </UButton>
    </template>
  </main>
  <LazyNoteWorkspace v-else-if="session" :key="session.account.id" :session="session" />
  <LazyHelpPage v-else-if="guestPage" guest :page="guestPage" @navigate="navigateGuest" />
  <LazyLandingPage v-else-if="landing && !expired" />
  <LoginPanel v-else :key="inviteToken" :invite-token="inviteToken" :expired="expired" :old-session="oldSession" />
</template>
