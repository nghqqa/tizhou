// 一次性生成 Android 与 iOS 原生应用图标与启动屏（红印风格，与 PWA 图标同源）：
// - Android Adaptive Icon 前景 (ic_launcher_foreground.png) + 传统方形/圆形图标 (ic_launcher / ic_launcher_round)
// - Android 各分辨率横竖屏启动屏 (drawable*/splash.png)
// - iOS AppIcon (1024×1024 满铺无透明角) 与 Launch Splash (2732×2732)
// 用法：node scripts/generate-mobile-assets.mjs
import { copyFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ANDROID_RES = join(ROOT, 'android', 'app', 'src', 'main', 'res')
const IOS_ASSETS = join(ROOT, 'ios', 'App', 'App', 'Assets.xcassets')

// 与 PWA / 桌面应用完全一致的朱砂红印 + 暖宣纸配色
const SEAL_RED = '#b84432'
const SEAL_CREAM = '#fbf9f4'
const CREAM_STROKE = 'rgba(251,249,244,0.88)'
const PAPER_BG = '#f5f1e8'
const INK_PRIMARY = '#241f1a'
const INK_MUTED = '#7c7165'

const ANDROID_DENSITIES = [
  { name: 'mdpi', legacy: 48, adaptive: 108 },
  { name: 'hdpi', legacy: 72, adaptive: 162 },
  { name: 'xhdpi', legacy: 96, adaptive: 216 },
  { name: 'xxhdpi', legacy: 144, adaptive: 324 },
  { name: 'xxxhdpi', legacy: 192, adaptive: 432 }
]

const ANDROID_SPLASHES = [
  { rel: 'drawable/splash.png', width: 480, height: 320 },
  { rel: 'drawable-port-mdpi/splash.png', width: 320, height: 480 },
  { rel: 'drawable-port-hdpi/splash.png', width: 480, height: 800 },
  { rel: 'drawable-port-xhdpi/splash.png', width: 720, height: 1280 },
  { rel: 'drawable-port-xxhdpi/splash.png', width: 960, height: 1600 },
  { rel: 'drawable-port-xxxhdpi/splash.png', width: 1280, height: 1920 },
  { rel: 'drawable-land-mdpi/splash.png', width: 480, height: 320 },
  { rel: 'drawable-land-hdpi/splash.png', width: 800, height: 480 },
  { rel: 'drawable-land-xhdpi/splash.png', width: 1280, height: 720 },
  { rel: 'drawable-land-xxhdpi/splash.png', width: 1600, height: 960 },
  { rel: 'drawable-land-xxxhdpi/splash.png', width: 1920, height: 1280 }
]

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
  } catch {
    // 回退本机已安装的 headless shell
  }
  const executablePath = newestHeadlessShell()
  if (!executablePath)
    throw new Error('找不到可用的 Chromium：请设 TIZHOU_PWA_CHROMIUM 或安装 Playwright 浏览器')
  return chromium.launch({ executablePath })
}

/**
 * 渲染印章图标：
 * - mode === 'square': 传统圆角方形（四角透明）
 * - mode === 'round': 传统圆形（四角透明，外圆内方印章框）
 * - mode === 'adaptive-fg': Android 108dp 自适应前景（透明底，内容严格落在中央 62% 安全圆内）
 * - mode === 'ios': 满铺朱砂红底（iOS 禁止透明角，内描边缩进 10%）
 */
function iconHtml(size, mode) {
  const isAdaptiveFg = mode === 'adaptive-fg'
  const isRound = mode === 'round'
  const isIos = mode === 'ios'

  const bg = isIos ? SEAL_RED : 'transparent'
  const sealBg = isAdaptiveFg ? 'transparent' : SEAL_RED
  const outerRadius = isRound ? '50%' : isIos || isAdaptiveFg ? '0' : '22%'

  const frameInset = isAdaptiveFg ? 0.255 : isRound ? 0.2 : isIos ? 0.1 : 0.06
  const frameRadius = isAdaptiveFg ? 0.14 : isRound ? 0.16 : isIos ? 0.15 : 0.19
  const strokePx = Math.max(1.5, Number((size * (isAdaptiveFg ? 0.022 : 0.03)).toFixed(2)))
  const glyphScale = isAdaptiveFg ? 0.34 : isRound ? 0.44 : isIos ? 0.54 : 0.6

  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <style>
      html, body {
        margin: 0;
        padding: 0;
        width: ${size}px;
        height: ${size}px;
        background: ${bg};
      }
      .seal {
        position: relative;
        width: ${size}px;
        height: ${size}px;
        background: ${sealBg};
        border-radius: ${outerRadius};
        overflow: hidden;
      }
      .seal::before {
        content: '';
        position: absolute;
        inset: ${Math.round(size * frameInset)}px;
        border: ${strokePx}px solid ${CREAM_STROKE};
        border-radius: ${Math.round(frameRadius * 100)}%;
      }
      .glyph {
        position: absolute;
        inset: 0;
        display: flex;
        align-items: center;
        justify-content: center;
        font-family: 'KaiTi', 'STKaiti', 'STSong', 'SimSun', serif;
        font-weight: 700;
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

/** 渲染宣纸红印启动屏 */
function splashHtml(width, height) {
  const minSide = Math.min(width, height)
  const sealSize = Math.round(Math.max(76, Math.min(minSide * 0.24, 280)))
  const titleSize = Math.round(Math.max(20, sealSize * 0.34))
  const subSize = Math.round(Math.max(12, sealSize * 0.14))
  const gap = Math.round(sealSize * 0.18)
  const strokePx = Math.max(2, Math.round(sealSize * 0.032))

  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <style>
      html, body {
        margin: 0;
        padding: 0;
        width: ${width}px;
        height: ${height}px;
        background: ${PAPER_BG};
      }
      body {
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: ${gap}px;
      }
      .seal {
        position: relative;
        width: ${sealSize}px;
        height: ${sealSize}px;
        background: ${SEAL_RED};
        border-radius: 22%;
        box-shadow: 0 ${Math.round(sealSize * 0.1)}px ${Math.round(sealSize * 0.24)}px rgba(184, 68, 50, 0.18);
      }
      .seal::before {
        content: '';
        position: absolute;
        inset: ${Math.round(sealSize * 0.07)}px;
        border: ${strokePx}px solid ${CREAM_STROKE};
        border-radius: 17%;
      }
      .glyph {
        position: absolute;
        inset: 0;
        display: flex;
        align-items: center;
        justify-content: center;
        font-family: 'KaiTi', 'STKaiti', 'STSong', 'SimSun', serif;
        font-weight: 700;
        font-size: ${Math.round(sealSize * 0.58)}px;
        line-height: 1;
        color: ${SEAL_CREAM};
      }
      .wordmark {
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: ${Math.max(4, Math.round(subSize * 0.45))}px;
      }
      .title {
        font-family: 'Songti SC', 'STSong', 'SimSun', serif;
        font-weight: 700;
        font-size: ${titleSize}px;
        letter-spacing: 0.12em;
        color: ${INK_PRIMARY};
      }
      .sub {
        font-family: 'PingFang SC', 'Microsoft YaHei', sans-serif;
        font-size: ${subSize}px;
        letter-spacing: 0.18em;
        color: ${INK_MUTED};
      }
    </style>
  </head>
  <body>
    <div class="seal"><span class="glyph">题</span></div>
    <div class="wordmark">
      <div class="title">题舟</div>
      <div class="sub">题海行舟 · 终将上岸</div>
    </div>
  </body>
</html>`
}

async function renderToFile(page, html, width, height, outPath, omitBackground) {
  mkdirSync(dirname(outPath), { recursive: true })
  await page.setViewportSize({ width, height })
  await page.setContent(html)
  await page.screenshot({
    path: outPath,
    clip: { x: 0, y: 0, width, height },
    omitBackground
  })
}

const browser = await launchChromium()
let count = 0
try {
  const page = await browser.newPage({
    viewport: { width: 512, height: 512 },
    deviceScaleFactor: 1
  })

  // 1. Android 图标（5 套密度 × 3 种形态）
  for (const d of ANDROID_DENSITIES) {
    const dir = join(ANDROID_RES, `mipmap-${d.name}`)
    await renderToFile(
      page,
      iconHtml(d.legacy, 'square'),
      d.legacy,
      d.legacy,
      join(dir, 'ic_launcher.png'),
      true
    )
    await renderToFile(
      page,
      iconHtml(d.legacy, 'round'),
      d.legacy,
      d.legacy,
      join(dir, 'ic_launcher_round.png'),
      true
    )
    await renderToFile(
      page,
      iconHtml(d.adaptive, 'adaptive-fg'),
      d.adaptive,
      d.adaptive,
      join(dir, 'ic_launcher_foreground.png'),
      true
    )
    count += 3
  }

  // 2. Android 启动屏
  for (const item of ANDROID_SPLASHES) {
    await renderToFile(
      page,
      splashHtml(item.width, item.height),
      item.width,
      item.height,
      join(ANDROID_RES, item.rel),
      false
    )
    count += 1
  }

  // 3. iOS AppIcon (1024×1024 满铺无透明角) 与 Splash (2732×2732)
  const iosIconPath = join(IOS_ASSETS, 'AppIcon.appiconset', 'AppIcon-512@2x.png')
  await renderToFile(page, iconHtml(1024, 'ios'), 1024, 1024, iosIconPath, false)
  count += 1

  const iosSplashMain = join(IOS_ASSETS, 'Splash.imageset', 'splash-2732x2732.png')
  await renderToFile(page, splashHtml(2732, 2732), 2732, 2732, iosSplashMain, false)
  copyFileSync(iosSplashMain, join(IOS_ASSETS, 'Splash.imageset', 'splash-2732x2732-1.png'))
  copyFileSync(iosSplashMain, join(IOS_ASSETS, 'Splash.imageset', 'splash-2732x2732-2.png'))
  count += 3

  await page.close()
} finally {
  await browser.close()
}
console.log(`[mobile-assets] 已生成 ${count} 个 Android/iOS 红印图标与启动屏资源`)
