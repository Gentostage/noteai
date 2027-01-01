import { helpAddress, helpPath } from '../../shared/help'

export function afterLogin(url: URL) {
  if (url.pathname !== '/login' && url.pathname !== '/login/') return url.pathname + url.search
  const next = url.searchParams.get('next')
  if (!next?.startsWith('/') || next.startsWith('//')) return '/'
  // Собираем адрес заново только из разрешённых частей справки и карты.
  const page = helpAddress(new URL(url.origin + next))
  return page ? helpPath(page) : '/'
}

export function installedApp() {
  if (window.matchMedia('(display-mode: standalone)').matches || (navigator as Navigator & { standalone?: boolean }).standalone) return true
  // У выпущенного клиента нет отдельного адреса. PageAppearance в WKWebView
  // добавляет этот параметр в конце загрузки документа.
  return !!document.querySelector<HTMLMetaElement>('meta[name="viewport"]')?.content.includes('user-scalable=no')
}
