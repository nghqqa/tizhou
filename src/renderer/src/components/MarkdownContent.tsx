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
const BASE_REMARK_PLUGINS: PluggableList = [remarkGfm]
// 结构解析还原的统计表是带合并单元格的 HTML（rowspan/colspan），GFM 管道表格表达不了；
// rehype-raw 渲染原始 HTML，rehype-sanitize 白名单放行表格属性、填空横线与数学节点类名并拦截恶意标记。
export const SANITIZE_SCHEMA: Schema = {
  ...defaultSchema,
  attributes: {
    ...defaultSchema.attributes,
    code: [
      ...(defaultSchema.attributes?.code ?? []),
      ['className', 'language-math', 'math-inline', 'math-display']
    ],
    div: [...(defaultSchema.attributes?.div ?? []), ['className', 'math', 'math-display']],
    span: [
      ...(defaultSchema.attributes?.span ?? []),
      [
        'className',
        'tz-blank',
        'tz-blank--sm',
        'tz-blank--md',
        'tz-blank--lg',
        'math',
        'math-inline'
      ],
      'ariaLabel'
    ],
    td: [...(defaultSchema.attributes?.td ?? []), 'colspan', 'rowspan'],
    th: [...(defaultSchema.attributes?.th ?? []), 'colspan', 'rowspan']
  }
}
const BASE_REHYPE_PLUGINS: PluggableList = [rehypeRaw, [rehypeSanitize, SANITIZE_SCHEMA]]

// remark-math + KaTeX（约 272 KB JS + CSS）按需懒加载：只有检测到数学公式标记时才拉取，
// 避免拖慢首页与无公式题目的首屏加载。加载完成后缓存稳定的插件数组引用，避免整树重建。
interface MathPluginBundle {
  remarkPlugins: PluggableList
  rehypePlugins: PluggableList
}

let cachedMathBundle: MathPluginBundle | null = null
let mathBundlePromise: Promise<MathPluginBundle> | null = null
const MATH_HINT_RE = /class=["'][^"']*\bmath\b|\$\$[\s\S]+?\$\$|```math\b|\\\(|\\\[|\$[^$\n]+\$/

export function mightContainMath(text: string): boolean {
  return MATH_HINT_RE.test(text)
}

function loadMathBundle(): Promise<MathPluginBundle> {
  if (cachedMathBundle) return Promise.resolve(cachedMathBundle)
  if (!mathBundlePromise) {
    mathBundlePromise = Promise.all([
      import('remark-math'),
      import('rehype-katex'),
      import('katex/dist/katex.min.css')
    ])
      .then(([remarkMathMod, rehypeKatexMod]) => {
        cachedMathBundle = {
          remarkPlugins: [remarkGfm, remarkMathMod.default],
          rehypePlugins: [...BASE_REHYPE_PLUGINS, rehypeKatexMod.default]
        }
        return cachedMathBundle
      })
      .catch((error) => {
        mathBundlePromise = null
        throw error
      })
  }
  return mathBundlePromise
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
  const { src, alt, sourceFilePath } = props
  const assetKey = `${sourceFilePath ?? ''}\n${src ?? ''}`
  // 只记录加载失败的 assetKey（包含 sourceFilePath）：换题/换图后自动脱离旧错误态，防止同名图串图
  const [failure, setFailure] = useState<{ key: string } | null>(null)
  // 远程取不到时改用的本地缓存地址（离线题包存在 IndexedDB 里的图）
  const [fallback, setFallback] = useState<{ key: string; url: string } | null>(null)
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
  if (failure?.key === assetKey) return <span className="muted">图片不可用：{alt || src}</span>
  if (src.startsWith('data:image/')) {
    return (
      <img
        className={formulaClass}
        src={src}
        alt={alt ?? ''}
        title={isFormula ? undefined : '点击放大查看'}
        loading="lazy"
        onClick={handleZoom(src)}
        onError={() => setFailure({ key: assetKey })}
      />
    )
  }
  if (!sourceFilePath || /^[a-z][a-z0-9+.-]*:/i.test(src)) {
    return <span className="muted">图片不可用：{alt || src}</span>
  }
  const remoteUrl = getTransport().resolveAssetUrl(sourceFilePath, src)
  const imageUrl = fallback?.key === assetKey ? fallback.url : remoteUrl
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
        if (cached && cached !== imageUrl) setFallback({ key: assetKey, url: cached })
        else setFailure({ key: assetKey })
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
  /** 异步公式渲染包（KaTeX）就绪并完成提交后触发，供外层划词高亮重新对齐 DOM */
  onContentSettled?: () => void
}): React.JSX.Element {
  const { onContentSettled } = props
  const normalizedContent = useMemo(() => normalizeQuestionMarkdown(props.content), [props.content])
  const needsMath = useMemo(() => mightContainMath(normalizedContent), [normalizedContent])
  const [mathBundle, setMathBundle] = useState<MathPluginBundle | null>(() =>
    needsMath && cachedMathBundle ? cachedMathBundle : null
  )
  useEffect(() => {
    if (!needsMath) return
    if (cachedMathBundle) {
      setMathBundle(cachedMathBundle)
      return
    }
    let cancelled = false
    void loadMathBundle()
      .then((bundle) => {
        if (!cancelled) setMathBundle(bundle)
      })
      .catch(() => {
        // 公式包加载失败时退回纯 Markdown，下次需要公式时会自动重试
      })
    return () => {
      cancelled = true
    }
  }, [needsMath])
  useEffect(() => {
    if (needsMath && mathBundle) onContentSettled?.()
  }, [needsMath, mathBundle, normalizedContent, onContentSettled])
  const remarkPlugins = needsMath && mathBundle ? mathBundle.remarkPlugins : BASE_REMARK_PLUGINS
  const rehypePlugins = needsMath && mathBundle ? mathBundle.rehypePlugins : BASE_REHYPE_PLUGINS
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
        remarkPlugins={remarkPlugins}
        rehypePlugins={rehypePlugins}
        components={components}
      >
        {normalizedContent}
      </ReactMarkdown>
    </div>
  )
}
