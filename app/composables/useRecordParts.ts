import type { Catalog, QueryResult, RecordRow } from '#shared/model'
import type { ExpectedParts, RecordParts } from '#shared/record-parts'
import { recordErrorText } from './useCollectionRows'
import { partChanged, partLine, recordPartTables, type PartLine, type PartTable } from '~/utils/recordParts'
import { recordEdit } from '~/utils/recordForm'

export function useRecordParts(props: {
  collectionId: string, catalog: Catalog, row?: RecordRow, timeZone: string, currency: string, locked: boolean,
}, conflict: () => void) {
  const api = useNoteApi()
  const tables = recordPartTables(props.catalog, props.collectionId)
  const lines = ref<PartLine[]>([])
  const state = shallowRef<Pick<RecordParts, 'total' | 'revision' | 'groups'>>()
  const dirty = computed(() => lines.value.some(partChanged))
  const loading = ref(false)
  const error = ref('')
  const adding = ref(false)
  const loaded = computed(() => lines.value.filter(line => line.row).length)
  const more = computed(() => loaded.value < (state.value?.total ?? 0))
  const expected = computed<ExpectedParts | undefined>(() => props.row && state.value ? {
    collectionId: props.collectionId, recordId: props.row.id, expectedVersion: props.row.version, revision: state.value.revision,
  } : undefined)
  let request: AbortController | undefined
  let copying: AbortController | undefined
  let retryMore = false

  const sections = computed(() => tables.map((table) => {
    const current = lines.value.filter(line => line.table.link.id === table.link.id)
    const byGroup = Map.groupBy(current.filter(line => !line.removed), line => line.groupId)
    if (!table.group && !byGroup.size) byGroup.set('', [])
    const info = new Map(state.value?.groups.filter(entry => entry.fieldId === table.link.id)
      .map(entry => [entry.groupId ?? '', entry]))
    const used = new Set(byGroup.keys())
    const known = new Set(current.map(line => line.key))
    for (const [id, summary] of info) {
      if (!known.has(summary.lastId)) used.add(id)
    }
    const groups = [...byGroup].sort(([a], [b]) => Number(!a) - Number(!b)).map(([id, members]) => {
      const summary = info.get(id)
      const fresh = !members.some(line => line.row)
      const visible = table.fields.filter(field => fresh || field.required || summary?.filled.includes(field.id)
        || members.some(line => line.edit.initial[field.id]!.value.trim() || line.edit.draft[field.id]!.value.trim()))
      return {
        id, label: table.group ? members[0]?.groupName : undefined, members, visible, summary,
        hidden: visible.length < table.fields.length,
      }
    })
    const options = table.group?.type === 'choice'
      ? props.catalog.options.filter(option => option.fieldId === table.group?.id && !used.has(option.id))
        .map(option => ({ value: option.id, label: option.name }))
      : []
    return { table, groups, used: [...used], options }
  }))

  async function load(append = false) {
    if (!props.row || !tables.length) return
    request?.abort()
    const controller = new AbortController()
    request = controller
    loading.value = true
    error.value = ''
    retryMore = append
    try {
      const start = append ? loaded.value : 0
      const wanted = append ? start + 1 : loaded.value
      const fetched: PartLine[] = []
      let first: RecordParts | undefined
      do {
        const response = await api<RecordParts>('/record-parts', {
          method: 'POST', signal: controller.signal,
          body: { collectionId: props.collectionId, recordId: props.row.id, offset: start + fetched.length },
        })
        if (controller.signal.aborted) return
        if (response.version !== props.row.version || first && first.revision !== response.revision
          || state.value && (append || dirty.value || props.locked) && state.value.revision !== response.revision) {
          return conflict()
        }
        if (state.value && !append && (dirty.value || props.locked)) return
        first ??= response
        for (const { fieldId, row } of response.rows) {
          const table = tables.find(table => table.link.id === fieldId)
          if (!table) return conflict()
          fetched.push(partLine(table, row, props.catalog, props.timeZone, props.currency))
        }
      } while (start + fetched.length < Math.min(wanted, first.total))
      if (!append) {
        state.value = { total: first.total, revision: first.revision, groups: first.groups }
        lines.value = fetched
      }
      else lines.value = [...lines.value.filter(line => line.row), ...fetched, ...lines.value.filter(line => !line.row)]
    }
    catch (e) {
      if (!controller.signal.aborted) error.value = recordErrorText(e)
    }
    finally {
      if (!controller.signal.aborted) loading.value = false
    }
  }

  // У длинной группы последняя строка может быть на следующей странице.
  async function copyLast(table: PartTable, lastId: string) {
    const controller = new AbortController()
    copying = controller
    adding.value = true
    try {
      const result = await api<QueryResult>('/query', {
        method: 'POST', signal: controller.signal,
        body: { collectionId: table.link.collectionId, recordIds: [lastId], limit: 1,
          select: table.fields.map(field => ({ key: field.id, field: { fieldId: field.id } })) },
      })
      const row = result.rows[0] as RecordRow | undefined
      if (!row) {
        conflict()
        return
      }
      return partLine(table, row, props.catalog, props.timeZone, props.currency)
    }
    catch {
      if (!controller.signal.aborted) error.value = 'Не удалось прочитать последнюю строку.'
    }
    finally { adding.value = false }
  }

  async function add(table: PartTable, groupId: string, groupName: string) {
    if (adding.value) return
    const section = sections.value.find(section => section.table.link.id === table.link.id)!
    const group = section.groups.find(group => group.id === groupId)
    const members = group?.members ?? []
    let last = members.at(-1)
    const tail = group?.summary
    if (tail && last?.row && !lines.value.some(line => line.key === tail.lastId)) {
      last = await copyLast(table, tail.lastId)
      if (!last) return
    }
    const edit = recordEdit(table.fields, undefined, props.timeZone, props.currency)
    if (last) {
      for (const [id, input] of Object.entries(last.edit.draft)) edit.draft[id] = { ...input }
      edit.incompleteDates = new Set(last.edit.incompleteDates)
    }
    let maximum = tail?.maximum ?? null
    for (const member of members) {
      if (member.order !== null) maximum = maximum === null ? member.order : Math.max(member.order, maximum)
    }
    const order = table.orderId ? (maximum ?? 0) + 1 : null
    const key = newUuid()
    lines.value.push({ key, table, edit, order, groupId, groupName })
    return key
  }

  function remove(line: PartLine) {
    if (line.row) line.removed = true
    else lines.value = lines.value.filter(item => item.key !== line.key)
  }

  onMounted(() => { void load() })
  onScopeDispose(() => {
    request?.abort()
    copying?.abort()
  })
  return { sections, lines, state, dirty, loading, error, adding, expected, more, load, add, remove, retry: () => load(retryMore) }
}
