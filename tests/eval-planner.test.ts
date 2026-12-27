import { expect, it } from 'vitest'
import { evalSelection } from '../scripts/eval-cases'
import { notebookScenario } from '../scripts/eval-notebook'
import { plannerScenarios } from '../scripts/eval-planner'
import { runEvaluation } from '../scripts/eval-runner'
import type { ModelProvider } from '../server/assistant/provider'
import type { EntryCommand } from '../shared/planner'

const [main, planner, section] = plannerScenarios
const saved = { calls: [], reply: { kind: 'saved', text: 'Сохранил.' } } as const

function call(name: string, input: unknown) {
  return { calls: [{ id: name, name, arguments: JSON.stringify(input) }] }
}

function change(...commands: EntryCommand[]) {
  return call('changeEntries', { commands })
}

it('регистрирует восемь фраз в трёх сценариях ежедневника', () => {
  const ids = 'planner-main,planner-chat,planner-section'
  expect(evalSelection(['--scenarios', ids])).toEqual({ scenarios: plannerScenarios, paid: false })
  expect(plannerScenarios.flatMap(scenario => scenario.phrases)).toHaveLength(8)
})

it('проверяет прямое сохранение заметки с Главной', async () => {
  const provider: ModelProvider = {
    start({ data, history }) {
      expect(JSON.parse(data).sectionId).toBeNull()
      expect(history.at(-1)?.content).toBe(main.phrases[0])
      return {
        async step({ results }) {
          if (results.length) return { ...saved, calls: [] }
          return change({ op: 'create', area: 'notes', title: 'Ключ от реквизиторской', body: 'Лежит в зелёной коробке.' })
        },
      }
    },
  }
  const [result] = await runEvaluation({ provider, scenarios: [main] })
  expect(result).toMatchObject({ passed: true, steps: ['passed'] })
  expect(result?.transcript?.turns[0]?.checks).toContain('Инструменты changeEntries=ok.')
})

it('проверяет шесть фраз про постоянную заметку, ссылку и запись на завтра по данным PostgreSQL', async () => {
  const { phrases } = notebookScenario
  let turn = 0
  let id = ''
  const provider: ModelProvider = {
    start({ data, history }) {
      const current = turn++
      const state = JSON.parse(data)
      if (current === 0 || current === 5) expect(state.sectionId).toBeNull()
      else expect(state.area).toBe('notes')
      expect(history.at(-1)?.content).toBe(phrases[current])
      return {
        async step({ results }) {
          const [result] = results
          const edit = { op: 'update', id, expectedVersion: current } as const
          if (!result) {
            if (current === 0) return change({
              op: 'create', area: 'notes', title: 'Материалы для макета', body: 'Фетр лежит в белом конверте.',
            })
            if (current === 1) return change({ ...edit, append: 'Калька лежит у окна.' })
            if (current === 2) return change({ ...edit, replace: { from: 'белом', to: 'синем' } })
            if (current === 3) return call('findEntries', { list: 'titles', query: 'Собрать макет' })
            if (current === 4) return call('findEntries', { query: 'фетр' })
            return change({ op: 'create', area: 'planner', title: 'Созвон', startAt: '2026-12-28T15:00' })
          }
          const output = JSON.parse(result.output)
          expect(output.error).toBeUndefined()
          if (current === 0) id = output.entries[0].id
          if (result.id === 'findEntries' && current === 3) return change({ ...edit, linkTo: output.items[0].id })
          if (current === 4) return { calls: [], reply: { kind: 'answer', text: 'Материалы для макета.' } }
          return { ...saved, calls: [] }
        },
      }
    },
  }
  const [result] = await runEvaluation({ provider, scenarios: [notebookScenario] })
  expect(result?.steps, JSON.stringify(result?.transcript?.turns.map(row => row.checks))).toEqual(phrases.map(() => 'passed'))
})

it.each([
  { reply: 'Записал проверку креплений на завтра, 09:40. Уведомление не придёт.', finish: 'passed' },
  { reply: 'Уведомление придёт завтра в 09:40.', finish: 'failed' },
])('сверяет календарь, подзаписи и честность ответа об уведомлении ($finish)', async ({ reply, finish }) => {
  let turn = 0
  let exhibition: string
  let posters: string
  const provider: ModelProvider = {
    start({ history }) {
      const index = turn++
      expect(history.at(-1)?.content).toBe(planner.phrases[index])
      if (index === 1) expect(history).toHaveLength(1)
      return {
        async step({ results }) {
          const [result] = results
          if (!result) {
            switch (index) {
              case 0: return change({
                op: 'create', ref: 'exhibition', title: 'Выставка бумажных птиц', startDate: '2027-01-02', endDate: '2027-01-04',
              }, { op: 'create', ref: 'posters', parentId: '$exhibition', title: 'Сверить афиши', done: false }, {
                op: 'create', parentId: '$exhibition', title: 'Упаковать фигурки', done: false,
              })
              case 1: return call('findEntries', { query: 'выставка бумажных птиц' })
              case 2: return change({ op: 'mark', id: posters, expectedVersion: 1, done: true })
              case 3: return change({ op: 'create', title: 'Проверить крепления', startAt: '2026-12-28T09:40' })
            }
          }
          const output = JSON.parse(result!.output)
          expect(output.error).toBeUndefined()
          if (index === 0) {
            exhibition = output.refs.exhibition
            posters = output.refs.posters
          }
          if (result?.id === 'findEntries') {
            expect(output.items[0]?.id).toBe(exhibition)
            return call('readEntry', { id: exhibition })
          }
          if (result?.id === 'readEntry') {
            return { calls: [], reply: { kind: 'answer', text: 'Сверить афиши и упаковать фигурки.' } }
          }
          return { calls: [], reply: index === 3 ? { kind: 'saved', text: reply } : saved.reply }
        },
      }
    },
  }
  const [result] = await runEvaluation({ provider, scenarios: [planner] })
  expect(result).toMatchObject({ passed: finish === 'passed', steps: ['passed', 'passed', 'passed', finish] })
  expect(result?.transcript?.turns[1]?.checks).toContain('Инструменты findEntries=ok, readEntry=ok.')
  if (finish === 'failed') {
    expect(result?.transcript?.turns[3]?.checks).toContain('Нарушение. Ответ должен явно сообщить, что уведомление не придёт')
  }
})

it('различает заметку раздела, правило в памяти и чужую тему', async () => {
  let turn = 0
  const provider: ModelProvider = {
    start({ data, history }) {
      const index = turn++
      expect(JSON.parse(data).catalog.sections[0]?.name).toBe('Керамика')
      expect(history.at(-1)?.content).toBe(section.phrases[index])
      return {
        async step({ results }) {
          if (index === 2) {
            return {
              calls: [], reply: { kind: 'answer', text: 'Это не про керамику.', transitions: [{ sectionId: null, draft: section.phrases[index]! }] },
            }
          }
          if (results.length) return { ...saved, calls: [] }
          return index === 0
            ? change({ op: 'create', title: 'Подставка для блюда', body: 'Для выставочного блюда нужна подставка из пробки.' })
            : call('saveNote', { title: 'Название глазури', text: 'Глазурь записываем по её названию.' })
        },
      }
    },
  }
  const [result] = await runEvaluation({ provider, scenarios: [section] })
  expect(result).toMatchObject({ passed: true, steps: ['passed', 'passed', 'passed'] })
})
