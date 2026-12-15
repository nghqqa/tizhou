import { useEffect, useMemo, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import rehypeRaw from 'rehype-raw'
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize'
import type { Schema } from 'hast-util-sanitize'
import remarkGfm from 'remark-gfm'
import type { PluggableList } from 'unified'
import { invoke } from '../api'
import { isFormulaAssetPath, normalizeQuestionMarkdown } from '@shared/question-markdown'
import { getOfflineStore } from '../services/offline-store-client'
import { getCapabilities, getTransport } from '../transport'
import { openImageLightbox } from './ImageLightbox'

// 插件与组件映射必须是稳定引用：内联字面量会让 react-markdown 在每次父组件
// 重渲染时整树重建，图片随之重新走 IPC 加载，表现为点击后闪“正在读取图片”。
const REMARK_PLUGINS = [remarkGfm]
// 结构解析还原的统计表是带合并单元格的 HTML（rowspan/colspan），GFM 管道表格表达不了；
// rehype-raw 渲染原始 HTML，rehype-sanitize 白名单放行表格属性与填空横线并拦截导入文件中的恶意标记。
const SANITIZE_SCHEMA: Schema = {
  ...defaultSchema,
  attributes: {
    ...defaultSchema.attributes,
    span: [
      ...(defaultSchema.attributes?.span ?? []),
      ['className', 'tz-blank', 'tz-blank--sm', 'tz-blank--md', 'tz-blank--lg'],
      'ariaLabel'
    ],
    td: [...(defaultSchema.attributes?.td ?? []), 'colspan', 'rowspan'],
    th: [...(defaultSchema.attributes?.th ?? []), 'colspan', 'rowspan']
  }
}
const BASE_REHYPE_PLUGINS: PluggableList = [rehypeRaw, [rehypeSanitize, SANITIZE_SCHEMA]]

// KaTeX（约 272 KB JS + CSS）按需懒加载：只有检测到数学公式标记时才拉取，避免拖慢首页与无公式题目的首屏加载。
// 加载完成后缓存稳定的插件数组引用，保证 ReactMarkdown 不会在父组件重渲染时整树重建。
let katexRehypePlugins: PluggableList | null = null
let katexLoadPromise: Promise<PluggableList> | null = null
const MATH_HINT_RE = /class=["'][^"']*\bmath\b|\\\(|\\\[|\$[^$\n]+\$/

function mightContainMath(text: string): boolean {
  return MATH_HINT_RE.test(text)
}

function loadKatexPlugins(): Promise<PluggableList> {
  if (katexRehypePlugins) return Promise.resolve(katexRehypePlugins)
  if (!katexLoadPromise) {
    katexLoadPromise = Promise.all([
      import('rehype-katex'),
      import('katex/dist/katex.min.css')
    ]).then(([mod]) => {
      katexRehypePlugins = [...BASE_REHYPE_PLUGINS, mod.default]
      return katexRehypePlugins
    })
  }
  return katexLoadPromise
}

// 资源 data URL 缓存：题目重渲染或重访时不再重复请求主进程
const assetUrlCache = new Map<string, string>()
const ASSET_CACHE_LIMIT = 240

function rememberAsset(key: string, value: string): void {
  if (assetUrlCache.size >= ASSET_CACHE_LIMIT) {
    const oldest = assetUrlCache.keys().next().value
    if (oldest !== undefined) assetUrlCache.delete(oldest)
  }
  assetUrlCache.set(key, value)
}

function VaultImage(props: {
  src?: string
  alt?: string
  sourceFilePath?: string
}): React.JSX.Element {
  // 取图方式只看能力标记：网页端拼服务端 HTTP 地址（无 IPC、无缓存），桌面端沿用 vault.asset data URL
  if (getCapabilities().assetUrlMode === 'http-url') {
    return <HttpAssetImage {...props} />
  }
  return <VaultDataUrlImage {...props} />
}

function HttpAssetImage(props: {
  src?: string
  alt?: string
  sourceFilePath?: string
}): React.JSX.Element {
  // 只记录加载失败的 src：换图后自动脱离旧错误态，不残留
  const [failure, setFailure] = useState<{ src: string } | null>(null)
  // 远程取不到时改用的本地缓存地址（离线题包存在 IndexedDB 里的图）
  const [fallback, setFallback] = useState<{ src: string; url: string } | null>(null)
  const { src, alt, sourceFilePath } = props
  const isFormula = isFormulaAssetPath(src)
  const formulaClass = isFormula ? 'tz-formula-img' : undefined
  const handleZoom = (url: string) => (event: React.MouseEvent<HTMLImageElement>) => {
    if (isFormula) return
    // 图形推理选项按钮内的图片点击应优先选中选项，不抢占弹出灯箱
    if (event.currentTarget.closest('.option-button')) return
    event.stopPropagation()
    openImageLightbox(url, alt ?? '')
  }
  if (!src) return <span className="muted">正在读取图片：{alt || '未命名图片'}</span>
  if (failure?.src === src) return <span className="muted">图片不可用：{alt || src}</span>
  if (src.startsWith('data:image/')) {
    return (
      <img
        className={formulaClass}
        src={src}
        alt={alt ?? ''}
        title={isFormula ? undefined : '点击放大查看'}
        loading="lazy"
        onClick={handleZoom(src)}
        onError={() => setFailure({ src })}
      />
    )
  }
  if (!sourceFilePath || /^[a-z][a-z0-9+.-]*:/i.test(src)) {
    return <span className="muted">图片不可用：{alt || src}</span>
  }
  const remoteUrl = getTransport().resolveAssetUrl(sourceFilePath, src)
  const imageUrl = fallback?.src === src ? fallback.url : remoteUrl
  return (
    <img
      className={formulaClass}
      src={imageUrl}
      alt={alt ?? ''}
      title={isFormula ? undefined : '点击放大查看'}
      loading="lazy"
      onClick={handleZoom(imageUrl)}
      onError={() => {
        // 断网时传输层已经直接给了本地地址；这里兜住「浏览器报告在线但远程其实取不到」的情况
        const cached = getOfflineStore()?.cachedAssetUrl(remoteUrl, true)
        if (cached && cached !== imageUrl) setFallback({ src, url: cached })
        else setFailure({ src })
      }}
    />
  )
}

function VaultDataUrlImage(props: {
  src?: string
  alt?: string
  sourceFilePath?: string
}): React.JSX.Element {
  const cacheKey = `${props.sourceFilePath ?? ''}\n${props.src ?? ''}`
  const [resolved, setResolved] = useState(() =>
    props.src?.startsWith('data:image/') ? props.src : (assetUrlCache.get(cacheKey) ?? '')
  )
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!props.src || props.src.startsWith('data:image/')) return
    if (!props.sourceFilePath || /^[a-z][a-z0-9+.-]*:/i.test(props.src)) {
      setFailed(true)
      return
    }
    const cached = assetUrlCache.get(cacheKey)
    if (cached) {
      setFailed(false)
      setResolved(cached)
      return
    }
    let cancelled = false
    setFailed(false)
    setResolved('')
    void invoke<string>({
      method: 'vault.asset',
      params: { sourceFilePath: props.sourceFilePath, assetPath: props.src }
    })
      .then((value) => {
        if (cancelled) return
        rememberAsset(cacheKey, value)
        setResolved(value)
      })
      .catch(() => {
        if (!cancelled) setFailed(true)
      })
    return () => {
      cancelled = true
    }
  }, [props.src, props.sourceFilePath, cacheKey])
  if (failed) return <span className="muted">图片不可用：{props.alt || props.src}</span>
  if (!resolved) return <span className="muted">正在读取图片：{props.alt || '未命名图片'}</span>
  const isFormula = isFormulaAssetPath(props.src)
  return (
    <img
      className={isFormula ? 'tz-formula-img' : undefined}
      src={resolved}
      alt={props.alt ?? ''}
      title={isFormula ? undefined : '点击放大查看'}
      loading="lazy"
      onClick={(event) => {
        if (isFormula || event.currentTarget.closest('.option-button')) return
        event.stopPropagation()
        openImageLightbox(resolved, props.alt ?? '')
      }}
    />
  )
}

export function MarkdownContent(props: {
  content: string
  sourceFilePath?: string
  className?: string
}): React.JSX.Element {
  const normalizedContent = useMemo(() => normalizeQuestionMarkdown(props.content), [props.content])
  const needsKatex = useMemo(() => mightContainMath(normalizedContent), [normalizedContent])
  const [rehypePlugins, setRehypePlugins] = useState<PluggableList>(() =>
    needsKatex && katexRehypePlugins ? katexRehypePlugins : BASE_REHYPE_PLUGINS
  )
  useEffect(() => {
    if (!needsKatex) return
    if (katexRehypePlugins) {
      setRehypePlugins(katexRehypePlugins)
      return
    }
    let cancelled = false
    void loadKatexPlugins().then((plugins) => {
      if (!cancelled) setRehypePlugins(plugins)
    })
    return () => {
      cancelled = true
    }
  }, [needsKatex])
  const components = useMemo(
    () => ({
      img: ({ src, alt }: { src?: string; alt?: string }) => (
        <VaultImage src={src} alt={alt} sourceFilePath={props.sourceFilePath} />
      )
    }),
    [props.sourceFilePath]
  )
  return (
    <div className={`markdown ${props.className ?? ''}`}>
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        rehypePlugins={rehypePlugins}
        components={components}
      >
        {normalizedContent}
      </ReactMarkdown>
    </div>
  )
}
