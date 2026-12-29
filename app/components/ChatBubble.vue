<script setup lang="ts">
import type { ChatTransition, MessageItem, ProposalPart } from '#shared/chat'
import { RequestError } from '~/composables/useNoteApi'
import type { RuleDecision } from '~/composables/useChatMessages'

const props = defineProps<{
  message: MessageItem
  retryDisabled: boolean
  lastChanged: boolean
  confirmProposal: (proposalId: string) => Promise<void>
  ruleSectionName?: string
  decidingRule: boolean
  decidingPhoto: boolean
}>()
const emit = defineEmits<{
  retry: [], undone: [], openTransition: [target: ChatTransition & { name: string, chatId?: string }],
  decideRule: [decision: RuleDecision]
  decidePhoto: [id: string, decision: RuleDecision]
}>()
const api = useNoteApi()
const user = computed(() => props.message.role === 'user')
const processing = computed(() => props.message.status === 'processing')
const reportId = useId()
const report = computed(() => {
  if (user.value || props.message.status !== 'done') return undefined
  return props.message.steps.findLast(step => step.ok && step.report)?.report
})
const ruleCard = useTemplateRef('ruleCard')
const photoCard = useTemplateRef('photoCard')
const rulePrompt = computed(() => {
  const suggestion = props.message.ruleSuggestion
  if (props.message.status !== 'done' || suggestion?.status !== 'pending') return
  if (suggestion.sectionId === null) return 'Запомнить в профиле?'
  return props.ruleSectionName ? `Запомнить для «${props.ruleSectionName}»?` : 'Запомнить для раздела?'
})
watch(rulePrompt, async (prompt) => {
  if (prompt || !ruleCard.value?.contains(document.activeElement)) return
  const message = ruleCard.value.closest<HTMLElement>('[data-message-id]')
  await nextTick()
  message?.focus({ preventScroll: true })
})
watch(() => props.message.photoPlan?.status, async (status) => {
  if (status === 'pending' || !photoCard.value?.contains(document.activeElement)) return
  const message = photoCard.value.closest<HTMLElement>('[data-message-id]')
  await nextTick()
  message?.focus({ preventScroll: true })
})
const text = computed(() => {
  const { status, text, proposal, changes, photoPlan } = props.message
  if (proposal && !changes.length) return ''
  if (photoPlan?.status === 'accepted') return changes.join('\n')
  if (status !== 'error') return text
  // Старые ответы об ошибке уже содержат итог, под сообщением он доступен из журнала.
  const reason = props.message.outcome?.label === 'Ничего не изменено'
    ? text.replace(/\nИзменений нет\.$/u, '').replace(/^Не удалось записать, ничего не изменено\.$/u, 'Не удалось записать.')
    : text
  return reason.split('\nУже применено:')[0]!
    .replace('Задайте OPENAI_API_KEY на сервере для работы помощника.', 'Для работы помощника нужен ключ OpenAI.')
    .replace('Проверьте AI_PROXY_URL на сервере.', 'Проверьте настройки подключения.')
    .replace('Ответ модели достиг лимита токенов.', 'Ответ слишком длинный. Уточните запрос.')
})
const parts = computed(() => text.value.split(/(\*\*[^*\n]+\*\*)/g))
const busy = ref(false)
const error = ref('')
const confirming = ref(false)
const confirmError = ref('')
const canConfirm = computed(() => props.message.proposal?.parts.some(part => part.status === 'pending'))
const undone = ref(false)
const expanded = ref(false)
const canUndo = computed(() => (props.lastChanged || expanded.value) && props.message.undo === 'available' && !undone.value)
const outcome = computed(() => {
  const result = props.message.outcome
  if (props.message.photoPlan && result?.label === 'Ничего не изменено' && !props.message.changes.length) return
  // Сервер уже подтвердил отмену в журнале. Старые ходы могут не войти в свежую страницу.
  return result && undone.value ? { ...result, label: 'Отменено' } : result
})
let undoId: string | undefined

const partLabels = { processing: 'В работе…', done: 'Готово', error: 'Ошибка', clarification: 'Нужно уточнение' }
function partText(part: ProposalPart) {
  if (part.status === 'replaced') return part.draft + ' · Заменено'
  return part.status === 'pending' ? part.draft : part.text || partLabels[part.status]
}

async function submitProposal() {
  const proposal = props.message.proposal
  if (!proposal || !canConfirm.value || confirming.value) return
  confirming.value = true
  confirmError.value = ''
  try {
    await props.confirmProposal(proposal.id)
  }
  catch (e) {
    confirmError.value = e instanceof RequestError ? e.message : 'Не удалось подтвердить отправку. Повторите попытку.'
  }
  finally { confirming.value = false }
}

async function undo() {
  if (!props.message.replyTo || busy.value) return
  busy.value = true
  error.value = ''
  undoId ??= newClientId()
  try {
    await api('/undo', { method: 'POST', notifySelf: true, body: { messageId: props.message.replyTo, clientId: undoId } })
    undone.value = true
    emit('undone')
  }
  catch (e) {
    error.value = e instanceof RequestError ? e.message : 'Не удалось получить подтверждение отмены. Повторите попытку.'
  }
  finally { busy.value = false }
}
</script>

<template>
  <UChatMessage
    :id="message.id" :role="message.role" :parts="[]" compact variant="naked" :data-message-id="message.id"
    :data-testid="user ? 'user-message' : 'assistant-message'" :side="user ? 'right' : 'left'"
    :tabindex="user ? undefined : -1"
    :ui="{ container: [user ? 'max-w-[89%]' : '', 'pb-0'], body: 'min-w-0 max-w-full' }"
    class="text-[16px] leading-[1.55] text-highlighted lg:text-[15px]"
  >
    <template v-if="user" #body>
      <div class="grid justify-items-end gap-1.5">
        <ChatPhotos v-if="message.photos?.length" :photos="message.photos" />
        <p v-if="message.text" class="rounded-[18px] bg-elevated px-4 py-3 wrap-anywhere whitespace-pre-wrap"><InlineText :text="message.text" /></p>
      </div>
    </template>
    <template v-else #body>
      <p v-if="processing" role="status" class="truncate text-sm text-muted">
        {{ message.steps.at(-1)?.label ?? (text ? 'Пишу ответ…' : 'Обрабатываю…') }}
      </p>
      <p v-if="text" class="wrap-anywhere whitespace-pre-wrap">
        <template v-for="(part, index) in parts" :key="index">
          <strong v-if="index % 2" class="font-semibold"><InlineText :text="part.slice(2, -2)" /></strong>
          <InlineText v-else :text="part" />
        </template>
      </p>
      <div v-if="report?.length" data-testid="chat-period-report" class="mt-3 space-y-3 text-sm">
        <section v-for="(group, index) in report" :key="index" :aria-labelledby="`${reportId}-${index}`">
          <h3 :id="`${reportId}-${index}`" class="text-[13px] font-medium wrap-anywhere text-muted"><InlineText :text="group.heading" /></h3>
          <dl class="divide-y divide-default border-b border-default">
            <div v-for="(row, rowIndex) in group.rows" :key="rowIndex" class="flex items-baseline justify-between gap-3 py-1.5">
              <dt class="min-w-0 wrap-anywhere"><InlineText :text="row.label" /></dt>
              <dd class="max-w-[65%] shrink-0 wrap-anywhere text-end text-muted tabular-nums"><InlineText :text="row.value" /></dd>
            </div>
          </dl>
        </section>
      </div>
      <div v-if="!processing && message.proposal" data-testid="chat-proposal">
        <ChatPhotos v-if="message.photos?.length" :photos="message.photos" />
        <ul aria-live="polite" class="space-y-1">
          <li v-for="part in message.proposal.parts" :key="part.sectionId" class="wrap-anywhere" data-testid="chat-proposal-part">
            <InlineText :text="`${part.name}: ${partText(part)}`" class="whitespace-pre-wrap" />
            <template v-if="part.chatId">
              <span aria-hidden="true"> · </span>
              <UButton
                type="button" variant="link" class="min-h-11 px-0 align-baseline"
                @click="emit('openTransition', { sectionId: part.sectionId, name: part.name, chatId: part.chatId, draft: '' })"
              >
                Открыть
              </UButton>
            </template>
          </li>
        </ul>
        <UButton v-if="canConfirm" type="button" class="mt-2 min-h-11" :loading="confirming" @click="submitProposal">
          {{ message.proposal.withPhotos ? 'Передать с фото' : 'Отправить' }}
        </UButton>
        <p v-if="canConfirm && confirmError" role="alert" class="mt-1 text-sm text-error">{{ confirmError }}</p>
      </div>
      <div v-if="!processing && message.transitions?.length" class="flex flex-col items-start">
        <UButton
          v-for="(target, index) in message.transitions" :key="index" type="button" variant="link"
          class="min-h-11 whitespace-normal px-0 text-start wrap-anywhere"
          @click="emit('openTransition', target)"
        >
          <InlineText :text="target.sectionId === null ? 'На главную' : `Открыть «${target.name}»`" />
        </UButton>
      </div>
      <template v-if="!processing && message.photoPlan">
        <div
          v-if="message.photoPlan.status === 'pending'" ref="photoCard" :aria-busy="decidingPhoto || undefined"
          class="mt-2 max-w-md rounded-xl border border-default px-3.5 py-3 text-[15px]"
        >
          <dl class="grid grid-cols-[fit-content(48%)_1fr] gap-x-4 gap-y-1.5 whitespace-pre-wrap">
            <template v-for="(detail, index) in message.photoPlan.details" :key="index">
              <dt class="min-w-0 wrap-anywhere text-muted" :class="{ 'col-span-2': detail.value === undefined }"><InlineText :text="detail.label" /></dt>
              <dd v-if="detail.value !== undefined" class="min-w-0 wrap-anywhere text-end text-highlighted"><InlineText :text="detail.value" /></dd>
            </template>
          </dl>
          <div class="mt-2 flex flex-wrap items-center gap-2">
            <UButton
              type="button" class="min-h-11 text-[15px]" :aria-disabled="decidingPhoto || undefined"
              @click="emit('decidePhoto', message.photoPlan.id, 'accept')"
            >
              Записать
            </UButton>
            <UButton
              type="button" variant="ghost" class="min-h-11 text-[15px]" :aria-disabled="decidingPhoto || undefined"
              @click="emit('decidePhoto', message.photoPlan.id, 'decline')"
            >
              Нет
            </UButton>
          </div>
        </div>
        <p v-else-if="message.photoPlan.status === 'stale'" role="status" class="text-sm text-muted">
          Данные изменились. Попросите проверить фото ещё раз.
        </p>
        <p v-else-if="message.photoPlan.status === 'declined'" role="status" class="text-sm text-muted">Не записано</p>
        <p v-else-if="message.photoPlan.status === 'replaced'" role="status" class="text-sm text-muted">Предложение заменено</p>
      </template>
      <TurnSummary
        v-if="!processing && outcome"
        v-model:open="expanded" :outcome="outcome" aria-live="polite"
      >
        <template v-if="canUndo" #actions>
          <UButton
            type="button" :loading="busy" color="neutral" variant="link"
            class="min-h-11 min-w-11 px-0 text-[13px] font-normal text-muted outline-primary hover:text-highlighted" @click="undo"
          >
            Отменить
          </UButton>
        </template>
      </TurnSummary>
      <div
        v-if="rulePrompt" ref="ruleCard" data-testid="rule-suggestion" :aria-busy="decidingRule || undefined"
        class="mt-2 max-w-md rounded-xl border border-default px-3.5 pt-3 pb-1.5 text-sm"
      >
        <p class="mb-0.5 text-[13px] text-muted">{{ rulePrompt }}</p>
        <p class="wrap-anywhere whitespace-pre-wrap text-highlighted"><InlineText :text="message.ruleSuggestion!.text" /></p>
        <div class="mt-1 flex flex-wrap gap-x-4">
          <UButton
            type="button" variant="link" class="min-h-11 px-0"
            :aria-disabled="decidingRule || undefined" @click="emit('decideRule', 'accept')"
          >
            Запомнить
          </UButton>
          <UButton
            type="button" variant="link" color="neutral" class="min-h-11 px-0 text-muted"
            :aria-disabled="decidingRule || undefined" @click="emit('decideRule', 'decline')"
          >
            Не надо
          </UButton>
        </div>
      </div>
      <UButton
        v-if="message.status === 'error' && !message.needsNewChat" type="button" variant="link" :disabled="retryDisabled"
        class="min-h-11 min-w-11 px-0 outline-primary" @click="emit('retry')"
      >
        Повторить
      </UButton>
      <p v-if="error && canUndo" class="mt-1 text-sm text-error" role="alert">
        {{ error }}
      </p>
    </template>
  </UChatMessage>
</template>
