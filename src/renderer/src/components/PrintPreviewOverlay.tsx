import { useEffect, useRef, useState } from 'react'
import { PrinterIcon, XIcon } from '@phosphor-icons/react'
import { Button } from '@fluentui/react-components'
import { createPrintPreviewUrl, revokePrintPreviewUrl } from '../services/web-export'

/** 页内 A4 打印预览层：打印弹窗被浏览器拦截时的兜底，用 iframe 展示导出的 HTML，
 *  用户仍可通过层内按钮唤起打印（或在浏览器菜单里手动打印 / 存为 PDF）。
 *  用原生 <dialog> 的模态弹层：Esc 关闭、焦点陷阱与关闭后焦点归位都由浏览器提供，
 *  hasOpenModal() 也按 dialog[open] 识别它，快捷键自动让位 */
export function PrintPreviewOverlay(props: {
  html: string
  onClose: () => void
}): React.JSX.Element {
  // Blob 地址只在挂载时生成一次：惰性初始化避免 StrictMode 双调用下重复创建又被回收的竞态
  const [url] = useState(() => createPrintPreviewUrl(props.html))
  const dialogRef = useRef<HTMLDialogElement>(null)
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const [printUnsupported, setPrintUnsupported] = useState(false)

  // 预览层卸载即回收 Blob，附图已随 HTML 内联加载完成，不再需要这个地址
  useEffect(() => () => revokePrintPreviewUrl(url), [url])

  useEffect(() => {
    const dialog = dialogRef.current
    // StrictMode 会把 effect 跑两遍：已经打开就不再重复打开
    if (dialog && !dialog.open) dialog.showModal()
  }, [])

  function handlePrint(): void {
    try {
      const win = iframeRef.current?.contentWindow
      if (!win) {
        setPrintUnsupported(true)
        return
      }
      win.print()
    } catch {
      // 个别浏览器禁止脚本唤起子框架打印：提示用户走系统菜单
      setPrintUnsupported(true)
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="print-preview-overlay"
      aria-label="打印预览"
      data-testid="print-preview-overlay"
      onClose={props.onClose}
    >
      <div className="print-preview-head">
        <strong>A4 打印预览</strong>
        <div className="print-preview-actions">
          {printUnsupported && (
            <span className="print-preview-tip">
              当前浏览器不支持在这里直接打印，请用浏览器的分享或菜单里的打印
            </span>
          )}
          <Button
            appearance="primary"
            icon={<PrinterIcon />}
            data-testid="print-preview-print"
            onClick={handlePrint}
          >
            打印 / 存为 PDF
          </Button>
          <Button
            appearance="secondary"
            icon={<XIcon />}
            onClick={() => dialogRef.current?.close()}
          >
            关闭
          </Button>
        </div>
      </div>
      <iframe ref={iframeRef} src={url} title="打印预览" className="print-preview-frame" />
    </dialog>
  )
}
