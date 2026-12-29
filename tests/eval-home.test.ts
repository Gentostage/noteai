import { expect, it } from 'vitest'
import { evalSelection } from '../scripts/eval/cases'
import { homeScenarios } from '../scripts/eval/home'
import { runEvaluation } from '../scripts/eval/runner'
import type { ModelProvider } from '../server/assistant/provider'
import type { WidgetMeta } from '../shared/widgets'

const call = (name: string, args: unknown) => ({ calls: [{ id: name, name, arguments: JSON.stringify(args) }] })
type ListedWidget = Pick<WidgetMeta, 'id' | 'sectionId' | 'title' | 'version'>

it.each(homeScenarios)('проверяет сценарий $dialogue на Главной по базе и странице', async (scenario) => {
  expect(evalSelection(['--scenarios', scenario.dialogue])).toEqual({ scenarios: [scenario], paid: false })
  expect(scenario.phrases).toHaveLength(1)
  const provider: ModelProvider = {
    start({ data, history }) {
      const { sectionId, catalog } = JSON.parse(data) as {
        sectionId: string | null
        catalog: { sections: { id: string, name: string, hiddenOnHome: boolean }[], schemaVersion: number }
      }
      expect(sectionId).toBeNull()
      expect(history.at(-1)?.content).toBe(scenario.phrases[0])
      const gym = catalog.sections.find(({ name }) => name === 'Зал')!
      const finance = catalog.sections.find(({ name }) => name === 'Финансы')!
      const hidden = scenario.dialogue === 'home-hide'
      const visibility = hidden || scenario.dialogue === 'home-restore'
      if (visibility) expect(gym.hiddenOnHome).toBe(!hidden)
      if (scenario.dialogue === 'home-restore') expect(history[0]?.content).toBe('Убери зал с Главной')
      let step = 0
      return {
        async step({ results }) {
          if (step++ === 0) {
            if (visibility) return call('applyPlan', {
              commands: [{ op: 'setSectionHome', sectionId: gym.id, hidden }], expectedSchemaVersion: catalog.schemaVersion,
            })
            return call('describeWidgets', scenario.dialogue === 'home-first' ? {} : { sectionId: finance.id })
          }
          if (!visibility && step === 2) {
            const output = JSON.parse(results[0]!.output) as { widgets: ListedWidget[] }
            const balance = output.widgets.find(item => item.title === 'Остаток' && item.sectionId === finance.id)!
            const target = { sectionId: finance.id, widgetId: balance.id, expectedVersion: balance.version }
            if (scenario.dialogue === 'home-first') {
              expect(balance).not.toHaveProperty('data')
              const spending = output.widgets.find(item => item.title === 'Траты' && item.sectionId === finance.id)!
              return call('changeWidgets', { commands: [{ op: 'moveHome', ...target,
                widgetId: spending.id, expectedVersion: spending.version, beforeId: balance.id }] })
            }
            return call('changeWidgets', { commands: [{ op: 'pin', ...target, pinned: scenario.dialogue === 'home-pin' }] })
          }
          return { calls: [], reply: { kind: 'saved', text: 'Готово.' } }
        },
      }
    },
  }
  const results = await runEvaluation({ provider, scenarios: [scenario] })
  expect(results[0]).toMatchObject({ passed: true, steps: ['passed'] })
})
