import type { QuestionLibraryExportParams, QuestionLibraryItem } from '@shared/contracts'
import {
  libraryExportFileName,
  renderQuestionLibraryHtml,
  renderQuestionLibraryMarkdown,
  renderQuestionLibraryPdfHtml
} from '@shared/library-export'
import type { PlatformCapabilities } from '@shared/platform'
import { invoke } from '../api'
import { shareTextFile, type ShareTextFileResult } from '../platform/capacitor-bridge'
import { getTransport } from '../transport'
import { withoutAssetUrlOverride } from '../transport/http-transport'

/** 网页端题单导出的三种结果：文件已下载、打印视图已打开、打印窗口被浏览器拦截 */
export type WebLibraryExportResult =
  { kind: 'downloaded'; fileName: string } | { kind: 'print-view' } | { kind: 'print-blocked' }

/** 导出通道决策：
 *  - 桌面端有原生存盘对话框：走主进程 RPC 直接写文件；
 *  - Capacitor 原生 App 端：写 Cache 后调起系统分享面板；
 *  - 网页端：走浏览器下载或打印视图。抽成纯函数便于单测覆盖三端差异 */
export function libraryExportChannel(
  capabilities: Pick<PlatformCapabilities, 'localFileDialog' | 'nativeShare'>
): 'desktop-rpc' | 'capacitor-share' | 'web-browser' {
  if (capabilities.localFileDialog) return 'desktop-rpc'
  if (capabilities.nativeShare) return 'capacitor-share'
  return 'web-browser'
}

/** 网页端各格式的导出产物：md / html 是浏览器下载，pdf 是新窗口打印视图，
 *  由用户在打印对话框里选择「另存为 PDF」落盘（浏览器没有 printToPDF 这类原生命令） */
export function webExportOutcomeKind(
  format: QuestionLibraryExportParams['format']
): 'download' | 'print-view' {
  return format === 'pdf' ? 'print-view' : 'download'
}

/** 把传输层给的相对地址（如 /api/assets?...）按 base 补成绝对地址。
 *  导出的 HTML 常被下载后从 file:// 打开，相对地址会指到本机文件系统导致附图全部失效，
 *  因此导出前必须先补全。base 为空或非法时无法解析，原样返回即可：
 *  共享导出层会按「非 data:/http(s) 地址」退回附图占位，不会把坏地址写进 src */
export function toAbsoluteHttpUrl(path: string, base: string): string {
  try {
    return new URL(path, base).toString()
  } catch {
    return path
  }
}

/** 浏览器下载文本文件：Blob + 临时 <a download> 触发保存，点击后延迟回收 URL，
 *  避免个别浏览器在下载尚未启动时就因 URL 失效而中断 */
export function downloadTextFile(
  fileName: string,
  content: string,
  mimeType = 'text/markdown;charset=utf-8'
): void {
  const blob = new Blob([content], { type: mimeType })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = fileName
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

/** 把 HTML 写成 Blob 供页内 iframe 预览：打印弹窗被浏览器拦截时的兜底通道。
 *  地址用完必须调 revokePrintPreviewUrl 回收，否则 Blob 一直占着内存 */
export function createPrintPreviewUrl(html: string): string {
  return URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' }))
}

export function revokePrintPreviewUrl(url: string): void {
  URL.revokeObjectURL(url)
}

/** 打印视图就绪的轮询间隔与上限：文档 complete 且附图全部加载完才唤起打印 */
const PRINT_READY_POLL_MS = 80
const PRINT_READY_TIMEOUT_MS = 20_000
/** Blob 地址的保留时长：附图要从这个地址加载，打印视图关闭前不能回收 */
const PRINT_URL_TTL_MS = 10 * 60_000

/** 把 HTML 写成 Blob URL 并开新窗口作为打印视图，文档（含附图）加载完成后自动唤起打印对话框。
 *  返回 false 表示被弹窗拦截。
 *  就绪检测由本页面轮询完成，原因有两点（都在真实浏览器里实测过）：
 *  1. 离开初始空白文档的跨文档导航会换一个新的 Window 对象，导航前挂在窗口上的 onload 监听不会保留；
 *  2. 在 window.open('') 得到的空白窗口里用 document.write 写内容不构成一次导航，
 *     弹窗里的图片等资源根本不开始加载。导航到 Blob 地址则是一次正常加载。 */
export function openPrintView(html: string, preopenedWindow?: Window | null): boolean {
  // 必须在用户点击的调用栈里同步打开窗口，才能通过浏览器的弹窗拦截
  const printWindow = preopenedWindow !== undefined ? preopenedWindow : window.open('', '_blank')
  if (!printWindow) return false
  const url = URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' }))
  let revoked = false
  const revokeNow = (): void => {
    if (revoked) return
    revoked = true
    URL.revokeObjectURL(url)
  }
  const deadline = Date.now() + PRINT_READY_TIMEOUT_MS
  const fallbackTimer = window.setTimeout(revokeNow, PRINT_URL_TTL_MS)
  const timer = window.setInterval(() => {
    if (printWindow.closed) {
      window.clearInterval(timer)
      window.clearTimeout(fallbackTimer)
      revokeNow()
      return
    }
    if (Date.now() > deadline) {
      window.clearInterval(timer)
      return
    }
    let printDocument: Document
    try {
      printDocument = printWindow.document
    } catch {
      window.clearInterval(timer)
      return
    }
    if (!printWindow.location.href.startsWith('blob:')) return
    if (printDocument.readyState !== 'complete') return
    if (Array.from(printDocument.images).some((image) => !image.complete)) return
    window.clearInterval(timer)
    try {
      printWindow.focus()
      printWindow.print()
    } catch {
      // 个别浏览器禁止脚本唤起打印时静默降级：用户仍可手动 Ctrl+P
    }
  }, PRINT_READY_POLL_MS)
  printWindow.location.href = url
  return true
}

/** 导出 HTML 里的附图地址解析器：传输层给的是相对地址，这里绕过离线 blob: 临时覆盖并统一补成绝对地址。
 *  返回 null 表示该题没有可用的图片地址，共享导出层会退回「附图」占位 */
function resolveExportAssetUrl(sourceFilePath: string, assetPath: string): string | null {
  if (!sourceFilePath || !assetPath) return null
  const relative = withoutAssetUrlOverride(() =>
    getTransport().resolveAssetUrl(sourceFilePath, assetPath)
  )
  return toAbsoluteHttpUrl(relative, window.location.href)
}

/** 网页端题单导出：数据取自白名单内的 questions.library（limit 放宽到 500），
 *  在浏览器侧渲染内容并触发下载或打印视图，不依赖桌面专属的写盘 RPC。
 *  onBlocked：打印弹窗被浏览器拦截时的回调（拿到已生成的 HTML，供页内打印预览复用） */
export async function exportQuestionLibraryOnWeb(
  params: QuestionLibraryExportParams,
  onBlocked?: (html: string) => void
): Promise<WebLibraryExportResult> {
  // PDF 打印窗口必须在用户点击的同步调用栈里预先打开，避免 await 数据拉取后被浏览器弹窗策略拦截
  const isPrint = webExportOutcomeKind(params.format) === 'print-view'
  const preopened = isPrint ? window.open('', '_blank') : undefined
  let items: QuestionLibraryItem[]
  try {
    items = await invoke<QuestionLibraryItem[]>({
      method: 'questions.library',
      params: {
        tab: params.tab,
        category: params.category,
        wrongCause: params.wrongCause,
        query: params.query,
        minWrongCount: params.minWrongCount,
        limit: 500
      }
    })
  } catch (error) {
    preopened?.close()
    throw error
  }
  // 与桌面端口径一致：空结果不产出文件，直接报错提示
  if (!items.length) {
    preopened?.close()
    throw new Error('当前筛选下没有可导出的题目')
  }
  if (isPrint) {
    const html = renderQuestionLibraryPdfHtml(items, params, {
      resolveAssetUrl: resolveExportAssetUrl
    })
    const opened = openPrintView(html, preopened)
    if (!opened) onBlocked?.(html)
    return opened ? { kind: 'print-view' } : { kind: 'print-blocked' }
  }
  const fileName = libraryExportFileName(params)
  if (params.format === 'html') {
    downloadTextFile(
      fileName,
      renderQuestionLibraryHtml(items, params, new Date(), resolveExportAssetUrl),
      'text/html;charset=utf-8'
    )
  } else {
    downloadTextFile(fileName, renderQuestionLibraryMarkdown(items, params))
  }
  return { kind: 'downloaded', fileName }
}

/** Capacitor 原生 App 端题单导出：渲染 Markdown / HTML / A4 排版打印页后写入 Cache 并拉起系统分享面板 */
export async function exportQuestionLibraryOnCapacitor(
  params: QuestionLibraryExportParams
): Promise<ShareTextFileResult> {
  const items = await invoke<QuestionLibraryItem[]>({
    method: 'questions.library',
    params: {
      tab: params.tab,
      category: params.category,
      wrongCause: params.wrongCause,
      query: params.query,
      minWrongCount: params.minWrongCount,
      limit: 500
    }
  })
  if (!items.length) {
    throw new Error('当前筛选下没有可导出的题目')
  }
  const rawName = libraryExportFileName(params)
  let fileName = rawName
  let content: string
  if (params.format === 'pdf') {
    // 移动端 WebView 无 printToPDF 命令：导出为 A4 排版 HTML，可直接发给微信 / GoodNotes / 浏览器打印
    fileName = rawName.replace(/\.pdf$/i, '-a4.html')
    content = renderQuestionLibraryPdfHtml(items, params, {
      resolveAssetUrl: resolveExportAssetUrl
    })
  } else if (params.format === 'html') {
    content = renderQuestionLibraryHtml(items, params, new Date(), resolveExportAssetUrl)
  } else {
    content = renderQuestionLibraryMarkdown(items, params)
  }
  return shareTextFile({
    fileName,
    content,
    title: '题舟题单导出'
  })
}
