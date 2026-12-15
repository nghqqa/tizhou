import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  SHENLUN_SHEET_COLS,
  buildShenlunSheetGrid,
  clampShenlunSheetCaretState,
  type ShenlunSheetCell,
  type ShenlunSheetRow
} from '@shared/shenlun'
import type { extractWordLimit } from '../services/study-helpers'
import { useMobileShell } from '../hooks/useShellMode'

type WordLimit = NonNullable<ReturnType<typeof extractWordLimit>>

interface ShenlunAnswerSheetProps {
  value: string
  onChange: (next: string) => void
  limit: WordLimit | null
  headerTitle?: string
  officialTypography?: boolean
  placeholder?: string
}

export function ShenlunAnswerSheet({
  value,
  onChange,
  limit,
  headerTitle = '申论作答',
  officialTypography = false,
  placeholder
}: ShenlunAnswerSheetProps): React.JSX.Element {
  const mobile = useMobileShell()
  // 触屏上没有拖动框选与 Ctrl+A：占位提示只留「点方格开始作答」
  const sheetPlaceholder =
    placeholder ??
    (mobile
      ? '点击下方任意方格开始作答'
      : '点击下方任意方格开始作答 · 支持拖动框选、Ctrl+A 批量删除 · 回车换行')
  const bodyRef = useRef<HTMLDivElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const [focused, setFocused] = useState(false)
  const [caretTopPx, setCaretTopPx] = useState(12)
  const [caretIndex, setCaretIndex] = useState(value.length)
  const [selection, setSelection] = useState<{ start: number; end: number }>({
    start: value.length,
    end: value.length
  })
  const draggingRef = useRef(false)
  const dragAnchorRef = useRef(value.length)
  // 最近一次已经过下方同步逻辑确认的 value（组件自己发起的改写会提前登记）
  const syncedValueRef = useRef(value)

  // 中文输入法组合态：在选字上屏前不把拼音字母拆进方格，而是显示在光标处悬浮预览条中
  const [composing, setComposing] = useState(false)
  const [imeRawValue, setImeRawValue] = useState('')
  const [imePreviewText, setImePreviewText] = useState('')
  const preComposeValueRef = useRef(value)
  const preComposeCaretRef = useRef(value.length)

  useEffect(() => {
    const stopDrag = (): void => {
      draggingRef.current = false
    }
    window.addEventListener('mouseup', stopDrag)
    return () => window.removeEventListener('mouseup', stopDrag)
  }, [])

  const displayValue = composing ? preComposeValueRef.current : value
  const displayCaret = composing ? preComposeCaretRef.current : caretIndex

  const wordCount = value.replace(/\s/g, '').length
  const maxChars = limit?.max ?? null

  const grid = useMemo(
    () => buildShenlunSheetGrid(displayValue, maxChars, displayCaret),
    [displayValue, maxChars, displayCaret]
  )

  const overLimit = Boolean(limit?.max && grid.lastFilledCellNumber > limit.max)
  const underLimit = Boolean(
    limit?.min && grid.filledCellCount > 0 && grid.lastFilledCellNumber < limit.min
  )

  function syncCaretFromDom(): void {
    if (composing) return
    const el = textareaRef.current
    if (!el) return
    const start = el.selectionStart ?? value.length
    const end = el.selectionEnd ?? start
    setCaretIndex(end)
    setSelection({ start, end })
  }

  function applySelectionRange(anchor: number, focus: number, maxLen = value.length): void {
    const el = textareaRef.current
    if (!el) return
    const a = Math.max(0, Math.min(anchor, maxLen))
    const f = Math.max(0, Math.min(focus, maxLen))
    const start = Math.min(a, f)
    const end = Math.max(a, f)
    el.focus()
    window.requestAnimationFrame(() => {
      el.setSelectionRange(start, end)
      setCaretIndex(f)
      setSelection({ start, end })
    })
  }

  function focusAt(index: number, maxLen = value.length): void {
    applySelectionRange(index, index, maxLen)
  }

  function insertIndent(): void {
    const el = textareaRef.current
    const start = el ? (el.selectionStart ?? value.length) : selection.start
    const end = el ? (el.selectionEnd ?? start) : selection.end
    const indent = '\u3000\u3000'
    const next = value.slice(0, start) + indent + value.slice(end)
    // 本次改写由组件自己发起，光标由下方 focusAt 精确定位：提前登记，避免下方同步逻辑按 DOM 选区把光标拉到文末
    syncedValueRef.current = next
    onChange(next)
    focusAt(start + indent.length, next.length)
  }

  function indexFromCellEvent(
    cell: ShenlunSheetCell,
    row: ShenlunSheetRow,
    event: React.MouseEvent<HTMLDivElement>
  ): number {
    if (cell.charIndex !== null && cell.charEndIndex !== null) {
      const slice = value.slice(cell.charIndex, cell.charEndIndex)
      const offsets: number[] = [cell.charIndex]
      let pos = cell.charIndex
      for (const ch of slice) {
        pos += ch.length
        offsets.push(pos)
      }
      const rect = event.currentTarget.getBoundingClientRect()
      const ratio =
        rect.width > 0 ? Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)) : 0
      const slot = Math.min(
        offsets.length - 1,
        Math.max(0, Math.round(ratio * (offsets.length - 1)))
      )
      return offsets[slot]!
    }
    return row.lineEndCharIndex
  }

  const caretLeftPct = Math.min(92, (grid.caretCol / SHENLUN_SHEET_COLS) * 100)
  const hasRangeSelection = !composing && selection.end > selection.start

  // 外部 value 被程序改写（模考切题、材料摘录、插入金句）后，textarea 的原生选区会随之重置，
  // 而 caretIndex / selection / dragAnchorRef 仍停在旧位置。非输入法组合态下以 DOM 实际选区为准重新同步，
  // 再按新 value 长度把三者裁剪到合法范围（字符下标 ∈ [0, value.length]）。
  // 用户输入路径的状态已由 onChange 等处理器按 DOM 同步，这里读到相同值即不触发重渲染。
  useLayoutEffect(() => {
    if (composing || syncedValueRef.current === value) return
    syncedValueRef.current = value
    const el = textareaRef.current
    const maxLen = value.length
    const domStart = el?.selectionStart ?? maxLen
    const domEnd = el?.selectionEnd ?? domStart
    const next = clampShenlunSheetCaretState(maxLen, {
      caretIndex: domEnd,
      selection: { start: domStart, end: domEnd },
      dragAnchor: domStart
    })
    dragAnchorRef.current = next.dragAnchor
    setCaretIndex((prev) => (prev === next.caretIndex ? prev : next.caretIndex))
    setSelection((prev) =>
      prev.start === next.selection.start && prev.end === next.selection.end ? prev : next.selection
    )
  }, [value, composing])

  useLayoutEffect(() => {
    const body = bodyRef.current
    if (!body) return
    const caretEl = body.querySelector<HTMLElement>('[data-caret="true"]')
    if (!caretEl) {
      setCaretTopPx(grid.caretRow * 29 + 12)
      return
    }
    const bodyRect = body.getBoundingClientRect()
    const cellRect = caretEl.getBoundingClientRect()
    setCaretTopPx(Math.max(4, Math.round(cellRect.top - bodyRect.top + body.scrollTop)))
  }, [grid.caretRow, grid.caretCol, composing, displayValue.length, officialTypography])

  return (
    <div
      className={`shenlun-sheet${officialTypography ? ' is-official-doc' : ''}${focused ? ' is-focused' : ''}`}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          event.preventDefault()
          focusAt(value.length)
        }
      }}
    >
      <div className="shenlun-sheet-header">
        <span className="shenlun-sheet-title">{headerTitle}</span>
        <div className="shenlun-sheet-tools">
          <button
            type="button"
            className="shenlun-sheet-indent"
            title="在光标处插入段首空两格（快捷键 Tab）"
            onMouseDown={(event) => {
              event.preventDefault()
              insertIndent()
            }}
          >
            空两格
          </button>
          <span
            className={`shenlun-sheet-counter${overLimit ? ' is-over-limit' : underLimit ? ' is-under-limit' : ''}`}
            title={`末字位于第 ${grid.lastFilledCellNumber} 格 · 实际填格 ${grid.filledCellCount} 格 · 字符 ${wordCount} 字（按真考 2 位数字/字母占 1 格、小数点与百分号合占、相邻标点（如。”/：“）合占 1 格、行首标点避头点排布）${limit ? ` · 题目要求：${limit.label}` : ''}`}
          >
            {limit
              ? `占 ${grid.lastFilledCellNumber} 格 / ${limit.label}`
              : `占 ${grid.lastFilledCellNumber} 格`}
          </span>
        </div>
      </div>

      {!value && <div className="shenlun-sheet-subbar">{sheetPlaceholder}</div>}

      <div
        ref={bodyRef}
        className="shenlun-sheet-body"
        onMouseDown={(event) => {
          if (event.target === event.currentTarget) {
            event.preventDefault()
            focusAt(value.length)
          }
        }}
      >
        <textarea
          ref={textareaRef}
          className="shenlun-sheet-input"
          data-testid="shenlun-draft-input"
          aria-label="申论作答草稿"
          value={composing ? imeRawValue : value}
          style={{
            left: `${caretLeftPct}%`,
            top: `${caretTopPx}px`
          }}
          onFocus={() => {
            setFocused(true)
            syncCaretFromDom()
          }}
          onBlur={() => {
            setFocused(false)
            draggingRef.current = false
            if (composing) {
              setComposing(false)
              setImePreviewText('')
            }
          }}
          onCompositionStart={(event) => {
            preComposeValueRef.current = value
            preComposeCaretRef.current = event.currentTarget.selectionStart ?? value.length
            setImeRawValue(value)
            setImePreviewText('')
            setComposing(true)
          }}
          onCompositionUpdate={(event) => {
            setImePreviewText(event.data ?? '')
          }}
          onCompositionEnd={(event) => {
            const committed = event.currentTarget.value
            const nextCaret = event.currentTarget.selectionStart ?? committed.length
            setComposing(false)
            setImePreviewText('')
            onChange(committed)
            setCaretIndex(nextCaret)
            setSelection({ start: nextCaret, end: nextCaret })
          }}
          onChange={(event) => {
            const nextVal = event.target.value
            if (composing || (event.nativeEvent as InputEvent).isComposing) {
              setImeRawValue(nextVal)
              return
            }
            const nextPos = event.target.selectionStart ?? nextVal.length
            onChange(nextVal)
            setCaretIndex(nextPos)
            setSelection({ start: nextPos, end: nextPos })
          }}
          onKeyDown={(event) => {
            if (
              event.key === 'Tab' &&
              !composing &&
              !(event.nativeEvent as KeyboardEvent).isComposing
            ) {
              event.preventDefault()
              insertIndent()
            }
          }}
          onKeyUp={syncCaretFromDom}
          onSelect={syncCaretFromDom}
        />

        {composing && imePreviewText && (
          <div
            className="shenlun-sheet-ime-pill"
            style={
              caretLeftPct > 72
                ? {
                    right: `calc(${Math.max(2, 100 - caretLeftPct)}% + 8px)`,
                    top: `${Math.max(4, caretTopPx - 4)}px`
                  }
                : {
                    left: `calc(${caretLeftPct}% + 14px)`,
                    top: `${Math.max(4, caretTopPx - 4)}px`
                  }
            }
          >
            {imePreviewText}
          </div>
        )}

        <div className="shenlun-sheet-rows" role="grid" aria-label="申论方格答题卡">
          {grid.rows.map((row) => (
            <div className="shenlun-sheet-row-wrap" key={row.rowIndex}>
              <div className="shenlun-sheet-row" role="row">
                {row.cells.map((cell) => {
                  const isCaretHere =
                    focused &&
                    !hasRangeSelection &&
                    grid.caretRow === cell.row &&
                    grid.caretCol === cell.col
                  const isSelected =
                    hasRangeSelection &&
                    cell.charIndex !== null &&
                    cell.charEndIndex !== null &&
                    cell.charIndex < selection.end &&
                    cell.charEndIndex > selection.start
                  const caretStyle =
                    isCaretHere && grid.caretSubOffset > 0
                      ? ({
                          '--caret-x': `${Math.round(grid.caretSubOffset * 100)}%`
                        } as React.CSSProperties)
                      : undefined
                  return (
                    <div
                      key={cell.col}
                      role="gridcell"
                      data-caret={isCaretHere ? 'true' : undefined}
                      style={caretStyle}
                      className={[
                        'shenlun-sheet-cell',
                        cell.isPunctPair ? 'is-punct-pair' : '',
                        cell.compactLevel === 2 ? 'is-compact-2' : '',
                        cell.compactLevel === 3 ? 'is-compact-3' : '',
                        cell.squeezedPunct ? 'is-squeezed' : '',
                        cell.isLimitBoundary ? 'is-limit-boundary' : '',
                        cell.isOverLimit ? 'is-over-limit' : '',
                        isSelected ? 'is-selected' : '',
                        isCaretHere ? 'is-caret' : ''
                      ]
                        .filter(Boolean)
                        .join(' ')}
                      onMouseDown={(event) => {
                        event.preventDefault()
                        const idx = indexFromCellEvent(cell, row, event)
                        if (event.shiftKey) {
                          applySelectionRange(dragAnchorRef.current, idx)
                        } else {
                          draggingRef.current = true
                          dragAnchorRef.current = idx
                          applySelectionRange(idx, idx)
                        }
                      }}
                      onMouseEnter={(event) => {
                        if (!draggingRef.current) return
                        const idx = indexFromCellEvent(cell, row, event)
                        applySelectionRange(dragAnchorRef.current, idx)
                      }}
                    >
                      {cell.char && <span className="shenlun-sheet-char">{cell.char}</span>}
                      {cell.squeezedPunct && (
                        <span
                          className={
                            cell.squeezedPunct.length >= 2
                              ? 'shenlun-sheet-squeeze is-pair'
                              : 'shenlun-sheet-squeeze'
                          }
                        >
                          {cell.squeezedPunct}
                        </span>
                      )}
                    </div>
                  )
                })}
              </div>
              {row.hundredMark && <div className="shenlun-sheet-mark">{row.hundredMark}</div>}
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
