import { useEffect, useId, useRef, type ReactNode } from 'react'
import { XIcon } from '@phosphor-icons/react'

/** 按下与松开都在抽屉外面才算点在外面：在抽屉里滚动、手指移到外面松开不该关闭 */
function isOutsideSheet(dialog: HTMLDialogElement, event: PointerEvent): boolean {
  const rect = dialog.getBoundingClientRect()
  return (
    event.clientX < rect.left ||
    event.clientX > rect.right ||
    event.clientY < rect.top ||
    event.clientY > rect.bottom
  )
}

/** 底部抽屉：把窄屏上放不下的侧栏内容（题卡、会话列表）贴底弹出。
 *  焦点陷阱、Esc 与返回手势关闭、关闭后焦点归位都由原生 <dialog> 的模态弹层提供，这里只同步开合 */
export function BottomSheet(props: {
  open: boolean
  onClose: () => void
  title: string
  description?: ReactNode
  children: ReactNode
  /** 贴在抽屉底部的操作（如上一题 / 下一题） */
  footer?: ReactNode
  testId?: string
}): React.JSX.Element {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  const descriptionId = useId()

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    if (props.open && !dialog.open) dialog.showModal()
    else if (!props.open && dialog.open) dialog.close()
  }, [props.open])

  // Safari 还不支持 closedby：自己补上「点在抽屉外面就关闭」
  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog || 'closedBy' in HTMLDialogElement.prototype) return
    let pressedOutside = false
    const onPointerDown = (event: PointerEvent): void => {
      pressedOutside = isOutsideSheet(dialog, event)
    }
    const onPointerUp = (event: PointerEvent): void => {
      if (pressedOutside && isOutsideSheet(dialog, event)) dialog.close()
      pressedOutside = false
    }
    dialog.addEventListener('pointerdown', onPointerDown)
    dialog.addEventListener('pointerup', onPointerUp)
    return () => {
      dialog.removeEventListener('pointerdown', onPointerDown)
      dialog.removeEventListener('pointerup', onPointerUp)
    }
  }, [])

  return (
    <dialog
      ref={dialogRef}
      className="bottom-sheet"
      aria-labelledby={titleId}
      aria-describedby={props.description ? descriptionId : undefined}
      closedby="any"
      data-testid={props.testId}
      onClose={props.onClose}
    >
      <div className="bottom-sheet-grabber" aria-hidden="true" />
      <div className="bottom-sheet-head">
        <h2 id={titleId}>{props.title}</h2>
        <button
          type="button"
          className="bottom-sheet-close"
          aria-label="关闭"
          onClick={() => dialogRef.current?.close()}
        >
          <XIcon size={16} aria-hidden />
        </button>
      </div>
      {props.description && (
        <p id={descriptionId} className="bottom-sheet-description">
          {props.description}
        </p>
      )}
      <div className="bottom-sheet-body">{props.children}</div>
      {props.footer && <div className="bottom-sheet-footer">{props.footer}</div>}
    </dialog>
  )
}
