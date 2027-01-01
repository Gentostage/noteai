import type { HelpArticle, RoadmapFeature } from '../../shared/help'
import { readHelpContent } from '../help/content'
import { helpWords } from './help-words'

const resultLimit = 2500
const topicLimit = 600
type Terms = Set<string>
type Section = HelpArticle['sections'][number]
type SectionMatch = Section & { title: string, target: { kind: 'help', id: string, open: false } }
type RoadmapMatch = Pick<RoadmapFeature, 'title' | 'description' | 'status'>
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

const planWords = helpWords('планы планируется запланировано намечено сейчас')
const mapWords = new Set([...planWords, ...helpWords('карта готово функции')])
const readyWords = helpWords('готово новое')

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
  const features = roadmap.features.map(feature => ({
    feature, title: helpWords(feature.title), description: helpWords(feature.description),
  }))
  return { sections, weight: termWeights(articles), features }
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

function matchingFeatures(index: Index, query: Terms, firstQuestion: Terms) {
  const terms = [...query]
  const mapQuestion = terms.some(term => mapWords.has(term)) || terms.every(term => readyWords.has(term))
  const detail = terms.filter(term => !mapWords.has(term) && !(mapQuestion && readyWords.has(term)))
  if (!detail.length) {
    const features = index.features.map(({ feature }) => feature)
    if (terms.some(term => readyWords.has(term))) {
      return features.filter(({ status }) => status === 'done')
        .sort((a, b) => (b.date ?? '').localeCompare(a.date ?? '')).slice(0, 3)
    }
    return ['now', 'next'].flatMap(status => features.filter(feature => feature.status === status)).slice(0, 3)
  }
  const firstDetail = detail.filter(term => firstQuestion.has(term))
  return index.features.flatMap(({ feature, title, description }) => {
    const nameMatches = detail.filter(term => title.has(term)).length
    const matches = detail.filter(term => title.has(term) || description.has(term)).length
    // Упоминание одного общего слова в описании ещё не означает, что функция намечена.
    // Уточнения могут скрыть совпадение части составного названия в первом вопросе.
    const entireTitle = nameMatches >= 2 && nameMatches === title.size
    const titleInFirstQuestion = firstDetail.length < detail.length && firstDetail.filter(term => title.has(term)).length >= 2
    const enoughMatches = entireTitle || titleInFirstQuestion || matches >= Math.max(Math.min(detail.length, 2), Math.ceil(detail.length / 2))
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
  const features = matchingFeatures(index, terms, helpWords(query.split('?', 1)[0]!))
  const mapSummary = features.length > 0 && [...terms].every(term => planWords.has(term) || readyWords.has(term))
  const sections = mapSummary ? [] : matchingSections(index, terms)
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
    for (const { title, description, status } of features) {
      result.roadmap.features.push({ title, description: '', status })
      if (size(result) <= resultLimit) featureTexts.push(description)
      else result.roadmap.features.pop()
    }
    if (!result.roadmap.features.length) delete result.roadmap
  }
  if (!result.sections.length && !result.roadmap) return onlyTopics(articles)

  // Сначала оставляем место для ссылок и статусов, затем для текста.
  const fullSize = [...sectionTexts, ...featureTexts].reduce((bytes, text) => bytes + size(text) - 2, size(result))
  for (const [index, feature] of (result.roadmap?.features ?? []).entries()) {
    const budget = fullSize <= resultLimit ? resultLimit
      : Math.floor((resultLimit - size(result)) / (featureTexts.length - index + 3 * sectionTexts.length))
    feature.description = fitText(featureTexts[index]!, budget)
  }
  for (const [index, section] of result.sections.entries()) {
    const budget = fullSize <= resultLimit ? resultLimit : Math.floor((resultLimit - size(result)) / (sectionTexts.length - index))
    section.text = excerpt(sectionTexts[index]!, terms, budget)
  }
  return result
}
