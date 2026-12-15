import { useId, type ReactNode } from 'react'
import { CaretDownIcon, FileTextIcon } from '@phosphor-icons/react'

/** 窄屏下的长材料面板：吸顶一条「给定材料」栏，点开后材料在题目上方的浮层里滚动阅读，
 *  收起后题干与选项不会被长材料推远；同一材料的第 N 问切换条并排放在栏的右侧。
 *  平板横屏与桌面端不走这里，仍是左右分栏 */
export function MobileMaterialSheet(props: {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** 同材料各小问的切换条 */
  tabs?: ReactNode
  children: ReactNode
}): React.JSX.Element {
  const panelId = useId()
  return (
    <div className="material-sheet" data-testid="material-sheet">
      <div className="material-sheet-bar">
        <button
          type="button"
          className="material-sheet-toggle"
          aria-expanded={props.open}
          aria-controls={panelId}
          data-testid="material-sheet-toggle"
          onClick={() => props.onOpenChange(!props.open)}
        >
          <FileTextIcon size={16} aria-hidden />
          <span>给定材料</span>
          <CaretDownIcon size={14} className="material-sheet-caret" aria-hidden />
        </button>
        {props.tabs && <div className="material-sheet-tabs">{props.tabs}</div>}
      </div>
      {props.open && (
        <div
          id={panelId}
          className="material-sheet-panel"
          role="region"
          aria-label="给定材料"
          tabIndex={0}
        >
          {props.children}
        </div>
      )}
    </div>
  )
}
