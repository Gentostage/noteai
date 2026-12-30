import { Language, defineLanguageFacet } from '@codemirror/language'
import { EditorState } from '@codemirror/state'
import { expect, test } from 'vitest'
import { entryMarkdown } from '../shared/entry-links'
import { noteHeadings } from '../app/utils/editor-headings'
import { searchFor, searchOverlaps, searchState, stepSearch } from '../app/utils/editor-find'

const language = new Language(defineLanguageFacet(), entryMarkdown)
const documentState = (doc: string) => EditorState.create({ doc, extensions: [language, searchState] })

test('оглавление следует дереву Markdown и подписям ссылок, пропускает код', () => {
  const doc = [
    '# **Альбом** и *рисунки* ###', '~~~sh\n# скрыто\n~~~', '    # тоже код',
    'Эскиз [города](https://example.invalid "адрес")\n===', '## [[До]] и [[До|подпись]]',
    '### `# пример` и ~~старый~~ план', '#### ![[подпись.png]]',
  ].join('\n\n')
  const at = doc.indexOf('[[До]]')
  const headings = noteHeadings(documentState(doc), new Map([[at, {
    at, area: 'notes', targetId: 'target', title: 'После',
  }]]))
  expect(headings).toEqual([
    { level: 1, label: 'Альбом и рисунки', from: 0 },
    { level: 1, label: 'Эскиз города', from: doc.indexOf('Эскиз') },
    { level: 2, label: 'После и подпись', from: doc.indexOf('## [[') },
    { level: 3, label: '# пример и старый план', from: doc.indexOf('### `') },
    { level: 4, label: 'подпись.png', from: doc.indexOf('#### !') },
  ])
})

test('поиск хранит позиции исходного текста, переходит по кругу и следует за внешней правкой', () => {
  const doc = '🔸İ\n[[ЛЁД|схема]]\nЛед'
  const first = doc.indexOf('ЛЁД')
  const last = doc.indexOf('Лед')
  let state = documentState(doc)
  state = state.update({ effects: searchFor.of({ query: 'лёд', title: 'Ледник', start: last }) }).state
  expect(state.field(searchState)).toMatchObject({ titleHits: [0], hits: [first, last], current: 2 })
  expect(searchOverlaps(state, first - 2, first)).toBe(false)
  expect(searchOverlaps(state, first + 2, first + 4)).toBe(true)
  expect(searchOverlaps(state, first + 3, last)).toBe(false)
  state = state.update({ effects: stepSearch.of(1) }).state
  expect(state.field(searchState).current).toBe(0)
  state = state.update({ effects: stepSearch.of(-1) }).state
  state = state.update({ changes: { from: 0, insert: 'Лёд\n' } }).state
  expect(state.field(searchState)).toMatchObject({ hits: [0, first + 4, last + 4], current: 3 })
  state = state.update({ effects: searchFor.of({ query: '[[', title: '' }) }).state
  expect(state.field(searchState).hits).toEqual([first + 2])
  state = state.update({ effects: searchFor.of({ query: '', title: '' }) }).state
  expect(searchOverlaps(state, 0, state.doc.length)).toBe(false)
  expect(state.doc.toString()).toBe('Лёд\n' + doc)
})
