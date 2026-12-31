import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { release } from './src/release'
import { FAQ } from './src/faq'

const SITE_TITLE = '题舟 Tizhou · 安静高效的开源考公学习工作台'
const SITE_DESCRIPTION =
  '打开浏览器就能刷 7 万+ 真题，手机电脑进度同步；桌面版支持把 PDF 题本转成题库，断网也能学。免费开源，无广告无会员。'

// OG / 分享标签与 JSON-LD：统一从 release.ts 与 faq.ts 读取唯一数据源，在 dev/build 时注入 index.html
function injectSocialMeta(): Plugin {
  const ogTags = [
    `<meta property="og:type" content="website" />`,
    `<meta property="og:locale" content="zh_CN" />`,
    `<meta property="og:site_name" content="题舟 Tizhou" />`,
    `<meta property="og:title" content="${SITE_TITLE}" />`,
    `<meta property="og:description" content="${SITE_DESCRIPTION}" />`,
    `<meta property="og:url" content="${release.siteUrl}/" />`,
    `<meta property="og:image" content="${release.siteUrl}/og-image.jpg" />`,
    `<meta property="og:image:type" content="image/jpeg" />`,
    `<meta property="og:image:width" content="1200" />`,
    `<meta property="og:image:height" content="630" />`,
    `<meta property="og:image:alt" content="${SITE_TITLE}" />`,
    `<meta name="twitter:card" content="summary_large_image" />`,
    `<meta name="twitter:title" content="${SITE_TITLE}" />`,
    `<meta name="twitter:description" content="${SITE_DESCRIPTION}" />`,
    `<meta name="twitter:image" content="${release.siteUrl}/og-image.jpg" />`,
    `<meta name="twitter:image:alt" content="${SITE_TITLE}" />`,
    `<link rel="canonical" href="${release.siteUrl}/" />`,
    `<link rel="alternate" hreflang="zh-CN" href="${release.siteUrl}/" />`,
    `<link rel="alternate" hreflang="x-default" href="${release.siteUrl}/" />`
  ].join('\n    ')

  const fileSize = release.asset.sizeHint.replace(/^约\s*/, '').trim()
  const graph = [
    {
      '@type': 'SoftwareApplication',
      name: '题舟 Tizhou',
      alternateName: ['Tizhou', '题舟考公学习工作台'],
      description: SITE_DESCRIPTION,
      url: `${release.siteUrl}/`,
      image: `${release.siteUrl}/og-image.jpg`,
      inLanguage: 'zh-CN',
      softwareVersion: release.version,
      fileSize,
      operatingSystem: 'Windows 10, Windows 11, Android 8.0+, Web',
      applicationCategory: 'EducationalApplication',
      license: 'https://opensource.org/licenses/MIT',
      codeRepository: 'https://github.com/nghqqa/tizhou',
      downloadUrl: release.directDownload.url,
      sameAs: ['https://github.com/nghqqa/tizhou', 'https://cnb.cool/nghqqa/tizhou'],
      author: {
        '@type': 'Person',
        name: 'nghqqa',
        url: 'https://github.com/nghqqa'
      },
      isAccessibleForFree: true,
      offers: {
        '@type': 'Offer',
        price: '0',
        priceCurrency: 'CNY'
      },
      featureList: [
        '网页版免安装直刷 7 万+ 真题与 228 篇方法文档，支持离线题包',
        'Windows 桌面版支持本地离线刷题与 PDF 题本一键转题库',
        'Android 预览版与网页端进度互通',
        '免费开源（MIT），无广告、无会员、无遥测'
      ]
    },
    {
      '@type': 'FAQPage',
      mainEntity: FAQ.map((item) => ({
        '@type': 'Question',
        name: item.q,
        acceptedAnswer: {
          '@type': 'Answer',
          text: item.a
        }
      }))
    }
  ]

  const jsonLd = JSON.stringify(
    {
      '@context': 'https://schema.org',
      '@graph': graph
    },
    null,
    2
  )
    .split('\n')
    .map((line) => `      ${line}`)
    .join('\n')

  const jsonLdTag = `<script type="application/ld+json">\n${jsonLd}\n    </script>`

  return {
    name: 'tizhou-social-meta',
    transformIndexHtml: {
      order: 'pre',
      handler(html) {
        return html.replace('<!--OGMETA-->', ogTags).replace('<!--JSONLD-->', jsonLdTag)
      }
    }
  }
}

function sanitizeChangelogText(text: string): string {
  const emDash = String.fromCharCode(0x2014)
  const enDash = String.fromCharCode(0x2013)
  const quotedDoubleEmRe = new RegExp('`' + emDash + emDash + '`', 'g')
  const doubleEmRe = new RegExp(emDash + emDash, 'g')
  const singleDashRe = new RegExp(`[${emDash}${enDash}]`, 'g')

  return text
    .replace(quotedDoubleEmRe, '双横线')
    .replace(doubleEmRe, '，')
    .replace(singleDashRe, '-')
    .replace(/\b(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}\b/g, (full, a: string, b: string) =>
      full === '127.0.0.1' || full === '0.0.0.0' ? full : `${a}.${b}.x.x`
    )
    .replace(/[Cc]:[\\/]+Users[\\/][^\s`"')，。；]*/g, '<USER_HOME>')
}

// 构建期清洗根目录 CHANGELOG.md?raw，避免把历史文档里的特殊连接号、网段数字或本地路径原样打进静态产物
function sanitizeChangelogPlugin(): Plugin {
  return {
    name: 'tizhou-changelog-sanitize',
    transform(code, id) {
      const normalizedId = id.replace(/\\/g, '/')
      if (!normalizedId.endsWith('/CHANGELOG.md?raw')) {
        return null
      }
      const rawMatch = code.match(/^export default\s+("[\s\S]*");?\s*$/)
      if (!rawMatch?.[1]) {
        throw new Error(`[tizhou-changelog-sanitize] 未预期的 ?raw 模块格式：${id}`)
      }
      const raw = JSON.parse(rawMatch[1]) as string
      const sanitized = sanitizeChangelogText(raw)
      return {
        code: `export default ${JSON.stringify(sanitized)};`,
        map: null
      }
    }
  }
}

// base 使用相对路径：无论部署在根路径、Nginx/Caddy 子目录还是本地静态服务器，资源都不会 404
export default defineConfig({
  base: './',
  plugins: [react(), injectSocialMeta(), sanitizeChangelogPlugin()],
  server: { port: 5173 },
  preview: { port: 4173 }
})
