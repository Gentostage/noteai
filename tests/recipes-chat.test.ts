import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { expect, it } from 'vitest'
import { createChat } from '../server/assistant/chat'
import { db } from '../server/db'
import { messages } from '../server/db/schema'
import { applyPlan, runQuery } from '../server/engine'
import { useTestDatabase } from './database'

const pool = useTestDatabase()

it('показывает сохранённое событие и уточнение о второй части сообщения', async () => {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Учёба', ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Занятия', ref: 'lessons' },
    { op: 'addField', collectionId: '$lessons', name: 'Тема', type: 'text', ref: 'title' },
  ], { pool, clientId: randomUUID(), source: 'Тестовый каталог' })
  const question = 'К какому занятию добавить разбор?'
  const chat = createChat({
    pool, timeZone: 'Europe/Moscow',
    provider: {
      start: () => ({
        async step({ results }) {
          if (results.length) return { calls: [], reply: { kind: 'clarification', text: question } }
          return {
            calls: [{ id: 'save', name: 'applyPlan', arguments: JSON.stringify({
              commands: [{ op: 'createRecord', collectionId: refs.lessons, values: { [refs.title!]: 'Практика' } }],
            }) }],
          }
        },
      }),
    },
  })
  try {
    const { id } = await chat.send({ clientId: randomUUID(), sectionId: refs.section, text: 'Добавь практику и разбор' })
    await chat.idle()
    const [reply] = await db(pool).select().from(messages).where(eq(messages.replyTo, id))
    expect(reply).toMatchObject({ status: 'done', resultKind: 'saved' })
    expect(reply?.text).toContain('Добавил запись «Практика»')
    expect(reply?.text).toContain(question)
    const { rows } = await runQuery({ collectionId: refs.lessons }, { pool })
    expect(rows).toHaveLength(1)
  }
  finally {
    await chat.close()
  }
})
