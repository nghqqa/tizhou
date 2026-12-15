// 应用壳的形态判定与底部 Tab 模型：纯函数，不碰 DOM，便于单测
import {
  CheckSquareOffsetIcon,
  ExamIcon,
  HouseIcon,
  TargetIcon,
  UserCircleIcon
} from '@phosphor-icons/react'
import type { DocumentBuckets } from '@shared/contracts'
import type { PlatformCapabilities, PlatformTarget } from '@shared/platform'
import { filterNavGroups, type IconComponent, type NavItem } from '../nav-items'

/** 移动壳的视口条件：<900px。与 responsive.css 的 900px 断点对齐，900px 本身归侧栏形态 */
export const MOBILE_SHELL_QUERY = '(max-width: 899.98px)'

export type ShellMode = 'desktop' | 'mobile'

/** 桌面端的界面缩放走 setZoomFactor，放大后 CSS 视口同样会低于 900px；
 *  所以移动壳只给网页端与 App 端，桌面端无论多窄都保持侧栏形态 */
export function resolveShellMode(isNarrow: boolean, target: PlatformTarget): ShellMode {
  return isNarrow && target !== 'desktop' ? 'mobile' : 'desktop'
}

export type ShellTabId = 'today' | 'practice' | 'review' | 'exam' | 'me'

export interface ShellTab {
  id: ShellTabId
  label: string
  path: string
  icon: IconComponent
}

/** 底部固定的 5 个 Tab，顺序与方案 6.1 一致 */
export const SHELL_TABS: readonly ShellTab[] = [
  { id: 'today', label: '今日', path: '/', icon: HouseIcon },
  { id: 'practice', label: '刷题', path: '/practice', icon: TargetIcon },
  { id: 'review', label: '错题', path: '/review', icon: CheckSquareOffsetIcon },
  { id: 'exam', label: '模考', path: '/exam', icon: ExamIcon },
  { id: 'me', label: '我的', path: '/me', icon: UserCircleIcon }
]

/** 路由归属的底部 Tab：模考的作答与结果页仍归「模考」，其余页面一律归「我的」 */
export function resolveActiveTab(pathname: string): ShellTabId {
  if (pathname === '/') return 'today'
  if (pathname === '/practice' || pathname.startsWith('/practice/')) return 'practice'
  if (pathname === '/review' || pathname.startsWith('/review/')) return 'review'
  if (pathname === '/exam' || pathname.startsWith('/exam/')) return 'exam'
  return 'me'
}

export interface MeGroup {
  /** 取自导航分组标题，稳定可作 key */
  id: string
  label: string
  items: NavItem[]
}

/** 「我的」页收纳的内容：底部 Tab 之外的导航项按原分组排列。
 *  按当前端的能力位过滤，移动端不会丢掉任何桌面侧栏里有的入口。
 *  「今日工作台」是 Tab，「账号与云同步」在页顶单独做成身份卡，两者都不进分组列表 */
export function buildMeGroups(
  capabilities: PlatformCapabilities,
  documentBuckets?: DocumentBuckets
): MeGroup[] {
  const listedElsewhere = new Set(['/practice', '/review', '/exam', '/account'])
  return filterNavGroups(capabilities, documentBuckets)
    .filter((group) => group.label !== '总览')
    .map((group) => ({
      id: group.label,
      label: group.label,
      items: group.items.filter((item) => !listedElsewhere.has(item.path))
    }))
    .filter((group) => group.items.length > 0)
}
