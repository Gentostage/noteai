<script setup lang="ts">
import { helpPath, matchHelpTopics } from '#shared/help'
import type { HelpArticle, HelpPageAddress } from '#shared/help'
import { helpArticles, roadmap } from '~/utils/helpContent'
import '../../docs/site/navigation.css'

const props = defineProps<{ page: HelpPageAddress, guest?: boolean }>()
const emit = defineEmits<{ navigate: [page: HelpPageAddress], tryExample: [text: string] }>()

const scroller = useTemplateRef<HTMLElement>('scroller')
const heading = useTemplateRef<HTMLElement>('heading')
const headingId = useId()
const query = ref('')
const helpIndex = { kind: 'help' } as const
const roadmapIndex = { kind: 'roadmap' } as const
const pagePath = computed(() => helpPath(props.page))
const slug = computed(() => props.page.kind === 'help' ? props.page.slug : undefined)
const selected = computed(() => slug.value ? helpArticles.find(item => item.slug === slug.value) : undefined)
const unknown = computed(() => !!slug.value && !selected.value)
const article = computed(() => selected.value ?? (props.guest && !slug.value ? helpArticles[0] : undefined))
const preview = computed(() => props.guest && !!article.value && !selected.value)
const year = roadmap.months[0]?.month.slice(0, 4)
const roadmapTitle = year ? `Карта на ${year} год` : 'Карта'
const title = computed(() => props.page.kind === 'roadmap' ? roadmapTitle : selected.value?.title ?? 'Справка')

const groups = computed(() => {
  const result = new Map<string, HelpArticle[]>()
  const articles = query.value.trim() ? matchHelpTopics(helpArticles, query.value) : helpArticles
  for (const item of articles) {
    const group = result.get(item.group)
    if (group) group.push(item)
    else result.set(item.group, [item])
  }
  return Array.from(result, ([name, items]) => ({ name, items }))
})

const monthFormat = new Intl.DateTimeFormat('ru-RU', { month: 'long', timeZone: 'UTC' })
const articlePlan = computed(() => {
  const topic = article.value?.slug
  if (!topic) return
  const item = roadmap.features.filter(item => item.status !== 'done' && item.topics.includes(topic))
    .sort((a, b) => a.month.localeCompare(b.month) || Number(b.status === 'now') - Number(a.status === 'now'))[0]
  if (!item) return
  const page: HelpPageAddress = { kind: 'roadmap', month: item.month }
  return { page, title: item.title, reserve: item.reserve, month: monthFormat.format(new Date(`${item.month}-01T00:00:00Z`)) }
})

function topicPage(slug: string): HelpPageAddress {
  return { kind: 'help', slug }
}

function navigate(event: MouseEvent, page: HelpPageAddress) {
  if (event.defaultPrevented || event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
  event.preventDefault()
  const menu = (event.currentTarget as HTMLElement).closest<HTMLElement>('[popover]')
  menu?.hidePopover?.()
  if (helpPath(page) !== pagePath.value) emit('navigate', page)
}

function positionPage(focus: boolean) {
  const month = props.page.kind === 'roadmap' && props.page.month
  const target = month && scroller.value?.querySelector<HTMLDetailsElement>(`[data-roadmap-month="${CSS.escape(month)}"]`)
  if (target) {
    if (focus) target.querySelector<HTMLElement>('summary')?.focus({ preventScroll: true })
    target.scrollIntoView({ block: 'start' })
    return
  }
  if (scroller.value) scroller.value.scrollTop = 0
  if (focus) heading.value?.focus({ preventScroll: true })
}

onMounted(() => positionPage(false))
watch(pagePath, () => {
  if (unknown.value) query.value = ''
  positionPage(true)
}, { flush: 'post' })
</script>

<template>
  <div ref="scroller" class="help-view" :class="{ 'help-view--guest': guest }">
    <Teleport v-if="!guest" defer to="#page-actions">
      <h1 :id="headingId" ref="heading" class="page-title help-page-title" tabindex="-1">{{ title }}</h1>
    </Teleport>
    <header v-if="guest" class="site-header">
      <a href="/" class="brand">NoteAI</a>
      <button type="button" popovertarget="site-menu">Меню</button>
      <nav id="site-menu" popover aria-label="Разделы сайта">
        <a
          :href="helpPath(helpIndex)" :aria-current="page.kind === 'help' ? (slug ? 'location' : 'page') : undefined"
          @click="navigate($event, helpIndex)"
        >Справка</a>
        <a
          :href="helpPath(roadmapIndex)" :aria-current="page.kind === 'roadmap' ? (page.month ? 'location' : 'page') : undefined"
          @click="navigate($event, roadmapIndex)"
        >Карта</a>
        <a href="/architecture">Архитектура</a>
      </nav>
      <a class="site-login" :href="`/login?next=${encodeURIComponent(pagePath)}`">Войти</a>
    </header>

    <main :aria-labelledby="headingId">
      <div v-if="page.kind === 'roadmap'" class="help-roadmap-body">
        <h1 v-if="guest" :id="headingId" ref="heading" class="help-heading help-roadmap-heading" tabindex="-1">{{ title }}</h1>
        <a v-else class="help-link help-back" :href="helpPath(helpIndex)" @click="navigate($event, helpIndex)"><span aria-hidden="true">‹</span> Справка</a>
        <HelpRoadmap :key="page.month ?? ''" :month="page.month" @navigate="navigate" />
      </div>

      <div v-else class="help-grid" :class="{ 'help-grid--article': article, 'help-grid--selected': selected }">
        <div v-if="guest || !selected" class="help-topics">
          <h1
            v-if="guest && !selected" :id="headingId" ref="heading" class="help-heading help-list-heading"
            :class="{ 'help-list-heading--preview': preview }" tabindex="-1"
          >Справка</h1>
          <p v-if="unknown" class="help-unknown" role="status">Тема не найдена. Выберите тему из списка.</p>
          <div class="help-filter">
            <input v-model="query" type="search" class="help-search" placeholder="Найти в справке" aria-label="Найти в справке">
            <a v-if="!guest" class="help-link help-map-link" :href="helpPath(roadmapIndex)" @click="navigate($event, roadmapIndex)">Карта</a>
          </div>
          <nav v-if="groups.length" class="help-groups" aria-label="Темы справки">
            <div v-for="group in groups" :key="group.name" class="help-group">
              <p class="help-group-title">{{ group.name }}</p>
              <ul role="list">
                <li v-for="item in group.items" :key="item.slug">
                  <a
                    class="help-topic" :class="{ 'help-topic--current': article?.slug === item.slug }"
                    :href="helpPath(topicPage(item.slug))" :aria-current="selected?.slug === item.slug ? 'page' : undefined"
                    @click="navigate($event, topicPage(item.slug))"
                  >{{ item.title }}</a>
                </li>
              </ul>
            </div>
          </nav>
          <p v-else class="help-empty" role="status">Ничего не нашлось. Попробуйте другой запрос.</p>
        </div>

        <article v-if="article" class="help-article" :class="{ 'help-article--preview': preview }">
          <a
            v-if="selected" class="help-link help-back help-article-back" :href="helpPath(helpIndex)" @click="navigate($event, helpIndex)"
          ><span aria-hidden="true">‹</span> {{ guest ? 'Все темы' : 'Справка' }}</a>
          <h1 v-if="guest && selected" :id="headingId" ref="heading" class="help-heading" tabindex="-1">{{ article.title }}</h1>
          <h2 v-else-if="guest" class="help-heading">{{ article.title }}</h2>
          <p class="help-lead">{{ article.description }}</p>

          <section v-for="section in article.sections" :key="section.heading" class="help-article-section">
            <component :is="preview ? 'h3' : 'h2'" class="help-section-heading">{{ section.heading }}</component>
            <HelpMarkdown :text="section.text" @navigate="navigate" />
          </section>
          <section v-if="article.examples.length" class="help-article-section">
            <component :is="preview ? 'h3' : 'h2'" class="help-section-heading">Попробуйте написать</component>
            <ul class="help-examples" role="list">
              <li v-for="example in article.examples" :key="example">
                <p v-if="guest" class="help-example">{{ example }}</p>
                <button v-else class="help-example" type="button" @click="emit('tryExample', example)">
                  <span>{{ example }}</span><span class="help-example-action">В чат</span>
                </button>
              </li>
            </ul>
          </section>
          <p v-if="articlePlan" class="help-article-plan">
            В планах на {{ articlePlan.month }}{{ articlePlan.reserve ? ', если успеем' : '' }} —
            <a class="help-link" :href="helpPath(articlePlan.page)" @click="navigate($event, articlePlan.page)">{{ articlePlan.title }}</a>
          </p>
        </article>
      </div>
    </main>
  </div>
</template>

<style scoped>
.help-view {
  container: help / inline-size;
  min-width: 0;
  min-height: 0;
  flex: 1;
  overflow-y: auto;
  overscroll-behavior-y: contain;
  background: var(--ui-bg);
  color: var(--ui-text);
  font-size: 15px;
  line-height: 1.55;
  overflow-wrap: anywhere;
  --help-selection: color-mix(in srgb, var(--ui-primary) 13%, var(--ui-bg));
}
.help-view--guest { height: 100dvh; }
.help-view :deep(:focus-visible) {
  border-radius: 6px;
  outline: 2px solid var(--ui-primary);
  outline-offset: 2px;
}
.help-page-title { padding-block: 4px; white-space: normal; overflow-wrap: anywhere; }
.help-view :deep(.help-link), .help-article :deep(.help-markdown a) {
  color: var(--ui-primary);
  text-decoration: underline;
  text-underline-offset: 3px;
}
.help-view--guest .help-roadmap-body { --help-header-height: calc(64px + env(safe-area-inset-top)); }
.help-grid { padding: 18px 32px calc(40px + env(safe-area-inset-bottom)); }
.help-view--guest .help-grid {
  max-width: 1040px;
  margin-inline: auto;
  padding: 8px max(28px, env(safe-area-inset-right)) calc(60px + env(safe-area-inset-bottom)) max(28px, env(safe-area-inset-left));
}
.help-view--guest .help-grid--article {
  display: grid;
  grid-template-columns: 230px minmax(0, 1fr);
  gap: 48px;
}
.help-view:not(.help-view--guest) .help-topics, .help-article { max-width: 640px; }
.help-heading {
  margin-block-end: 10px;
  color: var(--ui-text-highlighted);
  font-size: 30px;
  font-weight: 600;
  line-height: 1.2;
  letter-spacing: -0.025em;
  text-wrap: balance;
}
.help-list-heading--preview {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}
.help-filter { display: flex; gap: 16px; margin-block-end: 14px; }
.help-search {
  min-width: 0;
  flex: 1;
  padding: 10px 14px;
  border-radius: 11px;
  background: var(--ui-bg-elevated);
  color: var(--ui-text-highlighted);
}
.help-search::placeholder { color: var(--ui-text-muted); }
.help-map-link { display: inline-flex; min-height: 44px; align-items: center; }
.help-view:not(.help-view--guest) .help-groups { columns: 2; column-gap: 36px; }
.help-group { margin-block-end: 12px; break-inside: avoid; }
.help-group-title, .help-empty, .help-unknown { color: var(--ui-text-muted); }
.help-group-title { margin-block-end: 3px; font-size: 13px; }
.help-unknown { margin-block-end: 14px; }
.help-topic { display: block; padding: 7px 10px; border-radius: 8px; }
.help-topic:hover { background: var(--ui-bg-elevated); }
@container help (min-width: 601px) {
  .help-topic--current, .help-topic--current:hover { background: var(--help-selection); color: var(--ui-primary); font-weight: 500; }
}
.help-back { display: inline-flex; min-height: 44px; align-items: center; gap: 6px; margin-block-end: 6px; }
.help-back span { font-size: 20px; line-height: 1; }
.help-view--guest .help-article-back { display: none; }
.help-lead { font-size: 17px; }
.help-article-section { margin-block-start: 24px; }
.help-section-heading {
  margin-block-end: 8px;
  color: var(--ui-text-highlighted);
  font-size: 18px;
  font-weight: 600;
  line-height: 1.35;
}
.help-article :deep(.help-markdown > * + *) { margin-block-start: 10px; }
.help-article :deep(.help-markdown ul) { list-style-type: disc; }
.help-article :deep(.help-markdown ol) { list-style-type: decimal; }
.help-article :deep(.help-markdown :is(ul, ol)) { padding-inline-start: 22px; }
.help-article :deep(.help-markdown li + li) { margin-block-start: 4px; }
.help-article :deep(.help-markdown code) {
  padding: 1px 4px;
  border-radius: 4px;
  background: var(--ui-bg-elevated);
  color: var(--ui-text-highlighted);
  font-size: 0.9em;
}
.help-examples { display: grid; gap: 8px; }
.help-example {
  display: flex;
  width: 100%;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  padding: 11px 15px;
  border-radius: 12px;
  background: var(--ui-bg-elevated);
  color: var(--ui-text-highlighted);
  text-align: start;
}
button.help-example:hover { background: var(--help-selection); }
.help-example-action { flex: none; color: var(--ui-primary); }
.help-article-plan { margin-block-start: 28px; padding-block-start: 16px; border-block-start: 1px solid var(--ui-border); }
.help-roadmap-body {
  max-width: 760px;
  margin-inline: auto;
  padding: 12px 28px calc(60px + env(safe-area-inset-bottom));
}
.help-roadmap-heading { margin-block-end: 22px; }

@container help (max-width: 860px) {
  .help-view--guest .help-grid--article { grid-template-columns: 200px minmax(0, 1fr); gap: 28px; }
  .help-view:not(.help-view--guest) .help-grid { padding-inline: 18px; }
}
@container help (max-width: 600px) {
  .help-view--guest .help-roadmap-body { --help-header-height: calc(58px + env(safe-area-inset-top)); }
  .help-view--guest .help-grid, .help-roadmap-body { padding-inline: max(18px, env(safe-area-inset-left)) max(18px, env(safe-area-inset-right)); }
  .help-view--guest .help-grid--article { display: block; }
  .help-view--guest .help-grid--selected .help-topics, .help-article--preview { display: none; }
  .help-view--guest .help-article-back { display: inline-flex; }
  .help-list-heading--preview { position: static; width: auto; height: auto; overflow: visible; clip-path: none; white-space: normal; }
  .help-view:not(.help-view--guest) .help-groups { columns: 1; }
  .help-topic { min-height: 44px; padding-block: 10px; }
  .help-search { font-size: 16px; }
}
</style>
