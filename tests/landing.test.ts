import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { nextStages } from '../docs/site/landing.js'
import { afterLogin } from '../app/utils/siteAddress'
import { readHelpContent } from '../server/help/content'

it('лендинг показывает три ближайших этапа карты и ведёт на те же статьи на сайте и в репозитории', () => {
  const { articles, roadmap } = readHelpContent()
  const plan = roadmap.months.filter(({ month }) => roadmap.features.some(item => item.month === month && item.status !== 'done'))
  expect(nextStages(roadmap)).toEqual(plan.slice(0, 3))
  const html = readFileSync('docs/index.html', 'utf8')
  const links = [...html.matchAll(/href="([^"]+)" data-site="\/help\/([^"]+)"/g)]
  expect(links).toHaveLength(6)
  for (const [, href, topic] of links) {
    expect(articles.some(article => article.slug === topic), topic).toBe(true)
    expect(href).toBe('https://github.com/Gentostage/noteai/blob/main/docs/help/' + topic + '.md')
  }
})

it('после входа можно вернуться только по внутренней ссылке на справку или карту', () => {
  const next = (address: string) => afterLogin(new URL('https://example.test/login?next=' + encodeURIComponent(address)))
  expect(next('/help/notes')).toBe('/help/notes')
  expect(next('/roadmap?month=2027-06')).toBe('/roadmap?month=2027-06')
  expect(next('/help/notes#invite=ignore')).toBe('/help/notes')
  for (const url of ['//example.org', 'https://example.org', '/api/entries', '/login', '/help/../login', 'javascript:void(0)']) {
    expect(next(url)).toBe('/')
  }
})
