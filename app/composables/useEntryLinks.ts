import { entryTokens } from '#shared/entry-links'
import type { EntryArea, EntryCommand, EntryDetail, EntryLink, EntrySuggestion, EntrySuggestions } from '#shared/planner'
import type { FollowLink } from '~/utils/editor-links'
import { entryDirty, type EntryDraft } from './useEntryDrafts'

export function useEntryLinks(
  store: ReturnType<typeof useEntryDrafts>, draft: ShallowRef<EntryDraft | undefined>,
  detail: ShallowRef<EntryDetail | undefined>, uploading: Ref<boolean>, failed: Ref<string>,
  { send, pending }: ReturnType<typeof useEntryAction>, openRelated: (id: string, area: EntryArea, created?: boolean, heading?: string) => void,
) {
  const api = useNoteApi()
  const opening = ref(false)
  const links = shallowRef<EntryLink[]>([])
  const choices = shallowRef<{ token: FollowLink, items: EntrySuggestion[] }>()
  const values = computed(() => draft.value?.values)
  const dirty = computed(() => !!draft.value && entryDirty(draft.value))
  const manageable = computed(() => !!draft.value?.id && !draft.value.busy && !pending.value && !dirty.value && !uploading.value)

  async function prepareNavigation(source: EntryDraft) {
    if (source.busy) await new Promise<void>((resolve) => {
      const stop = watch(() => source.busy, busy => { if (!busy) { stop(); resolve() } })
    })
    if (source !== draft.value || uploading.value || pending.value) return false
    return !await store.flush(source) && source === draft.value && manageable.value
  }

  function heading(token: FollowLink) {
    return token.headingAt ? token.title.slice(token.headingAt + 1).trim() : undefined
  }

  async function bindTarget(token: FollowLink, target?: EntrySuggestion) {
    const source = draft.value
    if (!source?.id || !source.version || !manageable.value) return
    choices.value = undefined
    const commands: EntryCommand[] = []
    if (!target) commands.push({ op: 'create', area: 'notes', title: token.title.slice(0, token.headingAt).trim(), ref: 'newNote' })
    commands.push({ op: 'update', id: source.id, expectedVersion: source.version,
      links: [{ at: token.at, targetId: target?.id ?? '$newNote', headingAt: token.headingAt }] })
    const saved = await send(commands)
    if (saved && source === draft.value) openRelated(target?.id ?? saved.refs.newNote!, target?.area ?? 'notes', !target, heading(token))
  }

  async function follow(token: FollowLink) {
    if (token.targetId && token.area) return openRelated(token.targetId, token.area, false, heading(token))
    const source = draft.value
    if (!source || pending.value || opening.value) return
    opening.value = true
    try {
      if (!await prepareNavigation(source)) return
      // Удалённая цель сохраняет свой ID для отмены. Тёзку без выбора не подставляем.
      if (token.targetId) return await bindTarget(token)
      const result = await api<EntrySuggestions>('/planner/links?' + new URLSearchParams({ query: token.title, resolve: '1' }))
      if (source !== draft.value) return
      const match = { ...token, headingAt: result.headingAt }
      if (result.items.length > 1) choices.value = { token: match, items: result.items }
      else await bindTarget(match, result.items[0])
    }
    catch { failed.value = 'Не удалось открыть ссылку. Проверьте подключение.' }
    finally { opening.value = false }
  }

  watch(() => draft.value?.version, async (version, _, cleanup) => {
    const current = values.value
    const id = draft.value?.id
    if (!version || !id || !current || dirty.value || version === detail.value?.entry.version
      || !current.body.includes('[[') || current.body === detail.value?.entry.body) return
    // Новые ссылки, вставленные как текст без выбора в подсказке, разрешает сервер.
    const bound = new Set(current.links?.map(link => link.at))
    if (!entryTokens(current.body).some(token => !bound.has(token.at))) return
    const controller = new AbortController()
    cleanup(() => controller.abort())
    const query = new URLSearchParams({ sourceId: id, version: String(version) })
    try {
      const result = await api<{ links: EntryLink[] | null }>('/planner/links?' + query, { signal: controller.signal })
      if (result.links && !dirty.value && draft.value?.version === version) links.value = result.links
    }
    catch { /* При открытии ссылки доступен обычный поиск цели. */ }
  }, { flush: 'post' })

  return { links, choices, opening, follow, bindTarget, prepareNavigation, manageable, dirty, values }
}
