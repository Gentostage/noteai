import { parseArgs } from 'node:util'
import { cashScenario } from './eval-cash'
import { catScenario } from './eval-cat'
import { chatScenarios } from './eval-chats'
import { computedScenarios } from './eval-computed'
import { deadlineTransferScenario } from './eval-deadline-transfers'
import { dialogueScenarios } from './eval-dialogues'
import { deadlineScenarios } from './eval-deadlines'
import { eventScenarios } from './eval-events'
import { eventDialogue } from './eval-event-dialogue'
import { followupScenario } from './eval-event-followups'
import { existingEventScenario } from './eval-event-existing'
import { formulaScenarios } from './eval-formulas'
import { goalScenario } from './eval-goals'
import { homeScenarios } from './eval-home'
import { loanScenario } from './eval-loans'
import { missingDateScenario } from './eval-missing-date'
import { notebookScenario } from './eval-notebook'
import { notesScenario } from './eval-notes'
import { plannerScenarios } from './eval-planner'
import { rulesScenarios } from './eval-rules'
import { evaluationScenarios } from './eval-scenarios'
import { scopeRetryScenario } from './eval-scope-retry'
import { upcomingScenario } from './eval-upcoming'
import { chatExpenseScenario, widgetExpenseScenario } from './eval-widget-expense'
import { widgetScenarios } from './eval-widgets'

const cases = [
  ...eventScenarios, existingEventScenario, eventDialogue, followupScenario, missingDateScenario, ...homeScenarios, ...rulesScenarios, upcomingScenario, notesScenario,
  ...plannerScenarios, notebookScenario, ...formulaScenarios, ...deadlineScenarios, deadlineTransferScenario, goalScenario,
  ...evaluationScenarios, ...dialogueScenarios, catScenario, cashScenario,
  ...computedScenarios, ...chatScenarios, chatExpenseScenario, ...widgetScenarios, widgetExpenseScenario, loanScenario, scopeRetryScenario,
]
export const availableScenarios = new Map<string, typeof cases[number]>(
  cases.map(item => ['dialogue' in item ? item.dialogue : item.id, item]),
)

function selectScenarios(list: string) {
  const ids = list.split(',').map(id => id.trim())
  if (new Set(ids).size !== ids.length || ids.some(id => !availableScenarios.has(id))) return
  return ids.map(id => availableScenarios.get(id)!)
}

export function evalSelection(args: string[]) {
  try {
    const { values } = parseArgs({
      args,
      options: {
        'confirm-paid': { type: 'boolean', multiple: true },
        'scenarios': { type: 'string', multiple: true },
      },
    })
    if (values.scenarios?.length !== 1 || (values['confirm-paid']?.length ?? 0) > 1) return
    const scenarios = selectScenarios(values.scenarios[0]!)
    if (scenarios) return { scenarios, paid: values['confirm-paid']?.[0] === true }
  } catch {
    // Не печатаем аргументы: при ошибке в них может попасть значение из окружения.
  }
}
