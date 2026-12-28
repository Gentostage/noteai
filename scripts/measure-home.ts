import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { strict as assert } from 'node:assert'
import { sql } from 'drizzle-orm'
import { createApp, toNodeListener } from 'h3'
import type { Pool } from 'pg'
import { withTemporaryDatabase } from '../tests/temp-db'
import { createChat } from '../server/assistant/chat'
import { setPassword } from '../server/auth'
import { db } from '../server/db'
import { applyPlan, changeWidgets, listWidgets } from '../server/engine'
import { column, currencyColumn, table } from '../server/engine/names'
import { createApi } from '../server/http/api'
import type { HomePage } from '../shared/home'
import type { Overview } from '../shared/widgets'

const context = (pool: Pool) => ({ pool, clientId: randomUUID(), source: 'Замер Главной' })

async function cardsFixture(pool: Pool) {
  const keys = Array.from({ length: 20 }, (_, i) => 'row' + i)
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Показатели', ref: 'section' },
    { op: 'createCollection', sectionId: '$section', name: 'Объекты', ref: 'owners' },
    { op: 'addField', collectionId: '$owners', name: 'Имя', type: 'text', ref: 'name' },
    ...keys.map(ref => ({ op: 'createRecord', collectionId: '$owners', ref, values: { $name: ref } })),
    { op: 'createCollection', sectionId: '$section', name: 'События', ref: 'events' },
    { op: 'addField', collectionId: '$events', name: 'Дата', type: 'date', ref: 'date' },
    { op: 'addField', collectionId: '$events', name: 'Величина', type: 'money', ref: 'amount' },
    { op: 'addField', collectionId: '$events', name: 'Объект', type: 'link', targetCollectionId: '$owners', ref: 'owner' },
    { op: 'addField', collectionId: '$events', name: 'Отметка', type: 'boolean', ref: 'mark' },
    { op: 'setEvent', collectionId: '$events', event: { dateFieldId: '$date', valueFieldId: '$amount' } },
    { op: 'addComputedField', collectionId: '$owners', name: 'Итог', ref: 'total', computed: {
      aggregate: 'sum', sourceCollectionId: '$events', fieldId: '$amount', linkFieldId: '$owner', timeline: 'current',
      sinceLast: { dateFieldId: '$date', partitionFieldId: '$owner', markerFieldId: '$mark', markerValue: true },
    } },
  ], context(pool))
  const sectionId = refs.section!
  const collectionId = refs.events!
  const fieldId = refs.amount!
  const owners = keys.map(key => refs[key]!)
  const seeded = await db(pool).execute<{ id: string }>(sql`
    INSERT INTO ${table(collectionId)}
      (${column(refs.owner!)}, ${column(refs.date!)}, ${column(fieldId)}, ${currencyColumn(fieldId)}, ${column(refs.mark!)})
    SELECT owner, (now() AT TIME ZONE 'Europe/Moscow')::date - n / 4, (n + 10) / 100.0, 'RUB', n = 249
    FROM unnest(${sql.param(owners)}::uuid[]) owner CROSS JOIN generate_series(0,249) n RETURNING id`)
  assert.equal(seeded.rows.length, 5000)
  await db(pool).execute(sql`ANALYZE ${table(collectionId)}`)
  for (let i = 0; i < owners.length; i += 10) {
    await changeWidgets(owners.slice(i, i + 10).map((recordId, j) => ({
      op: 'create', template: 'card', title: 'Итог ' + (i + j), sectionId,
      bindings: { value: { kind: 'record', collectionId: refs.owners, recordId, fieldId: refs.total } },
    })), context(pool))
  }
  return { sectionId, collectionId, fieldId, recordId: seeded.rows[0]!.id }
}

async function fixture(pool: Pool, number: number) {
  const { refs } = await applyPlan([
    { op: 'createSection', name: 'Мастерская ' + number, ref: 's' },
    { op: 'createCollection', sectionId: '$s', name: 'Занятия', ref: 'c' },
    { op: 'addField', collectionId: '$c', name: 'Упражнение', type: 'text', ref: 'what' },
    { op: 'addField', collectionId: '$c', name: 'День', type: 'date', ref: 'when' },
    { op: 'addField', collectionId: '$c', name: 'Время', type: 'integer', unit: 'мин', ref: 'how' },
    { op: 'setEvent', collectionId: '$c', event: { dateFieldId: '$when', valueFieldId: '$how' } },
    ...Array.from({ length: 28 }, (_, i) => ({
      op: 'createRecord', collectionId: '$c', ...(i === 0 && { ref: 'sample' }), values: {
        $what: 'Занятие ' + i, $when: `2020-03-${String(i + 1).padStart(2, '0')}`, $how: i + number,
      },
    })),
    { op: 'createRecord', collectionId: '$c', values: { $what: 'Следующее занятие', $when: '2099-12-01', $how: 30 } },
  ], context(pool))
  const collectionId = refs.c!
  const sectionId = refs.s!
  const field = { fieldId: refs.how }
  const commands = ['sum', 'avg', 'min', 'max'].map(op => ({
    op: 'create', template: 'number', sectionId, title: 'Показатель ' + op,
    bindings: { value: { kind: 'query', key: 'total', query: { collectionId, aggregates: [{ op, key: 'total', field }] } } },
  }))
  await changeWidgets([...commands, {
    op: 'create', template: 'list', sectionId, title: 'Последние занятия',
    bindings: { data: { kind: 'query', query: { collectionId, timeline: 'current', limit: 5,
      select: [{ key: 'title', field: { fieldId: refs.what } }, { key: 'value', field }] } } },
  }], context(pool))
  return { sectionId, recordId: refs.sample!, collectionId, fieldId: refs.how! }
}

function stats(label: string, values: number[]) {
  values.sort((a, b) => a - b)
  const percentile = (q: number) => values[Math.ceil(values.length * q) - 1]!.toFixed(1)
  console.info(`${label}, ${values.length} открытий. Медиана ${percentile(0.5)} мс, p95 ${percentile(0.95)} мс.`)
}

// Измеряем ответ HTTP целиком с авторизацией и разбором JSON на loopback.
// Условный порог по миллисекундам в CI зависел бы от соседних тестов и нагрузки машины.
await withTemporaryDatabase(async (pool) => {
  const cards = process.argv.includes('--cards')
  const sources = cards ? [await cardsFixture(pool)] : []
  if (!cards) for (let i = 1; i <= 10; i++) sources.push(await fixture(pool, i))
  const ids = sources.map(item => item.sectionId)
  const password = randomUUID()
  await setPassword(pool, password)
  const timeZone = 'Europe/Moscow'
  const chat = createChat({ pool, timeZone, provider: { start() { throw new Error('Вызов модели при чтении') } } })
  const api = createApi(pool, chat, timeZone)
  const app = createApp()
  app.use(api.guard)
  app.use(api.handler)
  const server = createServer(toNodeListener(app))
  server.listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const address = server.address()
    assert(address && typeof address === 'object')
    const url = `http://127.0.0.1:${address.port}/api/`
    const login = await fetch(url + 'auth/login', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-noteai': '1' },
      body: JSON.stringify({ password, mode: 'bearer' }),
    })
    assert.equal(login.status, 200)
    const headers = { authorization: 'Bearer ' + (await login.json()).token }
    async function get<T>(path: string) {
      const start = performance.now()
      const answer = await fetch(url + path, { headers })
      assert.equal(answer.status, 200)
      const body = await answer.json() as T
      return { body, ms: performance.now() - start }
    }
    for (const pinned of cards ? [true] : [false, true]) {
      if (pinned) {
        for (const sectionId of ids) {
          const widgets = await listWidgets({ pool, sectionId })
          for (let i = 0; i < widgets.length; i += 10) {
            await changeWidgets(widgets.slice(i, i + 10).map(card => ({
              op: 'pin', sectionId, widgetId: card.id, expectedVersion: card.version, pinned: true,
            })), context(pool))
          }
        }
      }
      const fresh: number[] = []
      const main: number[] = []
      const section: number[] = []
      const count = cards ? 20 : pinned ? 50 : 20
      for (let i = 0; i < 35; i++) {
        const { collectionId, recordId, fieldId } = sources[i % sources.length]!
        await applyPlan([{
          op: 'updateRecord', collectionId, recordId, values: {
            [fieldId]: cards ? { amount: String(200 + i), currency: 'RUB' } : (pinned ? 200 : 100) + i,
          },
        }], context(pool))
        const sample = await get<HomePage>('home')
        const reopened = await get<HomePage>('home')
        const control = await get<Overview>('overview?sectionId=' + ids[i % ids.length])
        assert.equal(control.body.items.length, cards ? 20 : 5)
        assert.equal(sample.body.sections.length, sources.length)
        assert.equal(sample.body.upcoming.length, cards ? 0 : 10)
        const views = sample.body.sections.flatMap(s => s.items)
        assert.equal(views.length, count)
        if (cards) {
          assert(views.every(v => v.sparkline?.length === 8))
          assert.deepEqual(views.map(v => v.sparkline), control.body.items.map(v => v.sparkline))
        }
        assert(views.every(v => !Object.keys(v.errors).length))
        assert.deepEqual(reopened.body.sections, sample.body.sections)
        if (i >= 5) {
          fresh.push(sample.ms)
          main.push(reopened.ms)
          section.push(control.ms)
        }
      }
      stats(`Главная, ${count} виджетов, после правки`, fresh)
      stats('Главная, повторное открытие', main)
      stats('Обзор одного раздела', section)
    }
  }
  finally {
    api.close()
    server.closeAllConnections()
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()))
    await chat.close()
  }
})
