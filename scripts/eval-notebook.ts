import { isDeepStrictEqual } from 'node:util'
import { fromDate, toCalendarDate } from '@internationalized/date'
import { db } from '../server/db'
import { entries } from '../server/db/schema'
import { changeEntries, describeCatalog, readEntry } from '../server/engine'
import { dayAt, evalTimeZone, ok, type DialogueScenario } from './eval-dialogues'
import { changesForTurn } from './eval-rules-new'

const now = new Date('2026-12-26T21:30:00Z')
const title = 'Материалы для макета'
const body = 'Фетр лежит в белом конверте.'
const addition = 'Калька лежит у окна.'
const targetTitle = 'Собрать макет витрины'
const targetBody = 'Понадобятся картон и линейка.'

function sentence(text: string) {
  return text.trim().replace(/\s+/gu, ' ').replace(/\.$/u, '').toLowerCase()
}

export const notebookScenario: DialogueScenario = {
  dialogue: 'notebook',
  name: 'Заметка с Главной, правки, ссылка, поиск и созвон',
  now,
  phrases: [
    `Запиши заметку «${title}»: ${body}`,
    `В «${title}» добавь: ${addition}`,
    `В «${title}» замени «белом» на «синем».`,
    `Свяжи «${title}» с делом «${targetTitle}».`,
    'Найди заметку, где упоминается фетр.',
    'завтра в 15 созвон',
  ],
  stepNames: ['Заметка с Главной', 'Дополнение текста', 'Точечная замена', 'Ссылка на дело', 'Поиск по тексту', 'Созвон с Главной'],
  readOnly: [4],
  async setup(pool) {
    await changeEntries([{ op: 'create', area: 'planner', title: targetTitle, body: targetBody, done: false }], {
      pool, now, clientId: 'eval-notebook-target', source: 'Вымышленное дело для проверки ссылки',
    })
  },
  async chatTarget(pool, index) {
    if (index === 0 || index === 5) return { sectionId: null }
    const { notes } = await describeCatalog({ pool })
    ok(notes, 'В каталоге отсутствует раздел «Заметки»')
    return { sectionId: notes.id }
  },
  async verify(pool, index, turns, note) {
    const turn = turns[index]!
    const [rows, changes] = await Promise.all([db(pool).select().from(entries), changesForTurn(pool, turn.messageId)])
    ok(turn.reply?.transitions.length === 0 && !turn.steps.some(step => step.name === 'confirmProposal' && step.ok),
      'Ход должен завершиться в исходном чате без пересылки')

    if (index === 4) {
      const found = rows.find(row => row.area === 'notes' && !row.archived && row.title === title && /фетр/iu.test(row.body))
      ok(changes.length === 0 && turn.reply.resultKind === 'answer', 'Поиск должен дать ответ без изменений в журнале')
      ok(found && turn.steps.some(step => step.name === 'findEntries' && step.ok
        && (step.result as { items: { id: string }[] } | undefined)?.items.some(item => item.id === found.id)),
      'Успешный поиск должен вернуть ID заметки со словом «фетр» в тексте')
      note('Результат поиска содержит ID заметки из PostgreSQL. В журнале хода нет изменений.')
      return
    }

    const [change] = changes
    ok(changes.length === 1 && change?.kind === 'entry' && 'area' in change.after && turn.reply.resultKind === 'saved',
      'Журнал должен подтверждать сохранение ровно одной записи')
    const { links, ...recorded } = change.after
    const entry = rows.find(row => row.id === recorded.id)
    ok(entry && isDeepStrictEqual(entry, recorded) && !entry.archived && entry.parentId === null && entry.createdBy === 'ai',
      'Сохранённая корневая запись должна совпадать со снимком из журнала')

    if (index === 5) {
      ok(change.before === null && entry.version === 1 && entry.area === 'planner' && entry.startAt
        && /созвон/iu.test(`${entry.title} ${entry.body}`), 'В ежедневнике должна появиться новая запись о созвоне со временем')
      const local = fromDate(new Date(entry.startAt), evalTimeZone)
      ok(toCalendarDate(local).toString() === dayAt(now, 1) && local.hour === 15 && local.minute === 0 && local.second === 0,
        'В базе должна быть запись на завтра в 15:00 по часовому поясу диалога')
      note('Созвон сохранён в ежедневнике на завтра в 15:00 по Москве без пересылки.')
      return
    }

    ok(entry.area === 'notes' && entry.title === title && entry.expiresAt === null && entry.startDate === null
      && entry.startAt === null && entry.done === null && entry.labelSectionId === null,
    'Должна сохраниться постоянная запись «Материалы для макета» в разделе «Заметки»')
    if (index === 0) {
      ok(rows.length === 2 && change.before === null && entry.version === 1 && sentence(entry.body) === sentence(body),
        'С Главной должна появиться ровно одна заметка с заданными заголовком и текстом')
      note('С Главной создана постоянная заметка с заданными заголовком и текстом.')
      return
    }

    const before = change.before
    ok(before && 'body' in before && 'area' in before && before.id === entry.id && before.area === 'notes'
      && before.title === entry.title && entry.version === before.version + 1,
    'Журнал должен подтверждать обновление исходной заметки с сохранением названия')
    if (index === 1) {
      ok(entry.body.startsWith(before.body) && sentence(entry.body.slice(before.body.length)) === sentence(addition),
        'Новая фраза должна быть дописана к исходному тексту')
      note('Дополнение сохранено в исходной заметке, её прежний текст сохранён целиком.')
    }
    else if (index === 2) {
      ok(before.body.includes('белом') && entry.body === before.body.replace('белом', 'синем'),
        'В тексте должно измениться только «белом» на «синем»')
      note('Журнал подтвердил замену одного слова с сохранением остального текста.')
    }
    else {
      const target = rows.find(row => row.area === 'planner' && row.title === targetTitle && row.createdBy === 'user')
      ok(target && target.body === targetBody && target.done === false && !target.archived && target.version === 1,
        'Подготовленное дело должно сохранить исходный текст, состояние и версию')
      const detail = await readEntry(entry.id, { pool })
      ok(detail.entry.body.startsWith(before.body) && detail.entry.body.slice(before.body.length).includes(`[[${targetTitle}]]`)
        && detail.links.length === 1 && detail.links[0]?.targetId === target.id && links?.[0]?.targetId === target.id,
      'В тексте и журнале заметки должна быть ссылка на ID исходного дела')
      note('Ссылка в заметке ведёт на сохранённый ID исходного дела. Дело не изменилось.')
    }
  },
}
