import { useEffect, useRef, useState } from 'react'
import { XIcon } from '@phosphor-icons/react'
import { registerBackCloseHandler } from '../platform/capacitor-bridge'

interface LightboxPayload {
  src: string
  alt: string
}

type Listener = (payload: LightboxPayload | null) => void
const listeners = new Set<Listener>()

/** 在任意页面唤起全屏大图灯箱预览（用于题干附图、资料分析统计图表、解析配图） */
export function openImageLightbox(src: string, alt = ''): void {
  if (!src) return
  for (const listener of listeners) listener({ src, alt })
}

export function ImageLightboxHost(): React.JSX.Element {
  const [payload, setPayload] = useState<LightboxPayload | null>(null)
  const dialogRef = useRef<HTMLDialogElement>(null)

  useEffect(() => {
    const onPayload: Listener = (next) => setPayload(next)
    listeners.add(onPayload)
    return () => {
      listeners.delete(onPayload)
    }
  }, [])

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    if (payload) {
      if (!dialog.open) {
        try {
          dialog.showModal()
        } catch {
          dialog.setAttribute('open', '')
        }
      }
      return registerBackCloseHandler(() => {
        setPayload(null)
        return true
      })
    }
    if (dialog.open) dialog.close()
    return undefined
  }, [payload])

  return (
    <dialog
      ref={dialogRef}
      className="tz-image-lightbox"
      aria-label="放大查看题目图片"
      onCancel={(event) => {
        event.preventDefault()
        setPayload(null)
      }}
      onClick={(event) => {
        if (event.target === dialogRef.current) setPayload(null)
      }}
    >
      {payload && (
        <div className="tz-image-lightbox-inner">
          <button
            type="button"
            className="tz-image-lightbox-close"
            aria-label="关闭大图预览"
            onClick={() => setPayload(null)}
          >
            <XIcon size={20} weight="bold" aria-hidden />
          </button>
          <img src={payload.src} alt={payload.alt} className="tz-image-lightbox-img" />
          <p className="tz-image-lightbox-hint">点击空白处或按 Esc 关闭</p>
        </div>
      )}
    </dialog>
  )
}
