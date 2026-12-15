// 一次性生成 PWA 图标：用 Playwright Chromium 渲染印章风格的应用图标（朱砂红方块 +
// 米白内描边 + 居中「题」字，与 build/icon-preview.png 同款），输出 512/192/180/32
// 与 maskable-512 五张 PNG 到 src/renderer/pwa/icons/。
// 产物已入库（git 跟踪），构建与运行都不会执行本脚本；只有改图标设计时才需要重跑：
//   node scripts/generate-pwa-icons.mjs
// Chromium 路径解析：优先环境变量 TIZHOU_PWA_CHROMIUM；默认先按 Playwright 声明的修订启动，
// 失败再回退本机 %LOCALAPPDATA%/ms-playwright 下已安装的最高版本 headless shell。
import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const OUT_DIR = join(ROOT, 'src', 'renderer', 'pwa', 'icons')

// 与现有应用图标一致的印章配色（红底 #b84432、描边与字为米白 #fbf9f4）
const SEAL_RED = '#b84432'
const SEAL_CREAM = '#fbf9f4'
const CREAM_STROKE = 'rgba(251,249,244,0.85)'

// 各平台的变体（比例都相对画布边长）：
// - 常规图标：圆角 22% 的印章铺满画布，描边内缩 5%，四角透明
// - apple-touch-icon：iOS 会把透明角垫黑，所以必须满铺红底，圆角交给系统蒙版；
//   描边内缩 10%，保证落在系统圆角蒙版（半径约 22%）之内
// - maskable：系统可能裁成任意形状，内容必须在中央直径 80% 的圆里；
//   描边内缩 19%、圆角 12% 时对角线方向最远约 0.39（半径 0.5 为画布半宽），不出安全圈
const ICONS = [
  { file: 'icon-512.png', size: 512 },
  { file: 'icon-192.png', size: 192 },
  {
    file: 'apple-touch-icon.png',
    size: 180,
    fullBleed: true,
    frameInset: 0.1,
    frameRadius: 0.15,
    glyphScale: 0.54
  },
  { file: 'favicon-32.png', size: 32 },
  {
    file: 'maskable-512.png',
    size: 512,
    fullBleed: true,
    frameInset: 0.19,
    frameRadius: 0.12,
    glyphScale: 0.42
  }
]

/** 本机 Playwright 缓存目录里版本最大的 chromium headless shell 可执行文件 */
function newestHeadlessShell() {
  const browsersDir = join(process.env.LOCALAPPDATA ?? '', 'ms-playwright')
  if (!existsSync(browsersDir)) return undefined
  const versions = readdirSync(browsersDir)
    .map((name) => {
      const match = /^chromium_headless_shell-(\d+)$/.exec(name)
      return match ? { name, revision: Number(match[1]) } : undefined
    })
    .filter((entry) => entry !== undefined)
    .sort((a, b) => b.revision - a.revision)
  for (const { name } of versions) {
    const exe = join(browsersDir, name, 'chrome-headless-shell-win64', 'chrome-headless-shell.exe')
    if (existsSync(exe)) return exe
  }
  return undefined
}

async function launchChromium() {
  const override = process.env.TIZHOU_PWA_CHROMIUM
  if (override) return chromium.launch({ executablePath: override })
  try {
    return await chromium.launch()
  } catch (error) {
    console.log(`[icons] 默认 Chromium 启动失败，回退本机 headless shell：${String(error)}`)
  }
  const executablePath = newestHeadlessShell()
  if (!executablePath)
    throw new Error('找不到可用的 Chromium：请设 TIZHOU_PWA_CHROMIUM 或安装 Playwright 浏览器')
  console.log(`[icons] 使用本机 headless shell：${executablePath}`)
  return chromium.launch({ executablePath })
}

/** 渲染一枚 size×size 的印章页面 */
function sealHtml(icon) {
  const { size } = icon
  const fullBleed = icon.fullBleed ?? false
  const frameInset = icon.frameInset ?? 0.05
  const frameRadius = icon.frameRadius ?? 0.19
  // 字号以「字面撑满内框约 62%」为准：楷体字面约占字号的九成
  const glyphScale = icon.glyphScale ?? 0.62
  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <style>
      html,
      body {
        margin: 0;
        padding: 0;
        width: ${size}px;
        height: ${size}px;
        background: ${fullBleed ? SEAL_RED : 'transparent'};
      }
      body {
        display: flex;
        align-items: center;
        justify-content: center;
      }
      .seal {
        position: relative;
        width: ${size}px;
        height: ${size}px;
        background: ${SEAL_RED};
        border-radius: ${fullBleed ? 0 : '22%'};
      }
      /* 内侧描边：线宽 3%，圆角与外缘平行内缩 */
      .seal::before {
        content: '';
        position: absolute;
        inset: ${Math.round(size * frameInset)}px;
        border: ${Math.max(1, Math.round(size * 0.03))}px solid ${CREAM_STROKE};
        border-radius: ${Math.round(frameRadius * 100)}%;
      }
      .glyph {
        position: absolute;
        inset: 0;
        display: flex;
        align-items: center;
        justify-content: center;
        font-family: 'KaiTi', 'STKaiti', 'STKaiti', 'STSong', 'SimSun', serif;
        font-weight: bold;
        font-size: ${Math.round(size * glyphScale)}px;
        line-height: 1;
        color: ${SEAL_CREAM};
      }
    </style>
  </head>
  <body>
    <div class="seal"><span class="glyph">题</span></div>
  </body>
</html>`
}

const browser = await launchChromium()
try {
  mkdirSync(OUT_DIR, { recursive: true })
  for (const icon of ICONS) {
    const page = await browser.newPage({
      viewport: { width: icon.size, height: icon.size },
      deviceScaleFactor: 1
    })
    await page.setContent(sealHtml(icon))
    await page.screenshot({
      path: join(OUT_DIR, icon.file),
      clip: { x: 0, y: 0, width: icon.size, height: icon.size },
      // 只有常规图标的四角保持透明；苹果主屏图标与 maskable 必须不透明
      omitBackground: !icon.fullBleed
    })
    await page.close()
    console.log(`[icons] 已生成 ${join(OUT_DIR, icon.file)}`)
  }
} finally {
  await browser.close()
}
console.log(`[icons] 完成：${ICONS.length} 张 -> ${OUT_DIR}`)
