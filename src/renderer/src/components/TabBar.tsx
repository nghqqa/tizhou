import { Link } from 'react-router-dom'
import { SHELL_TABS, type ShellTabId } from '../services/shell-mode'

/** 手机竖屏 / iPad 竖屏下的底部固定导航。它是页面导航，所以用链接与 aria-current="page"，
 *  而不是 tablist 语义；选中态除了颜色还加了顶部的短横条，不只靠颜色区分 */
export function TabBar({ activeTab }: { activeTab: ShellTabId }): React.JSX.Element {
  return (
    <nav className="tabbar" aria-label="主导航" data-testid="tabbar">
      {SHELL_TABS.map((tab) => {
        const Icon = tab.icon
        const active = tab.id === activeTab
        return (
          <Link
            key={tab.id}
            to={tab.path}
            className={`tabbar-link${active ? ' active' : ''}`}
            aria-current={active ? 'page' : undefined}
            data-testid={`tab-${tab.id}`}
          >
            <Icon size={22} weight={active ? 'fill' : 'regular'} aria-hidden />
            <span>{tab.label}</span>
          </Link>
        )
      })}
    </nav>
  )
}
