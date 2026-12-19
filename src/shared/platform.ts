/** 多端运行目标：Electron 桌面端、浏览器网页端（Web / PWA）、Capacitor 原生 App 端 */
export type PlatformTarget = 'desktop' | 'web' | 'capacitor'

/** 题库图片等附件的取用方式：
 *  - ipc-data-url：经 RPC（vault.asset）读成 data URL，对应桌面端本地目录
 *  - http-url：直接拼接服务端 HTTP 地址（/api/assets），可被浏览器缓存 */
export type AssetUrlMode = 'ipc-data-url' | 'http-url'

/** 各端能力标记：渲染层只依据这组布尔值决定功能显隐与取图方式，不直接判断运行环境 */
export interface PlatformCapabilities {
  target: PlatformTarget
  /** 选择/切换本地 Markdown 目录、重建索引、快照回滚，以及就地勘误写回源 Markdown 文件 */
  localVault: boolean
  /** 本地 Python MarkItDown / OCR 知识工坊 */
  knowledgeBuilder: boolean
  /** Obsidian 联动与备份 */
  obsidian: boolean
  /** Electron 应用内自动更新 */
  autoUpdate: boolean
  /** 移动端（Capacitor）版本检查与系统浏览器下载 APK */
  mobileUpdate: boolean
  /** Capacitor 原生系统分享面板（关闭时走浏览器下载/打印或桌面对话框） */
  nativeShare: boolean
  /** 答题触觉震动反馈开关（手机浏览器与 Capacitor 原生 App 默认开启，桌面端关闭） */
  haptics: boolean
  /** F11 系统全屏切换 */
  nativeFullscreen: boolean
  /** 界面缩放由桌面主进程应用到窗口（网页端缩放是浏览器原生能力，不提供该设置项） */
  nativeUiScale: boolean
  /** 系统原生存盘/选目录对话框（关闭时导出改走浏览器下载或打印视图） */
  localFileDialog: boolean
  /** 账号登录、恢复码、多端云同步 */
  accountSync: boolean
  /** 弱网/断网离线题包 */
  offlinePacks: boolean
  assetUrlMode: AssetUrlMode
}

/** 网页端与 App 端共用服务端，能力一致，仅运行目标不同 */
const SERVER_CLIENT_CAPABILITIES: Omit<PlatformCapabilities, 'target'> = {
  localVault: false,
  knowledgeBuilder: false,
  obsidian: false,
  autoUpdate: false,
  mobileUpdate: false,
  nativeShare: false,
  haptics: true,
  nativeFullscreen: false,
  nativeUiScale: false,
  localFileDialog: false,
  accountSync: true,
  offlinePacks: true,
  assetUrlMode: 'http-url'
}

/** 各端默认能力。每次返回新对象，调用方可按需覆盖（如后续原生桥接补齐的能力） */
export function getDefaultCapabilities(target: PlatformTarget): PlatformCapabilities {
  switch (target) {
    case 'desktop':
      return {
        target,
        localVault: true,
        knowledgeBuilder: true,
        obsidian: true,
        autoUpdate: true,
        mobileUpdate: false,
        nativeShare: false,
        haptics: false,
        nativeFullscreen: true,
        nativeUiScale: true,
        localFileDialog: true,
        accountSync: false,
        offlinePacks: false,
        assetUrlMode: 'ipc-data-url'
      }
    case 'web':
      return { ...SERVER_CLIENT_CAPABILITIES, target }
    case 'capacitor':
      return { ...SERVER_CLIENT_CAPABILITIES, target, mobileUpdate: true, nativeShare: true }
    default:
      throw new Error(`未知的平台目标：${String(target)}`)
  }
}
