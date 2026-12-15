import { useState, type ReactNode } from 'react'
import { ProgressBar } from '@fluentui/react-components'
import { ArrowLeftIcon, PaintBrushIcon } from '@phosphor-icons/react'
import { BottomSheet } from './BottomSheet'

/** 手机做题态顶部的单行吸顶栏：返回、题号与计时、草稿纸、「Aa 更多」，下面压一条细进度条。
 *  桌面端的页头、进度行、元数据标签与工具条在手机上要占掉小半屏；这里只留每题都要看的信息，
 *  阅读排版与各个开关收进「Aa」打开的底部面板（children，可写成接收关闭函数的渲染函数）。
 *  只在移动壳的做题页使用，桌面端不渲染 */
export function QuestionTopBar(props: {
  /** 页面标题：做题态不显示大页头，标题只留给读屏软件 */
  title: string
  onBack: () => void
  backLabel: string
  /** 题号，如「3 / 10」 */
  position: string
  /** 整组进度，0 到 1 */
  progress: number
  /** 题号右侧的轻量计时 */
  timer?: ReactNode
  scratchpadOpen?: boolean
  onScratchpad?: () => void
  testId?: string
  moreTestId?: string
  moreSheetTitle?: string
  children?: ReactNode | ((close: () => void) => ReactNode)
}): React.JSX.Element {
  const [moreOpen, setMoreOpen] = useState(false)
  const hasMore = props.children !== undefined
  return (
    <>
      <header className="q-topbar" data-testid={props.testId ?? 'q-topbar'}>
        <h1 className="tz-sr-only">{props.title}</h1>
        <button
          type="button"
          className="q-topbar-btn"
          aria-label={props.backLabel}
          data-testid="q-back"
          onClick={props.onBack}
        >
          <ArrowLeftIcon size={20} weight="bold" aria-hidden />
        </button>
        <div className="q-topbar-center">
          <span className="q-topbar-position">{props.position}</span>
          {props.timer}
        </div>
        <div className="q-topbar-actions">
          {props.onScratchpad && (
            <button
              type="button"
              className={`q-topbar-btn${props.scratchpadOpen ? ' is-active' : ''}`}
              aria-label="草稿纸"
              aria-pressed={props.scratchpadOpen}
              data-testid="q-scratchpad"
              onClick={props.onScratchpad}
            >
              <PaintBrushIcon size={20} aria-hidden />
            </button>
          )}
          {hasMore && (
            <button
              type="button"
              className="q-topbar-btn q-topbar-more"
              aria-label="阅读排版与更多选项"
              aria-haspopup="dialog"
              aria-expanded={moreOpen}
              data-testid={props.moreTestId ?? 'q-more'}
              onClick={() => setMoreOpen(true)}
            >
              Aa
            </button>
          )}
        </div>
        <ProgressBar className="q-topbar-progress" value={props.progress} />
      </header>
      {hasMore && (
        <BottomSheet
          open={moreOpen}
          onClose={() => setMoreOpen(false)}
          title={props.moreSheetTitle ?? '阅读与选项'}
          testId={`${props.moreTestId ?? 'q-more'}-sheet`}
        >
          {typeof props.children === 'function'
            ? props.children(() => setMoreOpen(false))
            : props.children}
        </BottomSheet>
      )}
    </>
  )
}
