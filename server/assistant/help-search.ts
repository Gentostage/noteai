import type { HelpArticle, RoadmapFeature } from '../../shared/help'
import { readHelpContent } from '../help/content'
import { helpWords } from './help-words'

const resultLimit = 2500
const topicLimit = 600
type Terms = Set<string>
type Section = HelpArticle['sections'][number]
type SectionMatch = Section & { title: string, target: { kind: 'help', id: string, open: false } }
type RoadmapMatch = Pick<RoadmapFeature, 'title' | 'description' | 'status' | 'month' | 'reserve'>
type Matches = {
  sections: SectionMatch[]
  roadmap?: { target: { kind: 'roadmap', id: 'roadmap', open: false }, features: RoadmapMatch[] }
}
type Content = ReturnType<typeof readHelpContent>

function termWeights(articles: HelpArticle[]) {
  const frequency = new Map<string, number>()
  for (const article of articles) {
    const terms = helpWords([article.title, article.description, ...article.aliases, ...article.examples,
      ...article.sections.flatMap(({ heading, text }) => [heading, text])].join(' '))
    for (const term of terms) frequency.set(term, (frequency.get(term) ?? 0) + 1)
  }
  return (term: string) => 1 + Math.log((articles.length + 1) / ((frequency.get(term) ?? 0) + 1))
}

const mapWords = helpWords('карта планы планируется запланировано намечено готово сейчас функции')
const readyWords = helpWords('готово новое')
const monthFormat = new Intl.DateTimeFormat('ru', { month: 'long', timeZone: 'UTC' })

// Индекс содержит только публичные тексты. Вопросы людей в нём не остаются.
function buildIndex({ articles, roadmap }: Content) {
  const sections = articles.flatMap(({ slug, title, description, aliases, examples, sections }) => {
    const titleWords = helpWords(title)
    const aliasesWords = helpWords(aliases.join(' '))
    const otherWords = helpWords([description, ...examples].join(' '))
    return sections.map(section => ({
      slug, title, section, titleWords, aliasesWords, otherWords,
      headings: helpWords(section.heading), body: helpWords(section.text.replace(/\]\([a-z0-9-]+\.md\)/g, ']')),
    }))
  })
  const months = roadmap.months.map(({ month }) => ({
    month, terms: helpWords(monthFormat.format(new Date(`${month}-01T00:00:00Z`))),
  }))
  const features = roadmap.features.map(feature => ({
    feature, title: helpWords(feature.title), description: helpWords(feature.description),
  }))
  return { sections, weight: termWeights(articles), features, months }
}

type Index = ReturnType<typeof buildIndex>
let publicIndex: Index | undefined

function matchingSections({ sections, weight }: Index, terms: Terms) {
  return sections.map(({ titleWords, headings, body, aliasesWords, otherWords, slug, title, section }) => {
    let score = 0
    let coverage = 0
    for (const word of terms) {
      const strength = (headings.has(word) ? 4 : 0) + (titleWords.has(word) ? 4 : 0) + (aliasesWords.has(word) ? 3 : 0)
        + (body.has(word) ? 5 : 0) + (otherWords.has(word) ? 1 : 0)
      if (strength) coverage++
      score += strength * weight(word)
    }
    return { slug, title, section, score: score * (1 + coverage / terms.size) }
  }).filter(({ score }) => score > 0).sort((a, b) => b.score - a.score).slice(0, 2)
}

function matchingFeatures(index: Index, query: Terms) {
  const monthTerms = new Set<string>()
  const months = new Set<string>()
  for (const { month, terms } of index.months) {
    for (const term of terms) if (query.has(term)) {
      monthTerms.add(term)
      months.add(month)
    }
  }
  const mapQuestion = [...query].some(term => mapWords.has(term)) || [...query].every(term => readyWords.has(term))
  const features = months.size ? index.features.filter(({ feature }) => months.has(feature.month)) : index.features
  const detail = [...query].filter(term => !mapWords.has(term) && !monthTerms.has(term) && !(mapQuestion && readyWords.has(term)))
  if (!detail.length) {
    const ready = [...query].some(term => readyWords.has(term))
    const statuses = ready ? ['done'] : ['now', 'next']
    return features.map(({ feature }) => feature).filter(feature => statuses.includes(feature.status))
      .sort((a, b) => statuses.indexOf(a.status) - statuses.indexOf(b.status)
        || Number(a.reserve) - Number(b.reserve)
        || (ready ? (b.date ?? b.month).localeCompare(a.date ?? a.month) : a.month.localeCompare(b.month))).slice(0, 3)
  }
  return features.flatMap(({ feature, title, description }) => {
    const nameMatches = detail.filter(term => title.has(term)).length
    const matches = detail.filter(term => title.has(term) || description.has(term)).length
    // Упоминание одного общего слова в описании ещё не означает, что функция намечена.
    // Уточнения и второй вопрос не должны скрывать полное название из двух и более слов.
    const entireTitle = nameMatches >= 2 && nameMatches === title.size
    const enoughMatches = entireTitle || matches >= Math.max(Math.min(detail.length, 2), Math.ceil(detail.length / 2))
    return enoughMatches && (nameMatches || matches >= 3) ? [{ feature, score: nameMatches * 2 + matches }] : []
  }).sort((a, b) => b.score - a.score).slice(0, 3).map(({ feature }) => feature)
}

function size(value: unknown) {
  return Buffer.byteLength(JSON.stringify(value))
}

function onlyTopics(articles: HelpArticle[]) {
  const result = { topics: [] as string[] }
  for (const { title } of articles) {
    result.topics.push(title)
    if (size(result) > topicLimit) result.topics.pop()
  }
  return result
}

function fitText(text: string, budget: number): string {
  if (size(text) - 2 <= budget) return text
  if (budget < Buffer.byteLength('…')) return ''
  const chars = [...text]
  let low = 0
  let high = chars.length
  // Учитываем экранирование кавычек, обратной косой черты и переносов в JSON.
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (size(chars.slice(0, middle).join('') + '…') - 2 <= budget) low = middle
    else high = middle - 1
  }
  return chars.slice(0, low).join('').trimEnd() + '…'
}

function excerpt(text: string, query: Terms, budget: number) {
  if (size(text) - 2 <= budget) return text
  const paragraphs = text.split(/\n\s*\n/)
  let best = 0
  let bestScore = 0
  for (const [index, paragraph] of paragraphs.entries()) {
    const words = helpWords(paragraph)
    const score = [...query].filter(term => words.has(term)).length
    if (score > bestScore) {
      best = index
      bestScore = score
    }
  }
  return fitText(paragraphs.slice(best).join('\n\n'), budget)
}

export function readHelp(query: string, source?: Content): Matches | { topics: string[] } {
  const content = source ?? readHelpContent()
  const { articles } = content
  const terms = helpWords(query)
  if (!terms.size) return onlyTopics(articles)
  const index = source ? buildIndex(source) : (publicIndex ??= buildIndex(content))
  const sections = matchingSections(index, terms)
  const features = matchingFeatures(index, terms)
  const result: Matches = { sections: [] }
  const sectionTexts: string[] = []
  const featureTexts: string[] = []
  for (const { slug, title, section: { heading, text } } of sections) {
    result.sections.push({ title, heading, text: '', target: { kind: 'help', id: slug, open: false } })
    if (size(result) <= resultLimit) sectionTexts.push(text)
    else result.sections.pop()
  }
  if (features.length) {
    result.roadmap = { target: { kind: 'roadmap', id: 'roadmap', open: false }, features: [] }
    for (const { title, description, month, status, reserve } of features) {
      result.roadmap.features.push({ title, month, status, reserve, description: '' })
      if (size(result) <= resultLimit) featureTexts.push(description)
      else result.roadmap.features.pop()
    }
    if (!result.roadmap.features.length) delete result.roadmap
  }
  if (!result.sections.length && !result.roadmap) return onlyTopics(articles)

  // Сначала оставляем место для самих ссылок, статусов и месяцев, затем для текста.
  for (const [index, feature] of (result.roadmap?.features ?? []).entries()) {
    const budget = Math.floor((resultLimit - size(result)) / (featureTexts.length - index + 3 * sectionTexts.length))
    feature.description = fitText(featureTexts[index]!, budget)
  }
  for (const [index, section] of result.sections.entries()) {
    const budget = Math.floor((resultLimit - size(result)) / (sectionTexts.length - index))
    section.text = excerpt(sectionTexts[index]!, terms, budget)
  }
  return result
}
