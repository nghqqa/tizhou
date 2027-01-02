/**
 * 前端应用路由唯一注册表（Single Source of Truth）。
 *
 * 规则：
 * - App.tsx 挂载的所有 `<Route>`（通配 `*` 除外）必须与本表保持双向一一对应；
 * - 导航表（nav-items.ts）、计划项路由（contracts.ts）、知识链接与工作台推荐链接统一引用本表；
 * - tests/platform-boundaries.test.ts 静态扫描全仓 `navigate(...)` / `to="..."` 跳转目标，
 *   确保不存在未注册的死路由或拼写漂移。
 */
export const APP_ROUTES = Object.freeze({
  home: '/',
  practice: '/practice',
  review: '/review',
  exam: '/exam',
  examRun: '/exam/run',
  examResultPattern: '/exam/result/:id',
  knowledgeBuilder: '/knowledge-builder',
  knowledgeXingce: '/knowledge/xingce',
  thinkingXingce: '/thinking/xingce',
  knowledgeShenlun: '/knowledge/shenlun',
  thinkingShenlun: '/thinking/shenlun',
  patterns: '/patterns',
  shenlunSolution: '/shenlun-solution',
  reports: '/reports',
  ai: '/ai',
  aiTraining: '/ai-training',
  diagnosis: '/diagnosis',
  environment: '/environment',
  modelSettings: '/model-settings',
  settings: '/settings',
  account: '/account',
  me: '/me',
  about: '/about'
} as const)

export type AppRouteName = keyof typeof APP_ROUTES
export type AppRoutePath = (typeof APP_ROUTES)[AppRouteName]

export const REGISTERED_APP_ROUTES: readonly AppRoutePath[] = Object.freeze(
  Object.values(APP_ROUTES)
)

const STATIC_ROUTE_SET: ReadonlySet<string> = new Set(
  REGISTERED_APP_ROUTES.filter((route) => !route.includes(':'))
)

const DYNAMIC_ROUTE_PATTERNS: readonly RegExp[] = Object.freeze(
  REGISTERED_APP_ROUTES.filter((route) => route.includes(':')).map(
    (route) =>
      new RegExp(
        `^${route
          .split('/')
          .map((segment) =>
            segment.startsWith(':') ? '[^/]+' : segment.replace(/[.+?^${}()|[\]\\]/g, '\\$&')
          )
          .join('/')}$`
      )
  )
)

/** 生成模考结果页路由 */
export function examResultRoute(examId: string): string {
  return `${APP_ROUTES.exam}/result/${encodeURIComponent(examId)}`
}

/** 校验一个前端跳转目标（可带 query / hash）是否命中已注册路由 */
export function isRegisteredAppRoute(rawRoute: string): boolean {
  const withoutHash = rawRoute.split('#')[0] ?? ''
  const pathname = (withoutHash.split('?')[0] ?? '').trim()
  if (!pathname.startsWith('/')) return false
  if (STATIC_ROUTE_SET.has(pathname)) return true
  return DYNAMIC_ROUTE_PATTERNS.some((pattern) => pattern.test(pathname))
}
