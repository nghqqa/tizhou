// Web 端 E2E 助手：校验 dist-web 产物是否新鲜、进程内起真实服务端托管 dist-web、启动无头 Chromium，
// 以及多视口断言共用的几何检查。刻意不依赖桌面 E2E 的 Electron 启动器
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import { AesGcmSecretCipher } from '../../src/main/services/secret-cipher'
import { buildBank } from '../../src/server/build-bank'
import { createWorkbenchServer, type WorkbenchServerHandle } from '../../src/server/http-server'
import { computeWebSourceHash } from '../../vite.pwa'
import { createWebVault, type WebVault } from './fixtures/vault'

export const WEB_DIST_DIR = resolve('dist-web')

/** 四个验收视口：手机、iPad 竖屏、iPad 横屏、电脑浏览器 */
export const VIEWPORTS = [
  { label: 'iPhone', width: 390, height: 844, shell: 'mobile' },
  { label: 'iPad 竖屏', width: 768, height: 1024, shell: 'mobile' },
  { label: 'iPad 横屏', width: 1180, height: 820, shell: 'desktop' },
  { label: '电脑浏览器', width: 1440, height: 900, shell: 'desktop' }
] as const

/** 测试用固定主密钥：与任何环境变量、数据目录无关 */
const testCipher = new AesGcmSecretCipher(Buffer.alloc(32, 11))

/** dist-web 必须是当前源码构建出来的。
 *  构建期 Vite 插件把源码内容哈希写进 build-info.json（见 vite.pwa.ts），这里重算一遍比对；
 *  产物缺失或过期直接带着指引失败，绝不拿旧产物当验收结果 */
export function assertWebBuildFresh(): void {
  const entry = join(WEB_DIST_DIR, 'index.html')
  const infoPath = join(WEB_DIST_DIR, 'build-info.json')
  if (!existsSync(entry) || !existsSync(infoPath)) {
    throw new Error(
      `没有找到 ${entry} 或 ${infoPath}：请先执行 npm run build:web（或直接运行 npm run test:e2e:web）`
    )
  }
  const info = JSON.parse(readFileSync(infoPath, 'utf8')) as {
    sourceHash?: string
    builtAt?: string
  }
  const current = computeWebSourceHash()
  if (info.sourceHash !== current) {
    throw new Error(
      `dist-web 比源码旧（构建于 ${info.builtAt ?? '未知时间'}）：改过 src/renderer、src/shared 或 vite 配置后要重新构建，请执行 npm run test:e2e:web 或 npm run build:web`
    )
  }
}

function findInstalledHeadlessShell(): string | undefined {
  const local = process.env.LOCALAPPDATA
  if (!local) return undefined
  const root = join(local, 'ms-playwright')
  if (!existsSync(root)) return undefined
  const newest = readdirSync(root)
    .filter((entry) => entry.startsWith('chromium_headless_shell-'))
    .map((entry) => ({ entry, version: Number(entry.slice('chromium_headless_shell-'.length)) }))
    .filter((item) => Number.isFinite(item.version))
    .sort((a, b) => b.version - a.version)[0]
  if (!newest) return undefined
  const shellDir = join(root, newest.entry)
  for (const platformDir of existsSync(shellDir) ? readdirSync(shellDir) : []) {
    if (!platformDir.startsWith('chrome-headless-shell-')) continue
    const executable = join(
      shellDir,
      platformDir,
      process.platform === 'win32' ? 'chrome-headless-shell.exe' : 'chrome-headless-shell'
    )
    if (existsSync(executable)) return executable
  }
  return undefined
}

/** 启动无头 Chromium。本机安装的 Playwright 期望的 Chromium 修订不一定装了：
 *  默认启动失败时回退到 ms-playwright 下已安装的最新 headless shell（CI 正常安装时走默认路径） */
export async function launchChromium(): Promise<Browser> {
  const override = process.env.TIZHOU_E2E_CHROMIUM
  if (override) return chromium.launch({ executablePath: override })
  try {
    return await chromium.launch()
  } catch (error) {
    const fallback = findInstalledHeadlessShell()
    if (!fallback) throw error
    console.warn(`[e2e:web] Playwright 默认的 Chromium 不可用，改用本机已安装的 ${fallback}`)
    return chromium.launch({ executablePath: fallback })
  }
}

export interface WebApp {
  origin: string
  vault: WebVault
  close: () => Promise<void>
}

/** 建题库夹具 → 构建发布产物 → 起服务端（真实业务装配，不替换任何服务）并托管 dist-web */
export async function startWebApp(): Promise<WebApp> {
  const vault = createWebVault()
  buildBank({ vaultPath: vault.root, outDir: vault.bankDir })
  const handles: WorkbenchServerHandle[] = []
  const handle = await createWorkbenchServer({
    bankDir: vault.bankDir,
    dataDir: vault.dataDir,
    port: 0,
    staticDir: WEB_DIST_DIR,
    cipher: testCipher,
    aiPolicy: { mode: 'byok', guestDailyLimit: 5, userDailyLimit: 30 },
    // 每个浏览器上下文都是一个新访客，十几个用例一分钟内就会超过默认的每分钟 10 个：测试里放开限流
    auth: { guestPerMinute: 100_000, attemptsPerMinute: 100_000 },
    log: () => {}
  })
  handles.push(handle)
  return {
    origin: handle.origin,
    vault,
    close: async () => {
      // Windows 上学习库文件的句柄释放有延迟：先关服务端，稍候再删目录，避免 SQLite 文件占用
      await Promise.all(handles.map((item) => item.close()))
      await new Promise((done) => setTimeout(done, 800))
      vault.cleanup()
    }
  }
}

export interface OpenPageOptions {
  viewport: { width: number; height: number }
  /** 手机与平板：触屏、移动端视口与 UA（触屏下 hover: none 生效） */
  touch?: boolean
  offline?: boolean
}

export async function openPage(
  browser: Browser,
  options: OpenPageOptions
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({
    viewport: options.viewport,
    isMobile: options.touch ?? false,
    hasTouch: options.touch ?? false,
    deviceScaleFactor: options.touch ? 2 : 1
  })
  const page = await context.newPage()
  page.on('pageerror', (error) => console.error(`[e2e:web] 页面异常：${error.message}`))
  return { context, page }
}

/** 打开（或切换到）某个前端路由，等页面与数据就位后再返回。
 *  HashRouter 下切 hash 不产生整页导航；懒加载的路由分包与页内数据请求完成后才量几何才准 */
export async function gotoRoute(page: Page, origin: string, route: string): Promise<void> {
  const target = route === '/' ? `${origin}/` : `${origin}/#${route}`
  await page.goto(target)
  await page.locator('.app-shell').waitFor({ timeout: 60_000 })
  // 等路由真正切过去；被重定向到别处的路由（如桌面壳下的 /me 回首页）超时忽略
  if (route !== '/') {
    await page
      .waitForFunction((hash) => window.location.hash.startsWith(hash), `#${route}`, {
        timeout: 3_000
      })
      .catch(() => {})
  }
  await page.locator('main.workspace .page, .offline-boot').first().waitFor({ timeout: 30_000 })
  // 让路由切换先提交，再等分包与页内数据的加载态（.center-state 里的 Spinner）消失；
  // 个别页面会一直转圈，超时就按现状继续
  await page.waitForTimeout(150)
  await page
    .waitForFunction(() => !document.querySelector('main.workspace .center-state'), undefined, {
      timeout: 10_000
    })
    .catch(() => {})
  await page.waitForTimeout(300)
}

export interface Geometry {
  documentOverflow: number
  workspaceOverflow: number
  sidebarVisible: boolean
  tabbarVisible: boolean
  shell: string | undefined
  scrollPaddingBottom: string
}

/** 量横向溢出与壳形态。溢出看两处：文档本身，以及真正在滚动的工作区（main.workspace） */
export async function readGeometry(page: Page): Promise<Geometry> {
  return page.evaluate(() => {
    const workspace = document.querySelector('main.workspace')
    const doc = document.documentElement
    const visible = (selector: string): boolean => {
      const element = document.querySelector(selector)
      return (
        element !== null &&
        getComputedStyle(element).display !== 'none' &&
        element.getClientRects().length > 0
      )
    }
    return {
      documentOverflow: doc.scrollWidth - doc.clientWidth,
      workspaceOverflow: workspace !== null ? workspace.scrollWidth - workspace.clientWidth : 0,
      sidebarVisible: visible('aside.sidebar'),
      tabbarVisible: visible('nav.tabbar'),
      shell: doc.dataset.shell,
      scrollPaddingBottom: workspace !== null ? getComputedStyle(workspace).scrollPaddingBottom : ''
    }
  })
}

/** 断言页面没有横向滚动溢出（scrollWidth <= clientWidth），返回量到的几何信息 */
export async function expectNoHorizontalOverflow(page: Page, label: string): Promise<Geometry> {
  const geometry = await readGeometry(page)
  if (geometry.documentOverflow > 0 || geometry.workspaceOverflow > 0) {
    // 溢出时找出最靠右的元素，方便定位是谁撑破了页面
    const culprits = await page.evaluate(() => {
      const limit = document.documentElement.clientWidth
      return [...document.querySelectorAll('body *')]
        .map((element) => ({
          tag: element.tagName.toLowerCase(),
          className: typeof element.className === 'string' ? element.className : '',
          right: Math.round(element.getBoundingClientRect().right)
        }))
        .filter((item) => item.right > limit + 1)
        .sort((a, b) => b.right - a.right)
        .slice(0, 5)
        .map((item) => `${item.tag}.${item.className.split(' ').join('.')} right=${item.right}`)
    })
    throw new Error(
      `${label} 出现横向溢出：documentOverflow=${geometry.documentOverflow}，workspaceOverflow=${geometry.workspaceOverflow}；最靠右的元素：${culprits.join(' | ')}`
    )
  }
  return geometry
}

/** 失败现场转储：截图 + 页面 HTML 写入 e2e-artifacts/web/；内部捕获异常不影响调用方 */
export async function dumpWebArtifacts(page: Page, name: string): Promise<void> {
  try {
    const safe = name.replace(/[\\/:*?"<>|]/g, '_')
    const dir = join('e2e-artifacts', 'web')
    mkdirSync(dir, { recursive: true })
    await page.screenshot({ path: join(dir, `${safe}.png`), fullPage: true })
    writeFileSync(join(dir, `${safe}.html`), await page.content(), 'utf8')
  } catch {
    /* 转储失败不影响原始结果 */
  }
}

/** 截一张整屏图到 e2e-artifacts/web/，供人工核对移动端观感 */
export async function capture(page: Page, name: string): Promise<void> {
  const dir = join('e2e-artifacts', 'web')
  mkdirSync(dir, { recursive: true })
  await page.screenshot({ path: join(dir, `${name}.png`), fullPage: false })
}
