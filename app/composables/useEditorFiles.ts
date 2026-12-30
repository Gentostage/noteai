import { undo } from '@codemirror/commands'
import type { EditorView } from '@codemirror/view'
import { fileKey, maxFileSize, type FileInfo } from '#shared/files'
import { editorFiles, fileChange, type FileBlock } from '~/utils/editor-files'
import { FilePreparationError, prepareFileForUpload } from '~/utils/heic'
import { beforeLeavingEntry } from './usePlannerPages'

type Upload = { source: File, block: FileBlock, prepared?: boolean, preparation?: AbortController, request?: XMLHttpRequest }

function clipboardName(name: string, timeZone?: string) {
  if (name && name !== 'image.png') return name
  const parts = new Intl.DateTimeFormat('ru-RU', {
    day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone,
  }).formatToParts(new Date())
  const { day, month, year, hour, minute } = Object.fromEntries(parts.map(part => [part.type, part.value]))
  return `Снимок ${day}.${month}.${year} ${hour}-${minute}.png`
}

export function useEditorFiles(editor: () => EditorView | undefined, pending: (value: boolean) => void) {
  const toast = useToast()
  const api = useNoteApi()
  const windowId = useWindowId()
  const session = useSession()
  const { account, generation } = session.value!
  const base = useRuntimeConfig().public.apiBase.replace(/\/$/, '')
  const guard = inject(beforeLeavingEntry)
  const picker = useTemplateRef<HTMLInputElement>('attachmentPicker')
  const viewer = ref<{ images: FileInfo[], index: number }>()
  const uploads = new Map<string, Upload>()
  const known = new Map<string, FileInfo | null>()
  const missing = new Set<string>()
  const lookingUp = new Set<string>()
  const controller = new AbortController()
  let lookupTimer: ReturnType<typeof setTimeout> | undefined
  let toastId: string | number | undefined
  let atCursor = false

  const blocks = editorFiles({
    context: getCurrentInstance()!.appContext,
    lookup(name) {
      const key = fileKey(name)
      const file = known.get(key)
      if (missing.has(key)) return { name, error: 'Ошибка загрузки', retryable: true }
      return { name, file: file ?? undefined, loading: file === undefined }
    },
    upload(id) { return uploads.get(id)!.block },
    retry(id) {
      const task = uploads.get(id)
      if (task) {
        task.block = { name: task.block.name, progress: 0 }
        refresh()
        nextUpload()
      }
    },
    resolve(name) {
      missing.delete(fileKey(name))
      refresh()
      loadNames()
    },
    cancel,
    removed(view) {
      const after = view.state.doc
      toastId = toast.add({
        title: 'Убрано из записи', duration: 6000,
        actions: [{ label: 'Отменить', closeOnClick: true, onClick() {
          if (editor()?.state.doc === after) undo(view)
        } }],
      }).id
    },
    open(images, index) { viewer.value = { images, index } },
  })

  function refresh() { editor()?.dispatch({ effects: fileChange.of({}) }) }
  function remember(files: FileInfo[]) {
    for (const file of files) {
      const key = fileKey(file.name)
      known.set(key, file)
      missing.delete(key)
    }
  }

  // Готовые имена приходят вместе с записью. Неизвестные в набранном тексте
  // или локальном черновике разрешаем одним запросом на всю пачку.
  function changed() {
    if (toastId !== undefined) toast.remove(toastId)
    toastId = undefined
    clearTimeout(lookupTimer)
    lookupTimer = setTimeout(loadNames, 180)
  }
  async function loadNames() {
    const view = editor()
    if (!view) return
    const names = [...blocks.names(view)].filter(key => !known.has(key) && !lookingUp.has(key) && !missing.has(key))
    if (!names.length) return
    for (const key of names) lookingUp.add(key)
    try {
      const files = await api<FileInfo[]>('/files/resolve', { method: 'POST', body: { names }, signal: controller.signal })
      for (const key of names) if (!known.has(key)) known.set(key, null)
      remember(files)
    }
    catch {
      for (const key of names) if (!known.has(key)) missing.add(key)
    }
    finally {
      for (const key of names) lookingUp.delete(key)
      if (!controller.signal.aborted) refresh()
    }
  }

  function cancel(id: string) {
    const task = uploads.get(id)
    uploads.delete(id)
    task?.preparation?.abort()
    task?.request?.abort()
    editor()?.dispatch({ effects: fileChange.of({ remove: id }) })
    if (!uploads.size) pending(false)
    nextUpload()
  }

  // По одному на редактор, чтобы несколько файлов в одной точке сохранили порядок.
  function nextUpload() {
    if ([...uploads.values()].some(task => task.preparation || task.request)) return
    for (const [id, task] of uploads) {
      if (task.block.error) continue
      void upload(id, task)
      return
    }
  }

  async function upload(id: string, task: Upload) {
    if (!task.prepared) {
      const preparation = new AbortController()
      task.preparation = preparation
      try {
        const source = await prepareFileForUpload(task.source, preparation.signal)
        if (preparation.signal.aborted) return
        if (source.name !== task.source.name) task.block = { name: source.name, progress: 0 }
        task.source = source
        task.prepared = true
      }
      catch (error) {
        if (preparation.signal.aborted) return
        task.block = { name: task.block.name, error: error instanceof FilePreparationError ? error.message : 'Не удалось прочитать файл. Выберите его снова.' }
      }
      finally { task.preparation = undefined }
      refresh()
      if (task.block.error) {
        nextUpload()
        return
      }
    }

    const request = new XMLHttpRequest()
    task.request = request
    request.open('POST', base + '/files')
    request.withCredentials = true
    request.responseType = 'json'
    request.setRequestHeader('Content-Type', 'application/octet-stream')
    request.setRequestHeader('X-NoteAI', '1')
    request.setRequestHeader('X-NoteAI-Window', windowId)
    request.setRequestHeader('X-NoteAI-Account', account.id)
    request.setRequestHeader('X-NoteAI-Generation', generation)
    request.setRequestHeader('X-NoteAI-Client-Id', id)
    request.setRequestHeader('X-NoteAI-File-Name', encodeURIComponent(task.block.name))
    request.upload.onprogress = (event) => {
      if (!event.lengthComputable || !event.total || !uploads.has(id)) return
      task.block = { name: task.block.name, progress: event.loaded / event.total }
      refresh()
    }
    request.onloadend = () => {
      const view = editor()
      if (!view || !uploads.has(id)) return
      task.request = undefined
      if (request.status === 200 && request.response?.id) {
        const file: FileInfo = request.response
        remember([file])
        uploads.delete(id)
        blocks.complete(view, id, file)
        if (!uploads.size) pending(false)
      }
      else {
        const error = request.response?.error?.message || 'Не удалось загрузить'
        task.block = { name: task.block.name, error, retryable: request.status !== 413 }
        refresh()
      }
      nextUpload()
    }
    request.send(task.source)
  }

  function add(files: FileList, at: number, pasted = false) {
    const view = editor()
    if (!view || view.state.readOnly || !files.length) return
    const ids = []
    for (const source of files) {
      const name = pasted ? clipboardName(source.name, session.value?.timeZone) : source.name || 'Файл'
      const block = source.size > maxFileSize ? { name, error: 'Больше 50 МБ' } : { name, progress: 0 }
      const id = newUuid()
      uploads.set(id, { source, block })
      ids.push(id)
    }
    pending(true)
    view.dispatch({ effects: fileChange.of({ add: { ids, at }, drop: null }) })
    view.requestMeasure({ read: view => view.dom.querySelector<HTMLElement>('.md-file-block [role=progressbar]'),
      write: element => element?.parentElement?.scrollIntoView({ block: 'nearest' }) })
    nextUpload()
  }

  function pickFiles() {
    const view = editor()
    if (!view || view.state.readOnly) return
    atCursor = view.hasFocus
    picker.value?.click()
  }
  function picked() {
    const view = editor()
    const input = picker.value
    if (!view || !input?.files) return
    add(input.files, atCursor ? view.state.selection.main.head : view.state.doc.length)
    input.value = ''
  }
  function paste(event: ClipboardEvent) {
    const view = editor()
    const files = event.clipboardData?.files
    if (!view || !files?.length) return
    event.preventDefault()
    event.stopPropagation()
    add(files, view.hasFocus ? view.state.selection.main.head : view.state.doc.length, true)
  }
  function drag(event: DragEvent) {
    const view = editor()
    const data = event.dataTransfer
    if (!view || !data?.types.includes('Files')) return
    event.preventDefault()
    event.stopPropagation()
    if (view.state.readOnly) return
    let drop: number | null = null
    if (event.type === 'dragleave') {
      if (event.relatedTarget instanceof Node && (event.currentTarget as Node).contains(event.relatedTarget)) return
    }
    else {
      data.dropEffect = 'copy'
      const height = Math.min(view.contentHeight, Math.max(0, event.clientY - view.documentTop))
      drop = view.state.doc.lineAt(view.lineBlockAtHeight(height).to).to
      if (event.type === 'drop' && data.files.length) return add(data.files, drop)
    }
    if (blocks.drop(view) !== drop) view.dispatch({ effects: fileChange.of({ drop }) })
  }

  function warn(event: BeforeUnloadEvent) {
    if (!uploads.size) return
    event.preventDefault()
    event.returnValue = true
  }
  function leave() {
    return !uploads.size || window.confirm('Не все файлы прикреплены. Отменить загрузку и выйти из записи?')
  }
  onMounted(() => {
    if (guard) guard.value = leave
    window.addEventListener('beforeunload', warn)
  })
  onBeforeUnmount(() => {
    if (guard?.value === leave) guard.value = undefined
    window.removeEventListener('beforeunload', warn)
    if (toastId !== undefined) toast.remove(toastId)
    controller.abort()
    clearTimeout(lookupTimer)
    const tasks = [...uploads.values()]
    uploads.clear()
    for (const task of tasks) {
      task.preparation?.abort()
      task.request?.abort()
    }
  })
  return { extension: blocks.extension, viewer, remember, changed, pickFiles, picked, paste, drag }
}
