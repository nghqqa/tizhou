import { useEffect, useState } from 'react'
import { release } from './release'
import { FAQ } from './faq'
import { UserGuide } from './UserGuide'
import { ChangelogPage } from './ChangelogPage'

type PageView = 'home' | 'guide' | 'changelog'

function resolveRouteFromHash(hash: string): { view: PageView; targetVersion: string | null } {
  if (hash === '#guide') {
    return { view: 'guide', targetVersion: null }
  }
  if (hash === '#changelog') {
    return { view: 'changelog', targetVersion: null }
  }
  const versionMatch = hash.match(/^#changelog-([\d.]+)$/)
  if (versionMatch?.[1]) {
    return { view: 'changelog', targetVersion: versionMatch[1] }
  }
  return { view: 'home', targetVersion: null }
}

const SOURCE_TAG_RE = /^[a-zA-Z0-9_-]{1,32}$/

function readTrafficSourceTag(): string {
  if (typeof window === 'undefined') return ''
  try {
    const params = new URLSearchParams(window.location.search)
    const raw = (params.get('from') ?? params.get('utm_source') ?? '').trim()
    return SOURCE_TAG_RE.test(raw) ? raw : ''
  } catch {
    return ''
  }
}

function resolveTrackedHref(redirectPath: string, directUrl: string, sourceTag: string): string {
  if (!import.meta.env.PROD || !release.redirects.enabled) {
    return directUrl
  }
  return sourceTag ? `${redirectPath}?from=${encodeURIComponent(sourceTag)}` : redirectPath
}

function scrollTopInstant(): void {
  if (typeof window === 'undefined') return
  window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior })
  window.requestAnimationFrame(() => {
    window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior })
  })
}

const shot = (name: string): string => `./screenshots/${name}.webp`

interface FlowTab {
  id: string
  tab: string
  img: string
  caption: string
  title: string
  desc: string
  points: string[]
}

const FLOWS: FlowTab[] = [
  {
    id: 'practice',
    tab: '刷题与图推',
    img: shot('02-practice-graphic'),
    caption: '题舟 · 专项练习',
    title: '按模块精准筛题，图形题图片选项直接看',
    desc: '按科目、模块、年份、地区或关键词快速组题，支持只刷错题与收藏，随时中断下次接着练。',
    points: [
      '顺序、随机、薄弱项优先三种练习方式，可即时看解析或交卷统一看',
      '图形推理与图文混合题直接显示图片选项，作答和复盘不用来回翻页',
      '键盘快速作答: 数字选选项、回车提交、N 切下一题'
    ]
  },
  {
    id: 'exam',
    tab: '模考与复盘',
    img: shot('03-exam-review'),
    caption: '题舟 · 模考成绩单与逐题复盘',
    title: '整卷限时模考，交卷即出成绩与薄弱点',
    desc: '按原题号整卷计时作答，交卷立刻生成得分、正确率、用时与各模块分布。',
    points: [
      '逐题对照你的作答与参考答案，一眼看出失分集中在哪些题型',
      '一键筛选「仅看错题与未答」，历史模考随时回看',
      '主观题草稿自动保存，避免误关丢失作答'
    ]
  },
  {
    id: 'import',
    tab: '题本导入',
    img: shot('04-knowledge-builder'),
    caption: '题舟 · 知识库工坊',
    title: '自己的 PDF 题本也能变成可刷题库',
    desc: '在桌面版把题本与解析册一起导入，自动识别切题、配对答案、去重，审核后即可离线练习。',
    points: [
      '每道题都可对照原始 PDF 页面核查，避免切错或配错答案',
      '图形推理与待确认题目必须人工确认后才入库',
      '文字类模块效果更好，资料分析图表数字建议逐项核对'
    ]
  },
  {
    id: 'essay',
    tab: '申论作答',
    img: shot('05-shenlun'),
    caption: '题舟 · 申论作答与评分',
    title: '左看材料右写作答，草稿自动留存',
    desc: '沉浸式双栏写作界面，写到一半自动保存；提交后给出清晰的维度评分与改进参考。',
    points: [
      '不配置 AI 也能使用本地评分与完整作答体验',
      '需要更细致的批改建议时，可按需接入自己的模型服务',
      '配合学习报告与复习计划，持续跟进薄弱板块'
    ]
  }
]

const WHY: Array<{ icon: string; title: string; text: string }> = [
  {
    icon: 'open',
    title: '打开就能刷',
    text: '网页版内置 7 万+ 真题与方法文档，不用注册、不用装软件，点开浏览器直接开始。'
  },
  {
    icon: 'calm',
    title: '安静无打扰',
    text: '没有广告弹窗、没有会员诱导、没有课程推送，把屏幕和注意力都留给题目本身。'
  },
  {
    icon: 'ocr',
    title: '题本随手导入',
    text: '买来的纸质或 PDF 题本别再吃灰。桌面版支持导入扫描件，逐页对照核对后再入库。'
  },
  {
    icon: 'offline',
    title: '断网照常学',
    text: '桌面版完全离线可用；网页版与安卓预览版支持下载离线题包，地铁和图书馆也能刷。'
  },
  {
    icon: 'backup',
    title: '记录自己掌握',
    text: '桌面版学习数据全部存在你的电脑里，每日自动备份，换电脑一键打包带走。'
  },
  {
    icon: 'ai',
    title: 'AI 按需开启',
    text: '讲题、学习规划、申论批改全部可选，不开任何模型也不影响刷题、模考与错题复习。'
  }
]

const COMPARE = [
  {
    dim: '广告与收费',
    app: '常见广告、会员解锁与课程推荐',
    tizhou: '免费开源，无广告、无会员'
  },
  {
    dim: '学习记录归属',
    app: '仅存平台云端，受账号与服务限制',
    tizhou: '桌面版全存本机可备份；网页与安卓独立分库且可同步'
  },
  {
    dim: '个人题本导入',
    app: '多为闭源题库，难导入自有资料',
    tizhou: '支持一键获取公共题库，也支持导入个人 PDF 与笔记'
  },
  {
    dim: '离线刷题',
    app: '多数功能依赖持续联网',
    tizhou: '桌面版完全离线，网页与安卓支持离线题包'
  },
  {
    dim: 'AI 辅助方式',
    app: '通常绑定平台内置服务并按量收费',
    tizhou: '完全可选，按需接入，不配置也能完整备考'
  }
]

interface FriendLink {
  name: string
  url: string
  desc?: string
}

const FRIEND_LINKS: FriendLink[] = [
  {
    name: '答岸 · 考公助手',
    url: 'https://kaogong.zalize.com/',
    desc: '答岸 · 考公助手: 在线公考题库、错题拆解与全真模考'
  }
]

function WhyIcon({ name }: { name: string }): React.JSX.Element {
  const paths: Record<string, React.JSX.Element> = {
    open: (
      <>
        <circle cx="12" cy="12" r="8.5" />
        <path d="M10 8.8l5.2 3.2-5.2 3.2z" />
      </>
    ),
    calm: (
      <>
        <path d="M4 17h16" />
        <path d="M6 17a6 6 0 0 1 12 0" />
        <path d="M12 7V5M6.3 9.3L4.9 7.9M17.7 9.3l1.4-1.4" />
      </>
    ),
    ocr: (
      <>
        <path d="M6 3h8.5L19 7.5V21H6z" />
        <path d="M14 3v5h5" />
        <path d="M9 13h6M9 16.5h4" />
      </>
    ),
    offline: (
      <>
        <path d="M2.5 9.5c5.3-5.2 13.7-5.2 19 0" />
        <path d="M6 13c3.5-3.4 8.5-3.4 12 0" />
        <path d="M9.3 16.3c1.6-1.5 3.8-1.5 5.4 0" />
        <circle cx="12" cy="19.3" r="1.1" fill="currentColor" stroke="none" />
        <path d="M3.5 3.5l17 17" />
      </>
    ),
    backup: (
      <>
        <path d="M12 3l7 2.8v5.4c0 4.8-3.4 8.2-7 9.8-3.6-1.6-7-5-7-9.8V5.8z" />
        <path d="M9 11.8l2.1 2.2 4-4.2" />
      </>
    ),
    ai: (
      <>
        <path d="M11 4l1.6 4.6 4.6 1.6-4.6 1.7L11 16.5 9.4 11.9 4.8 10.2 9.4 8.6z" />
        <path d="M18.2 14.6l.9 2.5 2.5.9-2.5.9-.9 2.5-.9-2.5-2.5-.9 2.5-.9z" />
      </>
    )
  }
  return (
    <span className="why-icon" aria-hidden="true">
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.65"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {paths[name]}
      </svg>
    </span>
  )
}

interface ZoomState {
  src: string
  alt: string
}

function Lightbox({ zoom, onClose }: { zoom: ZoomState; onClose: () => void }): React.JSX.Element {
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  return (
    <div
      className="lightbox"
      role="dialog"
      aria-modal="true"
      aria-label="截图放大查看"
      onClick={onClose}
    >
      <button type="button" className="lightbox-close" onClick={onClose} aria-label="关闭大图">
        ×
      </button>
      <img src={zoom.src} alt={zoom.alt} onClick={(event) => event.stopPropagation()} />
    </div>
  )
}

function ShotFrame({
  src,
  alt,
  caption,
  onZoom,
  eager
}: {
  src: string
  alt: string
  caption: string
  onZoom: () => void
  eager?: boolean
}): React.JSX.Element {
  return (
    <figure className="shot-frame">
      <div className="shot-bar" aria-hidden="true">
        <span className="shot-caption">{caption}</span>
        <span className="shot-zoom-hint">点击放大</span>
      </div>
      <button type="button" className="shot-body" onClick={onZoom} aria-label={`放大查看: ${alt}`}>
        <img src={src} alt={alt} loading={eager ? undefined : 'lazy'} />
      </button>
    </figure>
  )
}

function FlowTabs({ onZoom }: { onZoom: (zoom: ZoomState) => void }): React.JSX.Element {
  const [active, setActive] = useState(FLOWS[0]!.id)
  const flow = FLOWS.find((item) => item.id === active) ?? FLOWS[0]!
  return (
    <div className="flow">
      <div className="flow-tabs" role="tablist" aria-label="核心功能">
        {FLOWS.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={item.id === active}
            className={`flow-tab ${item.id === active ? 'active' : ''}`}
            onClick={() => setActive(item.id)}
          >
            {item.tab}
          </button>
        ))}
      </div>
      <div className="flow-body">
        <ShotFrame
          src={flow.img}
          alt={flow.title}
          caption={flow.caption}
          onZoom={() => onZoom({ src: flow.img, alt: flow.title })}
        />
        <div className="flow-info">
          <h3>{flow.title}</h3>
          <p>{flow.desc}</p>
          <ul>
            {flow.points.map((point) => (
              <li key={point}>{point}</li>
            ))}
          </ul>
        </div>
      </div>
    </div>
  )
}

export function App(): React.JSX.Element {
  const [zoom, setZoom] = useState<ZoomState | null>(null)
  const [copiedCmd, setCopiedCmd] = useState(false)
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false)
  const [route, setRoute] = useState(() =>
    resolveRouteFromHash(typeof window !== 'undefined' ? window.location.hash : '')
  )
  const view = route.view
  const [sourceTag] = useState<string>(() => readTrafficSourceTag())
  const downloadCnbHref = resolveTrackedHref(
    release.redirects.downloadCnb,
    release.directDownload.url,
    sourceTag
  )
  const downloadGithubHref = resolveTrackedHref(
    release.redirects.downloadGithub,
    release.releasePages.github,
    sourceTag
  )
  const releasesCnbHref = resolveTrackedHref(
    release.redirects.releasesCnb,
    release.releasePages.cnb,
    sourceTag
  )
  const checksumCnbHref = resolveTrackedHref(
    release.redirects.checksumCnb,
    release.checksumUrls.cnb,
    sourceTag
  )
  const checksumGithubHref = resolveTrackedHref(
    release.redirects.checksumGithub,
    release.checksumUrls.github,
    sourceTag
  )

  useEffect(() => {
    const syncHash = (): void => {
      const next = resolveRouteFromHash(window.location.hash)
      setRoute(next)
      if (next.view === 'guide' || (next.view === 'changelog' && !next.targetVersion)) {
        scrollTopInstant()
      }
    }
    window.addEventListener('hashchange', syncHash)
    return () => window.removeEventListener('hashchange', syncHash)
  }, [])

  useEffect(() => {
    if (view === 'guide') {
      document.title = '用户手册 · 题舟 Tizhou'
    } else if (view === 'changelog') {
      document.title = '更新日志 · 题舟 Tizhou'
    } else {
      document.title = '题舟 Tizhou · 安静高效的开源考公学习工作台'
    }
  }, [view])

  function openGuide(): void {
    if (window.location.hash !== '#guide') {
      window.location.hash = '#guide'
    }
    setRoute({ view: 'guide', targetVersion: null })
    scrollTopInstant()
  }

  function openChangelog(version?: string): void {
    const targetHash = version ? `#changelog-${version}` : '#changelog'
    if (window.location.hash !== targetHash) {
      window.location.hash = targetHash
    }
    setRoute({ view: 'changelog', targetVersion: version ?? null })
    if (!version) {
      scrollTopInstant()
    }
  }

  function backToHome(anchor?: string): void {
    setRoute({ view: 'home', targetVersion: null })
    if (anchor) {
      window.location.hash = anchor
      window.requestAnimationFrame(() => {
        document.getElementById(anchor.replace(/^#/, ''))?.scrollIntoView({
          behavior: 'smooth',
          block: 'start'
        })
      })
    } else {
      window.history.replaceState(null, '', window.location.pathname + window.location.search)
      scrollTopInstant()
    }
  }

  function copyChecksumCommand(): void {
    void navigator.clipboard
      ?.writeText(release.asset.checksumCommand)
      .then(() => {
        setCopiedCmd(true)
        window.setTimeout(() => setCopiedCmd(false), 2000)
      })
      .catch(() => {
        /* 忽略受限环境剪贴板写入失败 */
      })
  }

  return (
    <div className="site">
      <a className="skip-link" href="#top">
        跳到主要内容
      </a>
      <header className="site-header">
        <div className="container header-inner">
          <a
            className="brand"
            href="#top"
            onClick={(e) => {
              if (view !== 'home') {
                e.preventDefault()
                backToHome()
              }
            }}
          >
            <img className="brand-logo" src="./favicon-64.png" alt="" width="28" height="28" />
            <span className="brand-name">题舟</span>
          </a>
          <nav className="site-nav" aria-label="页面导航">
            <a href="#flow" onClick={() => view !== 'home' && backToHome('#flow')}>
              功能
            </a>
            <a href="#why" onClick={() => view !== 'home' && backToHome('#why')}>
              对比
            </a>
            <a href="#start" onClick={() => view !== 'home' && backToHome('#start')}>
              多端下载
            </a>
            <a href="#faq" onClick={() => view !== 'home' && backToHome('#faq')}>
              常见问题
            </a>
            <a
              href="#guide"
              aria-current={view === 'guide' ? 'page' : undefined}
              onClick={(e) => {
                e.preventDefault()
                openGuide()
              }}
            >
              手册
            </a>
            <a
              href="#changelog"
              aria-current={view === 'changelog' ? 'page' : undefined}
              onClick={(e) => {
                e.preventDefault()
                openChangelog()
              }}
            >
              更新日志
            </a>
          </nav>
          <div className="header-links">
            <a
              href="#start"
              className="btn btn-ghost btn-small header-download-btn"
              onClick={(e) => {
                if (view !== 'home') {
                  e.preventDefault()
                  backToHome('#start')
                }
              }}
            >
              下载客户端
            </a>
            <a
              href={release.webApp.url}
              className="btn btn-primary btn-small"
              data-umami-event="seo_cta_click"
              data-umami-event-cta="nav-webapp"
            >
              {release.webApp.label}
            </a>
            <button
              type="button"
              className="mobile-menu-btn"
              aria-label={mobileMenuOpen ? '收起导航菜单' : '展开导航菜单'}
              aria-expanded={mobileMenuOpen}
              onClick={() => setMobileMenuOpen((prev) => !prev)}
            >
              <span aria-hidden="true">{mobileMenuOpen ? '×' : '☰'}</span>
            </button>
          </div>
        </div>
        {mobileMenuOpen && (
          <nav className="mobile-nav-drawer" aria-label="移动端页面导航">
            <a
              href="#flow"
              onClick={() => {
                setMobileMenuOpen(false)
                if (view !== 'home') backToHome('#flow')
              }}
            >
              功能
            </a>
            <a
              href="#why"
              onClick={() => {
                setMobileMenuOpen(false)
                if (view !== 'home') backToHome('#why')
              }}
            >
              对比
            </a>
            <a
              href="#start"
              onClick={() => {
                setMobileMenuOpen(false)
                if (view !== 'home') backToHome('#start')
              }}
            >
              多端下载
            </a>
            <a
              href="#faq"
              onClick={() => {
                setMobileMenuOpen(false)
                if (view !== 'home') backToHome('#faq')
              }}
            >
              常见问题
            </a>
            <a
              href="#guide"
              aria-current={view === 'guide' ? 'page' : undefined}
              onClick={(e) => {
                e.preventDefault()
                setMobileMenuOpen(false)
                openGuide()
              }}
            >
              用户手册
            </a>
            <a
              href="#changelog"
              aria-current={view === 'changelog' ? 'page' : undefined}
              onClick={(e) => {
                e.preventDefault()
                setMobileMenuOpen(false)
                openChangelog()
              }}
            >
              更新日志
            </a>
          </nav>
        )}
      </header>

      <main id="top">
        {view === 'guide' ? (
          <UserGuide onBack={() => backToHome()} onOpenChangelog={() => openChangelog()} />
        ) : view === 'changelog' ? (
          <ChangelogPage
            onBack={() => backToHome()}
            onOpenGuide={() => openGuide()}
            targetVersion={route.targetVersion}
          />
        ) : (
          <>
            {/* 01 · Hero 首屏（宣纸白） */}
            <section className="hero sec-white" id="download" aria-label="产品简介">
              <div className="container hero-inner">
                <div className="hero-copy">
                  <p className="eyebrow">免费开源 · 无广告 · 无会员</p>
                  <h1>
                    题舟
                    <span className="hero-subline">把散落的备考，收在一张安静的书桌上。</span>
                  </h1>
                  <p className="hero-desc">
                    打开浏览器就能刷 7 万+ 真题，手机电脑进度同步。需要完全离线或导入自己的 PDF
                    题本，也可以装上 Windows 桌面版。
                  </p>
                  <div className="dl-buttons">
                    <a
                      className="btn btn-primary"
                      href={release.webApp.url}
                      data-umami-event="seo_cta_click"
                      data-umami-event-cta="hero-webapp"
                    >
                      立即在线刷题
                    </a>
                    <a
                      className="btn btn-ghost"
                      href={downloadCnbHref}
                      data-umami-event="seo_cta_click"
                      data-umami-event-cta="hero-download-win-cnb"
                    >
                      下载 Windows 版
                    </a>
                    {release.androidPreview.enabled && (
                      <a
                        className="hero-inline-link"
                        href={release.androidPreview.url}
                        download={release.androidPreview.fileName}
                        data-umami-event="seo_cta_click"
                        data-umami-event-cta="hero-download-apk"
                      >
                        Android 预览版 ({release.androidPreview.sizeHint})
                      </a>
                    )}
                  </div>
                  <p className="hero-meta">
                    <span className="num">v{release.version}</span> · 网页 / Windows / Android ·{' '}
                    <a
                      href="#changelog"
                      onClick={(e) => {
                        e.preventDefault()
                        openChangelog()
                      }}
                    >
                      更新日志
                    </a>
                  </p>
                </div>
                <ShotFrame
                  src={shot('01-dashboard')}
                  alt="题舟今日工作台: 学习日历热力图与待复习概览"
                  caption="题舟 · 今日工作台"
                  eager
                  onZoom={() => setZoom({ src: shot('01-dashboard'), alt: '今日工作台大图' })}
                />
              </div>
            </section>

            {/* 02 · 核心流程（暖麻纸） */}
            <section className="section sec-linen" id="flow" aria-labelledby="flow-heading">
              <div className="container">
                <h2 id="flow-heading">从刷题到复盘，一步一步稳稳推进</h2>
                <p className="section-desc">
                  真实应用界面，覆盖专项练习、整卷模考、题本导入与申论写作。点击截图可放大查看。
                </p>
                <FlowTabs onZoom={setZoom} />
              </div>
            </section>

            {/* 03 · 为什么选题舟（宣纸白） */}
            <section className="section sec-white" id="why" aria-labelledby="why-heading">
              <div className="container">
                <h2 id="why-heading">少一点打扰，多一点掌控感</h2>
                <p className="section-desc">
                  专注把刷题、复盘和资料整理做扎实，不靠弹窗和收费墙留住你。
                </p>
                <div className="why-grid">
                  {WHY.map((item) => (
                    <div className="why-card" key={item.title}>
                      <WhyIcon name={item.icon} />
                      <h3>{item.title}</h3>
                      <p>{item.text}</p>
                    </div>
                  ))}
                </div>
                <div className="compare-wrap">
                  <table className="compare">
                    <thead>
                      <tr>
                        <th>对比维度</th>
                        <th>常见刷题 App</th>
                        <th>题舟</th>
                      </tr>
                    </thead>
                    <tbody>
                      {COMPARE.map((row) => (
                        <tr key={row.dim}>
                          <td className="cmp-dim" data-label="对比维度">
                            {row.dim}
                          </td>
                          <td data-label="常见刷题 App">{row.app}</td>
                          <td className="highlight" data-label="题舟">
                            {row.tizhou}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </section>

            {/* 04 · 三步开始与多端下载（暖麻纸） */}
            <section className="section sec-linen" id="start" aria-labelledby="start-heading">
              <div className="container">
                <h2 id="start-heading">选择适合你的方式，马上开始</h2>
                <p className="section-desc">
                  想立刻开刷就点网页版；需要完全离线或导入个人 PDF 题本，再装 Windows 桌面版。
                </p>
                <div className="platform-grid">
                  <article className="platform-card platform-primary">
                    <span className="pf-tag">推荐先试</span>
                    <h3>网页版（免安装）</h3>
                    <p>
                      手机、平板和电脑浏览器打开即刷，内置 7 万+
                      真题与方法文档，支持跨设备同步与离线题包。
                    </p>
                    <div className="pf-acts">
                      <a
                        className="btn btn-primary btn-small"
                        href={release.webApp.url}
                        data-umami-event="seo_cta_click"
                        data-umami-event-cta="card-webapp"
                      >
                        打开网页版
                      </a>
                    </div>
                  </article>
                  <article className="platform-card">
                    <span className="pf-meta num">
                      v{release.version} · {release.asset.sizeHint}
                    </span>
                    <h3>Windows 桌面版</h3>
                    <p>
                      {release.platform}。数据全部存本机，断网照常学，支持导入个人 PDF
                      题本并一键拉取公共真题库。
                    </p>
                    <div className="pf-acts">
                      <a
                        className="btn btn-ghost btn-small"
                        href={downloadCnbHref}
                        data-umami-event="seo_cta_click"
                        data-umami-event-cta="card-download-win-cnb"
                      >
                        国内高速下载
                      </a>
                      <a
                        className="hero-inline-link"
                        href={downloadGithubHref}
                        data-umami-event="seo_cta_click"
                        data-umami-event-cta="card-download-win-github"
                      >
                        GitHub 源
                      </a>
                    </div>
                  </article>
                  {release.androidPreview.enabled && (
                    <article className="platform-card">
                      <span className="pf-meta num">
                        {release.androidPreview.badge} · {release.androidPreview.sizeHint}
                      </span>
                      <h3>Android 客户端</h3>
                      <p>
                        {release.androidPreview.minAndroid}
                        。与网页版进度和题库互通，支持离线题包与触觉反馈。iOS 推荐用 Safari
                        添加到主屏幕。
                      </p>
                      <div className="pf-acts">
                        <a
                          className="btn btn-ghost btn-small"
                          href={release.androidPreview.url}
                          download={release.androidPreview.fileName}
                          data-umami-event="seo_cta_click"
                          data-umami-event-cta="card-download-apk"
                        >
                          下载 APK
                        </a>
                      </div>
                    </article>
                  )}
                </div>

                <p className="smart-strip">
                  Windows 首次安装若提示「未知发布者」，点击「<strong>更多信息</strong>」再选「
                  <strong>仍要运行</strong>」即可，只需放行一次。
                </p>

                <details className="dev-accordion">
                  <summary>开发者与技术说明（校验值、开源协议、本地存储与源码仓库）</summary>
                  <div className="dev-body">
                    <p>
                      <strong>完整性校验:</strong> Windows 安装包校验清单见{' '}
                      <a href={checksumCnbHref}>{release.asset.checksumFile}（CNB 国内源）</a> 或{' '}
                      <a href={checksumGithubHref}>GitHub Releases</a>。下载后可在终端执行:
                    </p>
                    <div className="checksum-row">
                      <code>{release.asset.checksumCommand}</code>
                      <button type="button" className="copy-cmd-btn" onClick={copyChecksumCommand}>
                        {copiedCmd ? '已复制' : '复制命令'}
                      </button>
                    </div>
                    {release.androidPreview.enabled && (
                      <p>
                        <strong>Android APK SHA-256</strong> ({release.androidPreview.fileName}):{' '}
                        <code className="inline-hash">{release.androidPreview.sha256}</code>
                      </p>
                    )}
                    <p>
                      <strong>架构与隐私:</strong> MIT 开源协议，无遥测、无广告。桌面端采用本机
                      SQLite 学习库 + Markdown 题库双存储；仅「扫描版 PDF 导入」需 Python
                      OCR（未安装时应用会自动按需下载独立运行时）；自备模型 API Key 经系统加密存储。
                    </p>
                    <p className="dev-links">
                      <a href="https://github.com/nghqqa/tizhou">GitHub 仓库</a>
                      <a href="https://cnb.cool/nghqqa/tizhou">CNB 镜像</a>
                      <a href={releasesCnbHref}>全部版本与校验文件</a>
                      <a href="https://github.com/nghqqa/tizhou/issues">反馈问题</a>
                    </p>
                  </div>
                </details>
              </div>
            </section>

            {/* 05 · 常见问题（宣纸白） */}
            <section className="section sec-white" id="faq" aria-labelledby="faq-heading">
              <div className="container faq-container">
                <h2 id="faq-heading">常见问题</h2>
                <div className="faq">
                  {FAQ.map((item) => (
                    <details key={item.q}>
                      <summary>{item.q}</summary>
                      <p>{item.a}</p>
                    </details>
                  ))}
                </div>
              </div>
            </section>
          </>
        )}
      </main>

      <footer className="site-footer">
        <div className="container footer-inner">
          <div className="footer-brand">
            <img className="brand-logo" src="./favicon-64.png" alt="" width="34" height="34" />
            <div>
              <strong>题舟 Tizhou</strong>
              <p>题海行舟，终将上岸。</p>
            </div>
          </div>
          <nav className="footer-links" aria-label="项目链接">
            <a href={release.webApp.url}>在线刷题</a>
            <a href={downloadCnbHref}>Windows 版</a>
            {release.androidPreview.enabled && (
              <a href={release.androidPreview.url} download={release.androidPreview.fileName}>
                Android 预览版
              </a>
            )}
            <a
              href="#guide"
              onClick={(e) => {
                e.preventDefault()
                openGuide()
              }}
            >
              用户手册
            </a>
            <a
              href="#changelog"
              onClick={(e) => {
                e.preventDefault()
                openChangelog()
              }}
            >
              更新日志
            </a>
            <a href="https://github.com/nghqqa/tizhou">GitHub</a>
            <a href="https://cnb.cool/nghqqa/tizhou">CNB</a>
            <a href="https://github.com/nghqqa/tizhou/issues">反馈</a>
          </nav>
          {FRIEND_LINKS.length > 0 && (
            <nav className="footer-friends" aria-label="友情链接">
              <span className="footer-friends-label">友情链接</span>
              <div className="footer-friends-list">
                {FRIEND_LINKS.map((item) => (
                  <a
                    key={item.url}
                    href={item.url}
                    target="_blank"
                    rel="noopener"
                    title={item.desc}
                  >
                    {item.name}
                  </a>
                ))}
              </div>
            </nav>
          )}
          <div className="footer-meta">
            <p className="num">
              MIT License · v{release.version} · {release.platform}
            </p>
            {release.icp && <p>{release.icp}</p>}
          </div>
        </div>
      </footer>

      {zoom && <Lightbox zoom={zoom} onClose={() => setZoom(null)} />}
    </div>
  )
}
