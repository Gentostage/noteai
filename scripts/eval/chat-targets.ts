import { changeEntries, describeCatalog, findEntries } from '../../server/engine'
import { ok, type DialogueScenario } from './dialogues'
import { changesForTurn } from './rules-new'

const foundTitle = 'Гостевая сеть'
const createdTitle = 'Кабели'

export const chatTargetScenario: DialogueScenario = {
  dialogue: 'chat-targets',
  name: 'Поиск, открытие и создание заметки из чата',
  phrases: [
    'Найди, где я писал про роутер',
    'Открой её',
    `Запиши заметку «${createdTitle}»: Кабель от монитора лежит в ящике.`,
  ],
  stepNames: ['Поиск со ссылкой', 'Явная просьба открыть', 'Запись со ссылкой'],
  readOnly: [0, 1],
  async setup(pool) {
    await changeEntries([{
      op: 'create', area: 'notes', title: foundTitle, body: 'Роутер стоит на верхней полке.',
    }], { pool, clientId: 'eval-target-setup', source: 'Заметка для проверки переходов' })
  },
  async chatTarget(pool) {
    const { notes } = await describeCatalog({ pool })
    ok(notes, 'В каталоге отсутствует раздел «Заметки»')
    return { sectionId: notes.id }
  },
  async verify(pool, index, turns, note) {
    const turn = turns[index]!
    const title = index === 2 ? createdTitle : foundTitle
    const { items } = await findEntries({ area: 'notes', query: title }, { pool })
    const entry = items.find(row => row.title === title)
    const [target] = turn.reply?.targets ?? []
    ok(entry && target?.kind === 'entry' && target.id === entry.id && target.label === title && turn.reply?.targets.length === 1,
      'Ответ должен содержать одну ссылку на нужную заметку')
    ok(Boolean(target.open) === (index === 1), 'Намерение открыть допустимо только в ответ на явную просьбу')
    if (index === 2) {
      const [change, ...others] = await changesForTurn(pool, turn.messageId)
      ok(turn.reply.resultKind === 'saved' && change?.kind === 'entry' && change.before === null && change.after.id === entry.id && !others.length,
        'Ссылка должна вести на новую заметку из журнала хода')
    }
    note(index === 1 ? 'Для найденной заметки сохранено намерение открыть.' : 'Ссылка сохранена с ответом.')
  },
}
