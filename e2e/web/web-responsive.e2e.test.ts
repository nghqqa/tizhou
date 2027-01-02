// Web 端多视口 E2E：无头 Chromium 直连进程内起的真实服务端（夹具题库 + dist-web 产物）。
// 覆盖四件事：
//   1. 四个验收视口逐路由无横向溢出，<900px 显示底部 Tab 而不显示侧栏、≥900px 反之
//   2. 手机全流程：工作台 → 刷题作答 → 看解析 → 题卡 → 错题复习 → 我的 → 账号 → 模考 → 申论 → AI 助教
//   3. 触屏细节：快捷键提示隐藏、长按选项划除、iPad 竖屏的长材料面板
//   4. PWA：Service Worker 注册、/api 不入缓存、断网重载后离线题包可打开且带图题目能出图
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Browser, BrowserContext, Page } from 'playwright'
import {
  assertWebBuildFresh,
  capture,
  dumpWebArtifacts,
  expectNoHorizontalOverflow,
  gotoRoute,
  launchChromium,
  openPage,
  startWebApp,
  VIEWPORTS,
  type OpenPageOptions,
  type WebApp
} from './helpers'

let browser: Browser
let app: WebApp

beforeAll(async () => {
  assertWebBuildFresh()
  app = await startWebApp()
  browser = await launchChromium()
})

afterAll(async () => {
  await browser?.close()
  await app?.close()
})

interface Session {
  /** 用例里开的每个浏览器上下文（各自是独立的访客身份，互不影响） */
  open: (options: OpenPageOptions) => Promise<{ context: BrowserContext; page: Page }>
}

/** 用例包装：自己开上下文、收尾关闭；失败时在页面还开着的时候转储成截图 + HTML */
function itWeb(name: string, fn: (session: Session) => Promise<void>, timeout = 180_000): void {
  it(
    name,
    async ({ task }) => {
      const opened: Array<{ context: BrowserContext; page: Page }> = []
      try {
        await fn({
          open: async (options) => {
            const session = await openPage(browser, options)
            opened.push(session)
            return session
          }
        })
      } catch (error) {
        for (const item of opened) await dumpWebArtifacts(item.page, task.name)
        throw error
      } finally {
        await Promise.all(opened.map((item) => item.context.close()))
      }
    },
    timeout
  )
}

const PHONE: OpenPageOptions = { viewport: { width: 390, height: 844 }, touch: true }
const PAD_PORTRAIT: OpenPageOptions = { viewport: { width: 768, height: 1024 }, touch: true }
const DESKTOP: OpenPageOptions = { viewport: { width: 1280, height: 800 } }

/** 一组稳定的题：文字题答案都是 A，点 B 就是稳定的「答错」 */
const YANYU_PRACTICE = `/practice?mode=random&count=3&category=${encodeURIComponent('言语理解')}`

/** 做题态：移动壳隐藏底部 Tab 栏与侧栏，把整屏空间还给题干与选项 */
function expectAnsweringShell(geometry: {
  shell: string | undefined
  sidebarVisible: boolean
  tabbarVisible: boolean
}): void {
  if (geometry.shell === 'mobile') {
    expect(geometry.tabbarVisible).toBe(false)
    expect(geometry.sidebarVisible).toBe(false)
  } else {
    expect(geometry.shell).toBe('desktop')
    expect(geometry.sidebarVisible).toBe(true)
    expect(geometry.tabbarVisible).toBe(false)
  }
}
/** 侧栏与底部 Tab 二选一，与 <html data-shell> 一致 */
function expectShell(geometry: {
  shell: string | undefined
  sidebarVisible: boolean
  tabbarVisible: boolean
}): void {
  if (geometry.shell === 'mobile') {
    expect(geometry.tabbarVisible).toBe(true)
    expect(geometry.sidebarVisible).toBe(false)
  } else {
    expect(geometry.shell).toBe('desktop')
    expect(geometry.sidebarVisible).toBe(true)
    expect(geometry.tabbarVisible).toBe(false)
  }
}

const ROUTES = [
  '/practice',
  '/review',
  '/exam',
  '/settings',
  '/reports',
  '/diagnosis',
  '/patterns',
  '/knowledge/xingce',
  '/thinking/xingce',
  '/shenlun-solution',
  '/ai',
  '/model-settings',
  '/account'
] as const

/** 进入刷题并生成训练，等到第一题的选项出现 */
async function startPractice(page: Page, route: string): Promise<void> {
  await gotoRoute(page, app.origin, route)
  await page.getByRole('button', { name: '生成训练' }).click()
  await page.getByTestId('option-B').waitFor({ timeout: 30_000 })
}

describe.each(VIEWPORTS)('$label $width×$height', (viewport) => {
  const options: OpenPageOptions = {
    viewport: { width: viewport.width, height: viewport.height },
    touch: viewport.shell === 'mobile'
  }

  itWeb('工作台无横向溢出，壳形态符合断点', async ({ open }) => {
    const { page } = await open(options)
    await gotoRoute(page, app.origin, '/')
    await page.locator('.today-task').waitFor()
    await page.getByTestId('dashboard-account-entry').waitFor()
    if (viewport.shell === 'desktop') {
      await page.getByTestId('sidebar-account-entry').waitFor()
    }
    const geometry = await expectNoHorizontalOverflow(page, '工作台')
    expect(geometry.shell).toBe(viewport.shell)
    expectShell(geometry)
    await capture(page, `dashboard-${viewport.width}x${viewport.height}`)
  })

  itWeb('关键路由逐页无横向溢出，「我的」只在移动壳可达', async ({ open }) => {
    const { page } = await open(options)
    for (const route of ROUTES) {
      await gotoRoute(page, app.origin, route)
      expectShell(await expectNoHorizontalOverflow(page, route))
    }
    await gotoRoute(page, app.origin, '/me')
    if (viewport.shell === 'mobile') {
      await page.getByTestId('me-page').waitFor()
      await expectNoHorizontalOverflow(page, '/me')
      await capture(page, `me-${viewport.width}x${viewport.height}`)
    } else {
      // 侧栏形态下所有入口都在侧栏里，深链 /me 回首页
      await page.locator('.today-task').waitFor()
      expect(page.url()).toMatch(/\/(#\/)?$/)
    }
  })
})

describe('手机全流程（390×844，触屏）', () => {
  itWeb('工作台 → 刷题作答 → 解析 → 题卡 → 错题复习 → 我的 → 账号', async ({ open }) => {
    const { page } = await open(PHONE)

    // 1. 工作台：主训练按钮整行铺满、够手指点
    await gotoRoute(page, app.origin, '/')
    const primary = page.locator('.today-task-actions .fui-Button').first()
    await primary.waitFor()
    const primaryBox = await primary.boundingBox()
    expect(primaryBox).not.toBeNull()
    expect(primaryBox!.width).toBeGreaterThan(300)
    expect(primaryBox!.height).toBeGreaterThanOrEqual(44)
    expectShell(await expectNoHorizontalOverflow(page, '工作台'))

    // 2. 底部 Tab 切到刷题：先是训练配置
    await page.getByTestId('tab-practice').click()
    await page.getByText('训练配置').waitFor()
    expect(page.url()).toContain('/practice')
    await startPractice(page, YANYU_PRACTICE)

    // 3. 做题态：顶部收敛为单行吸顶栏，大页头与底部 Tab 让位，短选择题首屏能看全题干与选项
    const topbar = page.getByTestId('q-topbar')
    await topbar.waitFor()
    expect((await topbar.boundingBox())!.height).toBeLessThanOrEqual(58)
    expect(await page.locator('.page > .page-header').isVisible()).toBe(false)
    expectAnsweringShell(await expectNoHorizontalOverflow(page, '刷题作答页（作答前）'))
    await capture(page, 'phone-practice-question')

    // 点开「Aa」更多面板：阅读排版与开关收纳于此，荧光笔色点保持正圆不拉成竖胶囊
    await page.getByTestId('trainer-more').click()
    const moreSheet = page.getByTestId('trainer-more-sheet')
    await moreSheet.waitFor({ state: 'visible' })
    const dotBox = await moreSheet.locator('.essay-hl-dot').first().boundingBox()
    expect(dotBox).not.toBeNull()
    expect(Math.abs(dotBox!.width - dotBox!.height)).toBeLessThanOrEqual(2)
    expect(dotBox!.width).toBeLessThanOrEqual(28)
    await moreSheet.getByRole('button', { name: '关闭' }).click()
    await moreSheet.waitFor({ state: 'hidden' })

    // 作答（点 B 即答错）→ 提交 → 看解析
    const optionBox = await page.getByTestId('option-B').boundingBox()
    expect(optionBox!.height).toBeGreaterThanOrEqual(44)
    await page.getByTestId('option-B').click()
    await page.getByTestId('trainer-primary').click()
    await page.locator('.answer-panel').getByText('回答错误').waitFor()
    expectAnsweringShell(await expectNoHorizontalOverflow(page, '刷题作答页'))
    await capture(page, 'phone-practice-explanation')

    // 4. 题卡抽屉：三个题号，能关
    await page.getByTestId('trainer-sheet').click()
    const sheet = page.getByTestId('question-sheet')
    await sheet.waitFor({ state: 'visible' })
    expect(await sheet.locator('.question-number').count()).toBe(3)
    // 等抽屉的进场上滑动画走完再截图
    await page.waitForTimeout(400)
    await capture(page, 'phone-question-sheet')
    await sheet.getByRole('button', { name: '关闭' }).click()
    await sheet.waitFor({ state: 'hidden' })

    // 5. 下一题 → 顶部题号更新为 2 / 3，然后点左上角返回退出做题态，底部 5 Tab 栏恢复
    await page.getByTestId('trainer-primary').click()
    await topbar.getByText('2 / 3').waitFor()
    await page.getByTestId('q-back').click()
    await page
      .getByText(/训练配置|发现未完成训练/)
      .first()
      .waitFor()
    expectShell(await expectNoHorizontalOverflow(page, '返回训练配置后'))

    // 6. 错题 Tab：错题本里有刚答错的题，A4 打印入口够手指点
    await page.getByTestId('tab-review').click()
    await page.getByRole('tab', { name: '错题本' }).click()
    await page.getByText('共找到 1 道题目').waitFor()
    await page
      .getByText(/E2E 言语题 \d/)
      .first()
      .waitFor()
    const exportButton = page.getByTestId('wrong-export-a4')
    await exportButton.waitFor()
    expect((await exportButton.boundingBox())!.height).toBeGreaterThanOrEqual(44)
    expectShell(await expectNoHorizontalOverflow(page, '错题本'))
    await capture(page, 'phone-wrong-book')

    // 打印弹窗被浏览器拦截时（iOS 主屏幕应用里常见）：回退为页内的 A4 打印预览层，仍能打印与关闭
    await page.evaluate(() => {
      window.open = () => null
    })
    await exportButton.click()
    const preview = page.getByTestId('print-preview-overlay')
    await preview.waitFor({ state: 'visible' })
    await page.getByTestId('print-preview-print').waitFor()
    expect(await preview.getAttribute('open')).not.toBeNull()
    await capture(page, 'phone-print-preview')
    await preview.getByRole('button', { name: '关闭' }).click()
    await preview.waitFor({ state: 'hidden' })

    // 7. 我的：身份卡、离线题包与有内容的分组入口都在，0 文档分类自动隐藏
    await page.getByTestId('tab-me').click()
    await page.getByTestId('me-page').waitFor()
    for (const name of [
      '申论作答',
      '申论知识',
      'AI 助教',
      'AI 变式训练',
      '学习报告',
      '能力诊断',
      '模型设置',
      '应用设置'
    ]) {
      await page.getByRole('link', { name, exact: true }).waitFor()
    }
    for (const hiddenName of ['行测知识', '行测方法', '申论方法', '规律中心']) {
      expect(await page.getByRole('link', { name: hiddenName, exact: true }).count()).toBe(0)
    }
    await page.getByTestId('me-account').waitFor()
    await page.getByTestId('me-offline-packs').waitFor()
    expectShell(await expectNoHorizontalOverflow(page, '/me'))
    await capture(page, 'phone-me')

    // 8. 账号与云同步：访客的登录表单里密码框与邮箱框等宽
    await page.getByTestId('me-account').click()
    await page.getByRole('heading', { name: '账号与云同步' }).waitFor()
    const inputWidths = await page.evaluate(() => {
      const width = (selector: string): number => {
        const root = document.querySelector(selector)?.closest('.fui-Input')
        return root ? root.getBoundingClientRect().width : 0
      }
      return { email: width('#account-signin-email'), password: width('#account-signin-password') }
    })
    expect(Math.abs(inputWidths.email - inputWidths.password)).toBeLessThan(1)
    expectShell(await expectNoHorizontalOverflow(page, '/account'))
    await capture(page, 'phone-account')
  })

  itWeb('模考作答页紧凑不溢出，题卡抽屉可用', async ({ open }) => {
    const { page } = await open(PHONE)
    await gotoRoute(page, app.origin, '/exam')
    await page.getByLabel('题目数量').fill('8')
    await page.getByRole('button', { name: '创建并开始' }).click()
    await page.waitForURL(/\/exam\/run/, { timeout: 15_000 })
    await page.getByTestId('exam-actionbar').waitFor()
    await page.getByTestId('exam-topbar').waitFor()
    await page
      .locator('[data-testid="exam-option-A"], .essay-editor')
      .first()
      .waitFor({ timeout: 30_000 })
    expectAnsweringShell(await expectNoHorizontalOverflow(page, '模考作答页'))
    await capture(page, 'phone-exam-run')

    // 「Aa」更多面板首位有交卷按钮
    await page.getByTestId('exam-more').click()
    const moreSheet = page.getByTestId('exam-more-sheet')
    await moreSheet.waitFor({ state: 'visible' })
    await moreSheet.getByTestId('exam-submit-more').waitFor()
    await moreSheet.getByRole('button', { name: '关闭' }).click()
    await moreSheet.waitFor({ state: 'hidden' })

    await page.getByTestId('exam-sheet-open').click()
    const sheet = page.getByTestId('exam-sheet')
    await sheet.waitFor({ state: 'visible' })
    expect(await sheet.locator('.question-number').count()).toBeGreaterThanOrEqual(1)
    await sheet.getByTestId('exam-submit').waitFor()
    await sheet.getByRole('button', { name: '关闭' }).click()
    await sheet.waitFor({ state: 'hidden' })

    await page.getByTestId('exam-next').click()
    await page
      .locator('[data-testid="exam-option-A"], .essay-editor')
      .first()
      .waitFor({ timeout: 15_000 })
    expectAnsweringShell(await expectNoHorizontalOverflow(page, '模考作答页（下一题后）'))
  })

  itWeb('申论作答页不溢出', async ({ open }) => {
    const { page } = await open(PHONE)
    await gotoRoute(page, app.origin, '/shenlun-solution')
    await page.locator('.page-solution').waitFor()
    await page.locator('.essay-editor, .shenlun-sheet').first().waitFor({ timeout: 30_000 })
    expect(await page.getByRole('button', { name: /隐藏残缺/ }).getAttribute('aria-pressed')).toBe(
      'true'
    )
    // 申论页的勾画颜色点也保持正圆，不被 44px 规则拉成竖胶囊
    const dot = page.locator('.essay-hl-dot').first()
    if (await dot.isVisible()) {
      const box = await dot.boundingBox()
      expect(box).not.toBeNull()
      expect(Math.abs(box!.width - box!.height)).toBeLessThanOrEqual(2)
    }
    expectShell(await expectNoHorizontalOverflow(page, '/shenlun-solution'))
    await capture(page, 'phone-shenlun')
  })

  itWeb('AI 助教：会话抽屉、发送按钮尺寸、回车换行不发送、无溢出', async ({ open }) => {
    const { page } = await open(PHONE)
    // 没配模型时 AI 页只是空态：先存一个自带的 Key 让聊天界面渲染出来（用例里不会真的调用模型）
    await gotoRoute(page, app.origin, '/model-settings')
    await page.getByPlaceholder('输入完整 API Key').fill('e2e-not-a-real-key')
    await page.getByRole('button', { name: '保存配置' }).click()
    await page.getByText('配置已保存').waitFor({ timeout: 15_000 })

    await gotoRoute(page, app.origin, '/ai')
    await page.locator('.ai-chat-layout').waitFor()
    expectShell(await expectNoHorizontalOverflow(page, '/ai'))
    await capture(page, 'phone-ai')

    const openButton = page.getByTestId('ai-conversations-open')
    expect((await openButton.boundingBox())!.height).toBeGreaterThanOrEqual(44)
    await openButton.click()
    const sheet = page.getByTestId('ai-conversations-sheet')
    await sheet.waitFor({ state: 'visible' })
    await sheet.getByRole('button', { name: '关闭' }).click()
    await sheet.waitFor({ state: 'hidden' })

    const sendButton = page.getByTestId('ai-send')
    expect((await sendButton.boundingBox())!.height).toBeGreaterThanOrEqual(44)

    // 手机上回车换行、不发送：两行文字留在输入框里，没有发出任何消息
    const composer = page.locator('.chat-compose textarea')
    const fontSize = await composer.evaluate((element) => getComputedStyle(element).fontSize)
    expect(parseFloat(fontSize)).toBeGreaterThanOrEqual(16)
    await composer.fill('第一行')
    await composer.press('End')
    await composer.press('Enter')
    await composer.type('第二行')
    expect(await composer.inputValue()).toBe('第一行\n第二行')
    expect(await page.locator('.chat-message.user').count()).toBe(0)
  })
})

describe('触屏细节', () => {
  itWeb('快捷键提示隐藏，长按选项出现划除态且不触发选中', async ({ open }) => {
    const { page } = await open(PHONE)
    await startPractice(page, YANYU_PRACTICE)
    expect(await page.locator('.shortcut-hint').isVisible()).toBe(false)

    const option = page.getByTestId('option-C')
    await option.dispatchEvent('pointerdown', {
      pointerType: 'touch',
      pointerId: 1,
      isPrimary: true,
      bubbles: true,
      clientX: 20,
      clientY: 20
    })
    await page.waitForTimeout(650)
    await option.dispatchEvent('pointerup', { pointerType: 'touch', pointerId: 1, bubbles: true })
    await expect
      .poll(async () => (await option.getAttribute('class')) ?? '', { timeout: 3_000 })
      .toContain('is-eliminated')
    // 划除不等于选中
    expect(await option.getAttribute('class')).not.toContain('selected')
    expectAnsweringShell(await expectNoHorizontalOverflow(page, '刷题作答页（触屏）'))
  })

  itWeb('iPad 竖屏：长材料走吸顶面板，题卡抽屉可用', async ({ open }) => {
    const { page } = await open(PAD_PORTRAIT)
    await startPractice(
      page,
      `/practice?mode=random&count=2&category=${encodeURIComponent('资料分析')}`
    )
    const toggle = page.getByTestId('material-sheet-toggle')
    await toggle.waitFor()
    // 面板默认收起：题干不会被长材料推远
    expect(await page.locator('.material-sheet-panel').count()).toBe(0)
    await toggle.click()
    const panel = page.locator('.material-sheet-panel')
    await panel.waitFor()
    await panel.getByText('地区生产总值').first().waitFor()
    expectAnsweringShell(await expectNoHorizontalOverflow(page, '资料分析（材料展开）'))
    await capture(page, 'ipad-material-open')
    await toggle.click()
    await panel.waitFor({ state: 'detached' })

    await page.getByTestId('trainer-sheet').click()
    const sheet = page.getByTestId('question-sheet')
    await sheet.waitFor({ state: 'visible' })
    expect(await sheet.locator('.question-number').count()).toBe(2)
    await sheet.getByRole('button', { name: '关闭' }).click()
    await sheet.waitFor({ state: 'hidden' })
  })
})

describe('PWA', () => {
  itWeb(
    'Service Worker 注册、/api 不入缓存、断网重载后离线题包可打开且带图题目出图',
    async ({ open }) => {
      const { context, page } = await open(DESKTOP)
      await gotoRoute(page, app.origin, '/')
      // SW 在 load 之后注册，预缓存完成后接管当前页面
      await page.waitForFunction(() => Boolean(navigator.serviceWorker?.controller), undefined, {
        timeout: 60_000
      })

      // 在线时下载一个带图的离线题包（判断推理只有一道带图题，所以题包里必然是它）
      await gotoRoute(page, app.origin, '/account?section=offline')
      await page.locator('.account-form select').nth(1).selectOption('判断推理')
      await page.getByRole('button', { name: '下载题包' }).click()
      await page.getByText(/已缓存 \d+ 题/).waitFor({ timeout: 30_000 })

      // 缓存里不能有任何接口响应
      const cachedUrls = await page.evaluate(async () => {
        const urls: string[] = []
        for (const key of await caches.keys()) {
          const cache = await caches.open(key)
          for (const request of await cache.keys()) urls.push(request.url)
        }
        return urls
      })
      expect(cachedUrls.some((url) => /\/api\//.test(url))).toBe(false)
      expect(cachedUrls.some((url) => /\/index\.html$|\/$/.test(url))).toBe(true)

      // 断网重载：文档由 SW 的缓存回退提供，应用进离线启动屏（没有工作台数据时主题跟随系统，这里是浅色）
      await context.setOffline(true)
      await page.reload()
      await page.getByTestId('offline-boot').waitFor({ timeout: 30_000 })
      expect(await page.evaluate(() => navigator.onLine)).toBe(false)
      expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('light')

      await page.getByRole('button', { name: '开始练习' }).click()
      const practice = page.getByTestId('offline-practice')
      await practice.waitFor()
      // 带图题目的图片走本机缓存的 blob: 地址，并且真的解码出来了。
      // 这道题题干两张图（其中一张文件名是「图 2.png」）加选项配图一张，共三张都要出得来
      const images = await practice
        .locator('.question-stem img, .option-button img')
        .evaluateAll((elements) =>
          elements.map((image) => {
            const element = image as HTMLImageElement
            return {
              src: element.getAttribute('src') ?? '',
              loaded: element.complete && element.naturalWidth > 0
            }
          })
        )
      expect(images.length).toBeGreaterThanOrEqual(3)
      expect(images.every((image) => image.src.startsWith('blob:'))).toBe(true)
      expect(images.every((image) => image.loaded)).toBe(true)
      expect(await practice.getByText('图片不可用').count()).toBe(0)
      await capture(page, 'offline-practice')

      await page.getByTestId('offline-option-B').click()
      await practice.getByRole('button', { name: '提交答案' }).click()
      await practice.getByText('正确答案').waitFor()
      await expectNoHorizontalOverflow(page, '离线练习')
      // 断言离线冷启动重载后作答确实进入 IndexedDB 待同步队列，而不是静默丢失
      expect(
        await page
          .locator('.global-toast')
          .textContent()
          .catch(() => '')
      ).not.toContain('还没有确定当前身份')
      await practice.getByRole('button', { name: '退出练习' }).click()
      await page.getByText(/1 条作答等待同步/).waitFor({ timeout: 10_000 })

      await context.setOffline(false)
      // 恢复联网后自动重连回到主工作台，且待同步队列全部回传清空
      await expect
        .poll(
          async () =>
            page.evaluate(
              () =>
                new Promise<number>((resolve) => {
                  const req = indexedDB.open('tizhou-offline', 1)
                  req.onerror = () => resolve(-1)
                  req.onsuccess = () => {
                    const db = req.result
                    if (!db.objectStoreNames.contains('queue')) {
                      db.close()
                      resolve(-1)
                      return
                    }
                    const tx = db.transaction('queue', 'readonly')
                    const countReq = tx.objectStore('queue').count()
                    countReq.onsuccess = () => {
                      const n = countReq.result
                      db.close()
                      resolve(n)
                    }
                    countReq.onerror = () => {
                      db.close()
                      resolve(-1)
                    }
                  }
                })
            ),
          { timeout: 20_000 }
        )
        .toBe(0)
    }
  )
})

describe('异常恢复与账号隔离', () => {
  itWeb('刷题提交遇服务端异常时报错不丢选中态，网络恢复后可顺利重试提交', async ({ open }) => {
    const { page } = await open(DESKTOP)
    await startPractice(page, YANYU_PRACTICE)

    const optionA = page.getByTestId('option-A')
    await optionA.click()
    await expect.poll(async () => (await optionA.getAttribute('class')) ?? '').toContain('selected')

    // 首次提交拦截为 500：必须展示报错、不推进判题、保留用户已选中的 A 选项
    let failedOnce = false
    await page.route('**/api/rpc', async (route) => {
      const body = route.request().postData() ?? ''
      if (!failedOnce && body.includes('"attempt.submit"')) {
        failedOnce = true
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ ok: false, error: '模拟临时网络抖动' })
        })
        return
      }
      await route.continue()
    })

    await page.getByRole('button', { name: '提交答案' }).click()
    await page.getByText('模拟临时网络抖动').waitFor({ timeout: 10_000 })
    expect(await page.getByText('正确答案').count()).toBe(0)
    expect((await optionA.getAttribute('class')) ?? '').toContain('selected')

    // 再次点击提交：恢复正常判题并展示答案解析
    await page.getByRole('button', { name: '提交答案' }).click()
    await page.getByText('正确答案').waitFor({ timeout: 15_000 })
  })

  itWeb('退出登录自动清空账号级本地存储并保留设备级阅读排版偏好', async ({ open }) => {
    const { page } = await open(DESKTOP)
    await gotoRoute(page, app.origin, '/account')

    // 预先写入账号级与设备级 localStorage 哨兵值
    await page.evaluate(() => {
      localStorage.setItem('tizhou:practice-region', '江苏')
      localStorage.setItem('tizhou:speed-calc-best-correct', '18')
      localStorage.setItem(
        'tizhou:reading-typography',
        JSON.stringify({ font: 'serif', scale: 1.1 })
      )
    })

    // 注册新账号并立即退出登录，触发全量账号级本地存储清理
    const uniqueEmail = `e2e-iso-${Date.now()}@example.com`
    await page.getByRole('button', { name: '注册', exact: true }).click()
    await page.locator('#account-register-email').fill(uniqueEmail)
    await page.locator('#account-register-password').fill('TizhouPass123!')
    await page.getByRole('button', { name: '注册并同步' }).click()
    await page.getByRole('button', { name: '退出登录' }).waitFor({ timeout: 15_000 })

    await page.getByRole('button', { name: '退出登录' }).click()
    // 退出登录触发身份切换并重新初始化工作台，页面切回访客登录表单
    await page.locator('#account-signin-email').waitFor({ timeout: 15_000 })

    const snapshot = await page.evaluate(() => ({
      practiceRegion: localStorage.getItem('tizhou:practice-region'),
      speedCalcBest: localStorage.getItem('tizhou:speed-calc-best-correct'),
      typography: localStorage.getItem('tizhou:reading-typography')
    }))
    expect(snapshot.practiceRegion).toBeNull()
    expect(snapshot.speedCalcBest).toBeNull()
    expect(snapshot.typography).toContain('"serif"')
  })
})
