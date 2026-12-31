import type { Ref } from 'vue'
import type { Board, BoardCard } from '#shared/boards'
import type { EntryCommand } from '#shared/planner'
import { useArrangeGesture, type ArrangeGestureAction, type ArrangePoint, type ArrangeScroll } from './useArrangeGesture'

const cardSelector = '[data-board-card]'
const columnSelector = '[data-board-column]'

type ColumnNodes = { id: string, node: HTMLElement, list: HTMLElement, cards: HTMLElement[] }

function columnsIn(root: HTMLElement, source: HTMLElement) {
  const columns: ColumnNodes[] = []
  for (const node of root.querySelectorAll<HTMLElement>(columnSelector)) {
    const id = node.dataset.boardColumn
    const list = node.querySelector<HTMLElement>('[data-board-card-list]')
    if (!id || !list) continue
    const cards = Array.from(list.querySelectorAll<HTMLElement>(cardSelector)).filter(card => card !== source)
    columns.push({ id, node, list, cards })
  }
  return columns
}

function columnAt(root: HTMLElement, columns: ColumnNodes[], point: ArrangePoint) {
  const bounds = root.getBoundingClientRect()
  if (point.x < bounds.left || point.x > bounds.right || point.y < bounds.top || point.y > bounds.bottom) return
  const x = point.x - bounds.left + root.scrollLeft
  let first = 0
  let last = columns.length - 1
  while (first <= last) {
    const middle = Math.floor((first + last) / 2)
    const column = columns[middle]!
    const left = column.node.offsetLeft
    if (x < left) last = middle - 1
    else if (x >= left + column.node.offsetWidth) first = middle + 1
    else return column
  }
}

function cardAfter(list: HTMLElement, cards: HTMLElement[], y: number) {
  const offset = y - list.getBoundingClientRect().top + list.scrollTop
  // Геометрия карточек монотонна. При прокрутке читаем только середины для поиска.
  let first = 0
  let last = cards.length
  while (first < last) {
    const middle = Math.floor((first + last) / 2)
    const card = cards[middle]!
    if (offset < card.offsetTop + card.offsetHeight / 2) last = middle
    else first = middle + 1
  }
  return cards[first] ?? null
}

function movedBoard(board: Board, card: BoardCard, parentId: string, beforeId: string | null): Board {
  return {
    ...board,
    columns: board.columns.map((column) => {
      if (column.id !== parentId && column.id !== card.parentId) return column
      const cards = column.cards.filter(item => item.id !== card.id)
      if (column.id === parentId) {
        const index = beforeId ? cards.findIndex(item => item.id === beforeId) : -1
        cards.splice(index < 0 ? cards.length : index, 0, { ...card, parentId })
      }
      return { ...column, cards }
    }),
  }
}

export function useBoardArrange(
  root: Readonly<Ref<HTMLElement | null>>,
  board: Readonly<Ref<Board>>,
  visible: Readonly<Ref<boolean>>,
  pending: Readonly<Ref<boolean>>,
  save: (command: EntryCommand) => Promise<boolean>,
) {
  const snapshot = shallowRef<Board>()
  const shown = computed(() => snapshot.value ?? board.value)
  const { active, cancel } = useArrangeGesture(root, prepare)

  function prepare(target: EventTarget | null, input: 'pointer' | 'touch'): ArrangeGestureAction | undefined {
    const node = root.value
    if (!visible.value || pending.value || !node || !(target instanceof Element)) return
    const source = target.closest<HTMLElement>(cardSelector)
    const list = source?.parentElement
    const columnId = list?.closest<HTMLElement>(columnSelector)?.dataset.boardColumn
    const original = board.value
    const column = original.columns.find(item => item.id === columnId)
    const index = column?.cards.findIndex(card => card.id === source?.dataset.boardCard) ?? -1
    const card = column?.cards[index]
    if (!source || !list || !card) return

    // Обновления из SSE применятся после жеста. Порядок и версия берутся из этого снимка.
    snapshot.value = original
    let placeholder: HTMLElement | undefined
    let columns: ColumnNodes[] = []
    let hadFocus = false
    const originalBefore = column?.cards[index + 1]?.id ?? null
    return {
      source,
      activation: input === 'touch' ? 'hold' : 'move',
      floating: {
        className: 'board-drag-preview', attributes: ['data-board-card', 'data-chat-highlight', 'aria-describedby'],
        rotate: '2deg',
      },
      lift() {
        columns = columnsIn(node, source)
        const height = source.getBoundingClientRect().height
        hadFocus = document.activeElement === source
        placeholder = document.createElement('div')
        placeholder.className = 'board-card-placeholder'
        placeholder.style.height = `${height}px`
        placeholder.setAttribute('aria-hidden', 'true')
        source.after(placeholder)
        source.classList.add('is-drag-source')
        node.classList.add('is-arranging')
      },
      move(point) {
        if (!placeholder) return
        const destination = columnAt(node, columns, point)
        if (!destination) return
        const bounds = placeholder.getBoundingClientRect()
        if (placeholder.parentElement === destination.list && point.y >= bounds.top && point.y <= bounds.bottom) return
        const next = cardAfter(destination.list, destination.cards, point.y)
        if (placeholder.parentElement !== destination.list || placeholder.nextElementSibling !== next) {
          destination.list.insertBefore(placeholder, next)
        }
      },
      scroll(point: ArrangePoint) {
        const destinations: ArrangeScroll[] = [{ element: node, axis: 'x', edge: 40, speed: 12 }]
        const destination = columnAt(node, columns, point)
        if (destination) destinations.push({ element: destination.list, axis: 'y', edge: 40, speed: 12 })
        return destinations
      },
      finish(commit, point) {
        const destination = commit && placeholder ? columnAt(node, columns, point) : undefined
        const beforeId = placeholder?.nextElementSibling?.getAttribute('data-board-card') ?? null
        const moved = destination && placeholder?.parentElement === destination.list
          && (destination.id !== card.parentId || beforeId !== originalBefore)
        placeholder?.remove()
        source.classList.remove('is-drag-source')
        node.classList.remove('is-arranging')
        if (moved) {
          snapshot.value = movedBoard(original, card, destination.id, beforeId)
          void saveMove(card, destination.id, beforeId)
        }
        else snapshot.value = undefined
        if (hadFocus) {
          void nextTick(() => {
            if (document.activeElement !== document.body || !visible.value) return
            node.querySelector<HTMLElement>(`[data-board-card="${CSS.escape(card.id)}"]`)?.focus({ preventScroll: true })
          })
        }
      },
    }
  }

  async function saveMove(card: BoardCard, parentId: string, beforeId: string | null) {
    try {
      await save({ op: 'move', area: 'boards', id: card.id, expectedVersion: card.version, parentId, beforeId })
    }
    finally { snapshot.value = undefined }
  }

  function onCardKeydown(event: KeyboardEvent, card: BoardCard) {
    if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
      || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return
    event.preventDefault()
    if (active() || pending.value) return
    const original = board.value
    const column = original.columns.find(item => item.id === card.parentId)
    if (!column) return
    const index = column.cards.findIndex(item => item.id === card.id)
    const previous = event.key === 'ArrowUp'
    if (index < 0 || !column.cards[index + (previous ? -1 : 1)]) return
    const beforeId = column.cards[index + (previous ? -1 : 2)]?.id ?? null
    snapshot.value = movedBoard(original, card, column.id, beforeId)
    void saveMove(card, column.id, beforeId)
  }

  watch(visible, (enabled) => { if (!enabled) cancel() })
  watch(pending, (busy) => { if (busy) cancel() })

  return { shown, onCardKeydown }
}
