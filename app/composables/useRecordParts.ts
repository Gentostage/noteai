import type { Catalog, QueryResult, RecordRow } from '#shared/model'
import type { ExpectedParts, RecordParts } from '#shared/record-parts'
import { recordErrorText } from './useCollectionRows'
import { partChanged, partLine, recordPartTables, type PartLine, type PartTable } from '~/utils/recordParts'
import { recordEdit } from '~/utils/recordForm'

export function useRecordParts(props: {
  collectionId: string, catalog: Catalog, row?: RecordRow, copy?: { row: RecordRow, now: Date },
  timeZone: string, currency: string, locked: boolean,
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
  const more = computed(() => !props.copy && loaded.value < (state.value?.total ?? 0))
  const expected = computed<ExpectedParts | undefined>(() => props.row && state.value ? {
    collectionId: props.collectionId, recordId: props.row.id, expectedVersion: props.row.version, revision: state.value.revision,
  } : undefined)
  let request: AbortController | undefined
  let copying: AbortController | undefined
  let retryMore = false
  let offset = 0

  const sections = computed(() => tables.map((table) => {
    const current = lines.value.filter(line => line.table.link.id === table.link.id)
    const byGroup = Map.groupBy(current, line => line.groupId)
    if (!table.group && !byGroup.size) byGroup.set('', [])
    const info = new Map(state.value?.groups.filter(entry => entry.fieldId === table.link.id)
      .map(entry => [entry.groupId ?? '', entry]))
    const used = new Set([...byGroup.keys(), ...info.keys()])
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

  function readParts(recordId: string, offset: number, signal: AbortSignal) {
    return api<RecordParts>('/record-parts', {
      method: 'POST', signal, body: { collectionId: props.collectionId, recordId, offset },
    })
  }

  async function loadCopy(source: NonNullable<typeof props.copy>) {
    if (state.value || loading.value) return
    const controller = new AbortController()
    request = controller
    loading.value = true
    error.value = ''
    try {
      const fetched: PartLine[] = []
      let first: RecordParts | undefined
      do {
        const page = await readParts(source.row.id, fetched.length, controller.signal)
        if (controller.signal.aborted) return
        first ??= page
        if (page.version !== source.row.version || page.revision !== first.revision || page.total !== first.total
          || !page.rows.length && fetched.length < first.total) {
          throw new Error('Запись или строки внутри неё изменились. Откройте запись заново.')
        }
        for (const { fieldId, row } of page.rows) {
          const table = tables.find(table => table.link.id === fieldId)
          if (!table || !row) throw new Error('Состав записи изменился. Откройте запись заново.')
          fetched.push(partLine(table, row, props.catalog, props.timeZone, props.currency, source.now))
        }
      } while (fetched.length < first.total)
      lines.value = fetched
      state.value = { total: first.total, revision: first.revision, groups: [] }
    }
    catch (e) {
      if (!controller.signal.aborted) error.value = recordErrorText(e)
    }
    finally {
      if (!controller.signal.aborted) loading.value = false
    }
  }

  async function load(mode: 'refresh' | 'append' | { line: PartLine, key?: string } = 'refresh') {
    if (props.copy) return loadCopy(props.copy)
    const append = mode === 'append'
    const saved = typeof mode === 'object' ? mode : undefined
    if (!props.row || !tables.length) return
    request?.abort()
    const controller = new AbortController()
    request = controller
    loading.value = true
    error.value = ''
    retryMore = append
    try {
      const start = append ? offset : 0
      const wanted = append ? start + 1 : offset
      const fetched: PartLine[] = []
      let first: RecordParts | undefined
      do {
        const response = await readParts(props.row.id, start + fetched.length, controller.signal)
        if (controller.signal.aborted) return
        const locked = mode === 'refresh' && (dirty.value || props.locked)
        if (response.version !== props.row.version || first && first.revision !== response.revision
          || state.value && (append || locked) && state.value.revision !== response.revision) {
          return conflict()
        }
        if (state.value && locked) return
        first ??= response
        for (const { fieldId, row } of response.rows) {
          const table = tables.find(table => table.link.id === fieldId)
          if (!table) return conflict()
          fetched.push(partLine(table, row, props.catalog, props.timeZone, props.currency))
        }
      } while (start + fetched.length < Math.min(wanted, first.total))
      const page = [...lines.value.slice(0, start), ...fetched]
      const visible = new Map(page.map(line => [line.key, line]))
      // Новая строка может попасть за пределы загруженных страниц. Показываем её
      // сразу, но в offset учитываем только непрерывную часть списка.
      if (append || saved) {
        for (const line of lines.value.slice(offset)) {
          if (line.key !== saved?.line.key) visible.set(line.key, line)
          else if (saved.key && !visible.has(saved.key)) {
            const updated = await readLine(line.table, saved.key, controller.signal)
            if (controller.signal.aborted) return
            if (!updated) return conflict()
            visible.set(updated.key, updated)
          }
        }
      }
      if (!append) state.value = { total: first.total, revision: first.revision, groups: first.groups }
      offset = page.length
      lines.value = [...visible.values()]
      return true
    }
    catch (e) {
      if (controller.signal.aborted) return
      if (saved) throw e
      error.value = recordErrorText(e)
    }
    finally {
      if (!controller.signal.aborted) loading.value = false
    }
  }

  async function readLine(table: PartTable, id: string, signal: AbortSignal) {
    const ids = [...table.fields, ...table.calculations].map(field => field.id)
    if (table.group) ids.push(table.group.id)
    if (table.orderId) ids.push(table.orderId)
    const result = await api<QueryResult>('/query', {
      method: 'POST', signal,
      body: {
        collectionId: table.link.collectionId, recordIds: [id], limit: 1,
        filters: [{ field: { fieldId: table.link.id }, op: 'eq', value: props.row!.id }],
        select: ids.map(fieldId => ({ key: fieldId, field: { fieldId } })),
      },
    })
    const row = result.rows[0] as RecordRow | undefined
    if (row) return partLine(table, row, props.catalog, props.timeZone, props.currency)
  }

  // У длинной группы последняя строка может быть на следующей странице.
  async function copyLast(table: PartTable, lastId: string) {
    const controller = new AbortController()
    copying = controller
    adding.value = true
    try {
      const line = await readLine(table, lastId, controller.signal)
      if (!line) conflict()
      return line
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
      edit.copiedTimes = { ...last.edit.copiedTimes }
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
    lines.value = lines.value.filter(item => item.key !== line.key)
  }

  onMounted(() => { void load() })
  onScopeDispose(() => {
    request?.abort()
    copying?.abort()
  })
  return { sections, lines, state, dirty, loading, error, adding, expected, more, load, add, remove, retry: () => load(retryMore ? 'append' : 'refresh') }
}
