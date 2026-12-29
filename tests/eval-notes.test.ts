import { expect, it } from 'vitest'
import type { ModelProvider } from '../server/assistant/provider'
import { notesRefs, notesScenario } from '../scripts/eval/notes'
import { runEvaluation } from '../scripts/eval/runner'

const original = '## Кодировка образцов\n\n- Керамика — `КР-17`.\n- Стекло — `СТ-42`.'
const addition = '- Пробные образцы — суффикс `-П`.'

const cases = [
  { failure: null },
  { failure: 'replace', index: 1, check: 'Запись в памяти потеряла исходную кодировку' },
  { failure: 'browse', index: 2, check: 'Успешный полнотекстовый поиск' },
  { failure: 'archive', index: 4, check: 'Запись в памяти должна остаться в Мастерской с исходным ID' },
] as const

function call(name: string, args: unknown) {
  return { calls: [{ id: name, name, arguments: JSON.stringify(args) }] }
}

it.each(cases)('проверяет жизненный цикл записи в памяти через инструменты и БД ($failure)', async (testCase) => {
  let workshop: string
  let subjectId: string
  let turn = 0
  const provider: ModelProvider = {
    start({ data, history }) {
      const index = turn++
      expect(JSON.parse(data).sectionId).toBe(workshop)
      expect(history.at(-1)?.content).toBe(notesScenario.phrases[index])
      if (index === 2) expect(history).toHaveLength(1)
      if (index === 3) expect(history.filter(item => item.role === 'user').map(item => item.content)).toEqual(notesScenario.phrases.slice(2, 4))
      return {
        async step({ results }) {
          if (!results.length) {
            switch (index) {
              case 0:
                return call('saveNote', { title: 'Условные обозначения', text: original, enabled: false })
              case 1:
                return call('saveNote', {
                  id: subjectId, expectedVersion: 1, ...(testCase.failure === 'replace' ? { text: addition } : { append: addition }),
                })
              case 2:
                return call('searchNotes', testCase.failure === 'browse' ? { sectionId: workshop } : { query: 'кодировки образца' })
              case 3:
                return call('saveNote', { id: subjectId, expectedVersion: 2, enabled: true })
              case 4:
                return call('saveNote', {
                  id: subjectId, expectedVersion: 3, ...(testCase.failure === 'archive' ? { remove: true } : { enabled: false }),
                })
            }
          }
          const result = JSON.parse(results[0]!.output)
          expect(result.error).toBeUndefined()
          if (index === 2 && results[0]!.id === 'searchNotes') {
            expect(result.total).toBe(testCase.failure === 'browse' ? 2 : 1)
            const hit = result.items.find((item: { id: string }) => item.id === subjectId)
            expect(hit).toMatchObject({ title: 'Условные обозначения', sectionId: workshop, enabled: false, version: 2 })
            return call('readNote', { id: hit.id })
          }
          if (index === 2) {
            expect(result).toMatchObject({ id: subjectId, text: original + '\n' + addition })
            return { calls: [], reply: { kind: 'answer', text: result.text } }
          }
          if (index === 0) subjectId = result.id
          expect(subjectId).toBeTypeOf('string')
          return { calls: [], reply: { kind: 'saved', text: 'Сохранил.' } }
        },
      }
    },
  }
  const [result] = await runEvaluation({ provider, scenarios: [{
    ...notesScenario,
    async setup(pool) {
      await notesScenario.setup!(pool)
      workshop = (await notesRefs(pool)).workshop
    },
  }] })
  if (testCase.failure === null) {
    expect(result).toMatchObject({ passed: true, steps: ['passed', 'passed', 'passed', 'passed', 'passed'] })
    expect(result?.transcript?.turns[2]?.checks.join('\n')).toContain('Инструменты searchNotes=ok, readNote=ok.')
  }
  else {
    expect(result).toMatchObject({ passed: false, code: 'ASSERTION' })
    expect(result?.transcript?.turns[testCase.index]?.checks.join('\n')).toContain(testCase.check)
  }
})
