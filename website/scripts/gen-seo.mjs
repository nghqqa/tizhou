// 构建前生成 robots.txt、sitemap.xml 与 llms.txt：站点地址、版本与 FAQ 均以 src/release.ts 和 src/faq.ts 为唯一来源
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = dirname(here)
const source = readFileSync(join(root, 'src', 'release.ts'), 'utf8')
const match = source.match(/siteUrl:\s*'(https?:\/\/[^']+)'/)
if (!match) throw new Error('release.ts 中未找到 siteUrl')
const siteUrl = match[1].replace(/\/$/, '')
const versionMatch = source.match(/version:\s*'([^']+)'/)
const version = versionMatch?.[1] ?? ''
const sizeHintMatch = source.match(/asset:\s*\{[\s\S]*?sizeHint:\s*'([^']+)'/)
const sizeHint = sizeHintMatch?.[1] ?? ''
const directUrlMatch = source.match(/directDownload:\s*\{[\s\S]*?url:\s*'(https?:\/\/[^']+)'/)
const directUrl = directUrlMatch?.[1] ?? `${siteUrl}/`
const androidVersionMatch = source.match(/androidPreview:\s*\{[\s\S]*?version:\s*'([^']+)'/)
const androidVersion = androidVersionMatch?.[1] ?? ''
const androidUrlMatch = source.match(/androidPreview:\s*\{[\s\S]*?url:\s*'([^']+)'/)
const androidUrl = androidUrlMatch?.[1] ? `${siteUrl}${androidUrlMatch[1]}` : ''

const faqSource = readFileSync(join(root, 'src', 'faq.ts'), 'utf8')
const faqItems = [...faqSource.matchAll(/q:\s*'([^']+)',\s*a:\s*'([^']+)'/g)].map((m) => ({
  q: m[1],
  a: m[2]
}))

mkdirSync(join(root, 'public'), { recursive: true })

writeFileSync(
  join(root, 'public', 'robots.txt'),
  [
    'User-agent: *',
    'Allow: /',
    'Disallow: /go/',
    'Disallow: /stats',
    '',
    `Sitemap: ${siteUrl}/sitemap.xml`,
    ''
  ].join('\n'),
  'utf8'
)

// 仅当 sitemap.xml 不存在或除 lastmod 外内容发生变化时才刷新日期，避免每次构建制造无意义的日期抖动
const sitemapPath = join(root, 'public', 'sitemap.xml')
const existingSitemap = existsSync(sitemapPath) ? readFileSync(sitemapPath, 'utf8') : ''
const existingLastmod = existingSitemap.match(/<lastmod>([^<]+)<\/lastmod>/)?.[1]
const today = new Date().toISOString().slice(0, 10)
const buildSitemap = (lastmod) =>
  [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    '  <url>',
    `    <loc>${siteUrl}/</loc>`,
    `    <lastmod>${lastmod}</lastmod>`,
    '    <changefreq>weekly</changefreq>',
    '    <priority>1.0</priority>',
    '  </url>',
    '</urlset>',
    ''
  ].join('\n')
const candidate = buildSitemap(existingLastmod ?? today)
const sitemap = existingSitemap === candidate ? existingSitemap : buildSitemap(today)
writeFileSync(sitemapPath, sitemap, 'utf8')

// 面向生成式引擎（GEO）的精简站点说明：https://llmstxt.org/ 规范
const llmsLines = [
  '# 题舟 Tizhou',
  '',
  '> 免费开源（MIT）、安静高效的公务员考试（行测/申论）学习工作台，无广告、无会员、无遥测。打开浏览器即可刷 7 万+ 真题与 228 篇方法文档，Windows 桌面版支持本地离线刷题与 PDF 题本转题库。',
  '',
  '## 关键信息',
  '',
  `- 官网：${siteUrl}/`,
  `- 在线刷题（Web / PWA）：${siteUrl}/app/`,
  `- 当前桌面版版本：v${version}（Windows 10/11 64 位${sizeHint ? `，${sizeHint}` : ''}）`,
  `- 桌面版下载（CNB 国内直链）：${directUrl}`,
  '- 桌面版下载（GitHub Releases）：https://github.com/nghqqa/tizhou/releases/latest',
  ...(androidVersion && androidUrl
    ? [`- Android 预览版：v${androidVersion}（${androidUrl}）`]
    : []),
  '- 源码仓库：https://github.com/nghqqa/tizhou',
  '- 国内镜像：https://cnb.cool/nghqqa/tizhou',
  '- 开源协议：MIT',
  '',
  '## 核心功能',
  '',
  '- **网页版 / PWA**：免安装打开即刷 7 万+ 公开整理真题与 228 篇方法文档，支持登录云同步进度与离线题包。',
  '- **Windows 桌面版**：本地优先 SQLite 存储，支持一键下载公共真题库离线刷题、把个人 PDF 题本（含扫描件 OCR）转成结构化题库、全真模考与跨机迁移。',
  '- **Android 预览版**：与网页端数据互通，支持离线刷题、触觉反馈与主题状态栏同步。',
  '- **可选 AI 能力**：刷题、模考、错题间隔复习与申论本地评分不依赖 AI；需要 AI 讲题或规划时可按需接入自有模型 API。',
  '',
  '## 常见问答',
  '',
  ...faqItems.flatMap((item) => [`### ${item.q}`, '', item.a, ''])
]
writeFileSync(join(root, 'public', 'llms.txt'), llmsLines.join('\n'), 'utf8')

console.log(
  `[gen-seo] siteUrl=${siteUrl} version=${version}，已生成 public/robots.txt、public/sitemap.xml 与 public/llms.txt`
)
