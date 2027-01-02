import { useEffect, useRef, type MouseEvent, type PointerEvent } from 'react'
import type { QuestionOption } from '@shared/contracts'
import { useMobileShell } from '../hooks/useShellMode'
import { triggerHaptic } from '../platform/capacitor-bridge'
import { useAppStore } from '../store'
import { OptionContent } from './OptionContent'

export interface QuestionOptionListProps {
  options: QuestionOption[]
  selected: string[]
  sourceFilePath?: string
  /** 传入参考答案数组表示处于已判分复盘态；未传表示作答态 */
  correctKeys?: string[]
  eliminatedKeys?: string[]
  disabled?: boolean
  testIdPrefix?: string
  onSelect: (key: string) => void
  /** 方法签名让参数按双变检查：调用方既可以传原生事件处理器，也可以只给 { preventDefault }
   *  （触屏长按划除时没有原生事件对象） */
  onToggleEliminate?(key: string, event: { preventDefault: () => void }): void
}

/** 触屏长按划除的手感参数：450ms 触发、累计位移超 10px 视为滚动取消 */
const LONG_PRESS_MS = 450
const LONG_PRESS_MOVE_PX = 10
/** Android Chrome 长按会紧跟一个 contextmenu：刚触发过长按的短窗口里只拦默认菜单，避免一次长按划除两次 */
const LONG_PRESS_CONTEXT_MENU_WINDOW_MS = 700

interface TouchPress {
  timer: number
  startX: number
  startY: number
}

export function QuestionOptionList({
  options,
  selected,
  sourceFilePath,
  correctKeys,
  eliminatedKeys = [],
  disabled = false,
  testIdPrefix,
  onSelect,
  onToggleEliminate
}: QuestionOptionListProps): React.JSX.Element {
  const graded = correctKeys !== undefined
  // 长按状态都是命令式计时器，用 ref 记录；多指同时按住不同选项也各自独立
  const pressesRef = useRef(new Map<string, TouchPress>())
  const suppressClickKeysRef = useRef(new Set<string>())
  const longPressedAtRef = useRef(new Map<string, number>())
  const mobile = useMobileShell()

  useEffect(() => {
    const presses = pressesRef.current
    const suppressClickKeys = suppressClickKeysRef.current
    const longPressedAt = longPressedAtRef.current
    return () => {
      for (const press of presses.values()) window.clearTimeout(press.timer)
      presses.clear()
      suppressClickKeys.clear()
      longPressedAt.clear()
    }
  }, [])

  function cancelPress(key: string): void {
    const press = pressesRef.current.get(key)
    if (press) {
      window.clearTimeout(press.timer)
      pressesRef.current.delete(key)
    }
  }

  function fireLongPress(key: string): void {
    pressesRef.current.delete(key)
    // 长按已划除：拦掉紧随的 click，并在短窗口里拦截 contextmenu 的重复切换
    suppressClickKeysRef.current.add(key)
    longPressedAtRef.current.set(key, Date.now())
    const hapticsEnabled = useAppStore.getState().data?.settings.hapticsEnabled ?? true
    void triggerHaptic('selection', hapticsEnabled)
    if (hapticsEnabled && typeof navigator.vibrate === 'function') navigator.vibrate(10)
    onToggleEliminate?.(key, { preventDefault() {} })
  }

  const handlePointerDown = (key: string) => (event: PointerEvent<HTMLButtonElement>) => {
    if (event.pointerType !== 'touch' || disabled || graded || !onToggleEliminate) return
    cancelPress(key)
    // 上一次长按后 click 可能没来（Android 弹了系统菜单），新一轮按压要清掉陈旧的抑制标记
    suppressClickKeysRef.current.delete(key)
    pressesRef.current.set(key, {
      timer: window.setTimeout(() => fireLongPress(key), LONG_PRESS_MS),
      startX: event.clientX,
      startY: event.clientY
    })
  }

  const handlePointerMove = (key: string) => (event: PointerEvent<HTMLButtonElement>) => {
    const press = pressesRef.current.get(key)
    if (!press) return
    // 手指在选项上滑动说明用户想滚动，不是想长按
    if (Math.hypot(event.clientX - press.startX, event.clientY - press.startY) > LONG_PRESS_MOVE_PX)
      cancelPress(key)
  }

  const handlePointerEnd = (key: string) => () => cancelPress(key)

  const handleClick = (key: string) => () => {
    if (suppressClickKeysRef.current.has(key)) {
      suppressClickKeysRef.current.delete(key)
      return
    }
    if (!disabled && !graded) {
      const hapticsEnabled = useAppStore.getState().data?.settings.hapticsEnabled ?? true
      void triggerHaptic('selection', hapticsEnabled)
    }
    onSelect(key)
  }

  const handleContextMenu = (key: string) => (event: MouseEvent<HTMLButtonElement>) => {
    if (!onToggleEliminate) return
    const firedAt = longPressedAtRef.current.get(key)
    if (firedAt !== undefined && Date.now() - firedAt <= LONG_PRESS_CONTEXT_MENU_WINDOW_MS) {
      event.preventDefault()
      return
    }
    onToggleEliminate(key, event)
  }

  return (
    <div className="options">
      {options.map((option) => {
        const isSelected = selected.includes(option.key)
        const isEliminated =
          !disabled && !graded && !isSelected && eliminatedKeys.includes(option.key)
        const stateClass = graded
          ? correctKeys.includes(option.key)
            ? 'correct'
            : isSelected
              ? 'wrong'
              : 'dimmed'
          : isSelected
            ? 'selected'
            : isEliminated
              ? 'is-eliminated'
              : ''
        return (
          <button
            type="button"
            key={option.key}
            // 触屏上不挂「左键 / 右键」提示：长按时 Android Chrome 会把它当气泡弹出来，与长按划除打架
            title={
              !disabled && onToggleEliminate && !mobile ? '左键选择 · 右键排除干扰项' : undefined
            }
            className={`option-button ${stateClass}`.trim()}
            data-testid={testIdPrefix ? `${testIdPrefix}-${option.key}` : `option-${option.key}`}
            onClick={handleClick(option.key)}
            onContextMenu={onToggleEliminate ? handleContextMenu(option.key) : undefined}
            onPointerDown={onToggleEliminate ? handlePointerDown(option.key) : undefined}
            onPointerMove={onToggleEliminate ? handlePointerMove(option.key) : undefined}
            onPointerUp={onToggleEliminate ? handlePointerEnd(option.key) : undefined}
            onPointerCancel={onToggleEliminate ? handlePointerEnd(option.key) : undefined}
            onPointerLeave={onToggleEliminate ? handlePointerEnd(option.key) : undefined}
            disabled={disabled}
          >
            <span className="option-key">{option.key}</span>
            <OptionContent option={option} sourceFilePath={sourceFilePath} />
          </button>
        )
      })}
    </div>
  )
}
