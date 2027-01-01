export const helpTargetSlug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
export const maxHelpTargetSlug = 80

function validSlug(slug: string) {
  return slug.length <= maxHelpTargetSlug && helpTargetSlug.test(slug)
}

export type HelpPageAddress = { kind: 'help', slug?: string } | { kind: 'roadmap', month?: string }
export type HelpArticle = {
  slug: string
  title: string
  group: string
  order: number
  description: string
  aliases: string[]
  sections: { heading: string, text: string }[]
  examples: string[]
}
export type RoadmapFeature = {
  id: string
  title: string
  description: string
  month: string
  status: 'next' | 'now' | 'done'
  reserve: boolean
  topics: string[]
  date?: string
  confirm?: boolean
}
export type Roadmap = {
  months: { month: string, title: string }[]
  features: RoadmapFeature[]
}

export function helpPath(page: HelpPageAddress) {
  if (page.kind === 'roadmap') return page.month ? '/roadmap?month=' + encodeURIComponent(page.month) : '/roadmap'
  return page.slug ? '/help/' + encodeURIComponent(page.slug) : '/help'
}

export function helpAddress({ pathname, searchParams }: URL): HelpPageAddress | undefined {
  const path = pathname.replace(/\/$/, '')
  if (path === '/help') return { kind: 'help' }
  if (path.startsWith('/help/')) {
    const slug = path.slice('/help/'.length)
    return { kind: 'help', slug: validSlug(slug) ? slug : 'unknown' }
  }
  if (path === '/roadmap') {
    const month = searchParams.get('month')
    return month && /^\d{4}-(0[1-9]|1[0-2])$/.test(month) ? { kind: 'roadmap', month } : { kind: 'roadmap' }
  }
}

function fold(text: string) {
  return text.toLowerCase().replaceAll('ё', 'е')
}

export function matchHelpTopics(articles: HelpArticle[], query: string) {
  const term = fold(query.trim())
  const words = term.split(/\s+/)
  const hits = articles.filter(article => {
    const labels = fold([article.title, ...article.aliases, article.description].join(' '))
    return words.every(word => labels.includes(word))
  })
  const rank = ({ title }: HelpArticle) => fold(title) === term ? 2 : Number(fold(title).includes(term))
  return hits.sort((a, b) => rank(b) - rank(a))
}

// Один и тот же разбор нужен при сборке страницы и при чтении справки из чата.
// В шапке только однострочные поля. В тексте граница результата поиска — заголовок второго уровня.
export function parseHelpArticle(slug: string, markdown: string): HelpArticle {
  const source = markdown.replace(/\r\n?/g, '\n')
  const header = /^---\n([\s\S]+?)\n---\n/.exec(source)
  const invalid = () => new Error(`Проверьте статью docs/help/${slug}.md`)
  if (!header || !validSlug(slug)) throw invalid()
  const fields = new Map(header[1]!.split('\n').map((line) => {
    const colon = line.indexOf(':')
    if (colon < 1) throw invalid()
    return [line.slice(0, colon), line.slice(colon + 1).trim()]
  }))
  const title = fields.get('title')
  const group = fields.get('group')
  const description = fields.get('description')
  const order = Number(fields.get('order'))
  if (!title || !group || !description || !Number.isInteger(order)) throw invalid()
  const aliases = (fields.get('aliases') ?? '').split(',').map(s => s.trim()).filter(Boolean)
  const [intro, ...parts] = source.slice(header[0].length).split(/^## /m)
  if (intro?.trim() || !parts.length) throw invalid()
  const sections: HelpArticle['sections'] = []
  const examples: string[] = []
  for (const part of parts) {
    const [heading, ...lines] = part.trim().split('\n')
    const text = lines.join('\n').trim()
    if (!heading || !text) throw invalid()
    if (heading === 'Попробуйте написать') {
      for (const line of lines.filter(l => l.trim())) {
        if (!line.startsWith('- ')) throw invalid()
        examples.push(line.slice(2).trim())
      }
    }
    else sections.push({ heading, text })
  }
  if (!sections.length) throw invalid()
  return { slug, title, group, order, description, aliases, sections, examples }
}
