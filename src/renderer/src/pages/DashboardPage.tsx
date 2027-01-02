import { useState } from 'react'
import { Button, Input, ProgressBar } from '@fluentui/react-components'
import {
  ArrowRightIcon,
  BookOpenTextIcon,
  BrainIcon,
  CalendarCheckIcon,
  DownloadSimpleIcon,
  ExamIcon,
  FolderOpenIcon,
  LightningIcon,
  PlayIcon,
  TargetIcon,
  UserCircleIcon
} from '@phosphor-icons/react'
import { useNavigate } from 'react-router-dom'
import { formatBytes, formatDate } from '../api'
import { SpeedCalcWarmupDialog } from '../components/SpeedCalcWarmupDialog'
import { Section } from '../components/ui'
import {
  buildDashboardTodayPlan,
  buildPracticeRoute,
  findWeakestSubject,
  getSubjectLabel,
  type DashboardTodayPlan
} from '../services/dashboard-helpers'
import { computeExamCountdown } from '../services/study-helpers'
import { STORAGE_KEYS } from '../services/storage-keys'
import { useAuthStore } from '../services/auth-store'
import { useAppStore } from '../store'
import { getCapabilities } from '../transport'
import {
  planItemActionLabel,
  planItemRoute,
  type DashboardData,
  type Subject
} from '@shared/contracts'

const DAILY_QUOTES = [
  '不积跬步，无以至千里',
  '学然后知不足，教然后知困',
  '博学之，审问之，慎思之，明辨之，笃行之',
  '业精于勤，荒于嬉',
  '锲而不舍，金石可镂',
  '千里之行，始于足下',
  '温故而知新，可以为师矣'
]

function getQuote(): string {
  return DAILY_QUOTES[new Date().getDate() % DAILY_QUOTES.length]!
}

function formatToday(): string {
  const now = new Date()
  const weeks = ['日', '一', '二', '三', '四', '五', '六']
  return `${now.getMonth() + 1} 月 ${now.getDate()} 日 · 星期${weeks[now.getDay()]}`
}

function currentPlanDay(startDate: string, durationDays: number): number {
  const matched = /^(\d{4})-(\d{2})-(\d{2})$/.exec(startDate.trim())
  const parsed = matched
    ? new Date(Number(matched[1]), Number(matched[2]) - 1, Number(matched[3]))
    : new Date(startDate)
  if (Number.isNaN(parsed.getTime())) return 1
  const startMs = new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate()).getTime()
  const nowDate = new Date()
  const todayMs = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate()).getTime()
  const offset = Math.floor((todayMs - startMs) / 86_400_000) + 1
  return Math.max(1, Math.min(durationDays, offset))
}

function formatLocalDateKey(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(
    date.getDate()
  ).padStart(2, '0')}`
}

function buildCalendar(
  dashboard: DashboardData
): Array<{ date: string; attempts: number; accuracy: number; isToday: boolean }> {
  const activityMap = new Map(dashboard.activity.map((item) => [item.date, item]))
  const cells: Array<{ date: string; attempts: number; accuracy: number; isToday: boolean }> = []
  const today = new Date()
  for (let offset = 13; offset >= 0; offset -= 1) {
    const date = new Date(today)
    date.setDate(today.getDate() - offset)
    // 本地日期键与后端 date(created_at,'localtime') 聚合同口径：toISOString 会取 UTC 日期，
    // 北京时间 00:00~08:00 间打开首页时"今天"会被标到昨天
    const dateStr = formatLocalDateKey(date)
    const activity = activityMap.get(dateStr)
    cells.push({
      date: dateStr,
      attempts: activity?.attempts ?? 0,
      accuracy: activity?.accuracy ?? 0,
      isToday: offset === 0
    })
  }
  return cells
}

/* ── 今日指标带（3 列自然排布，无重复到期复习与连续天数） ──────── */
function StatStrip({
  dashboard,
  plan
}: {
  dashboard: DashboardData
  plan: DashboardTodayPlan
}): React.JSX.Element {
  const { dailyGoal } = plan
  return (
    <div className="stat-strip dashboard-stats">
      <div className="stat-strip-item">
        <span className="stat-strip-label">今日已完成</span>
        <strong className="stat-strip-value">
          {dailyGoal.completed}
          <small> / {dailyGoal.target} 题</small>
        </strong>
        <progress
          className={`stat-strip-progress${dailyGoal.achieved ? ' is-complete' : ''}`}
          value={Math.min(dailyGoal.completed, dailyGoal.target)}
          max={dailyGoal.target}
          aria-label={`今日已完成 ${dailyGoal.completed} / ${dailyGoal.target} 题`}
        />
        <span className="stat-strip-detail">{dailyGoal.detail}</span>
      </div>
      <div className="stat-strip-item">
        <span className="stat-strip-label">累计正确率</span>
        <strong className="stat-strip-value">
          {dashboard.accuracy}
          <small>%</small>
        </strong>
        <span className="stat-strip-detail">{plan.accuracyDetail}</span>
      </div>
      <div className="stat-strip-item">
        <span className="stat-strip-label">今日投入</span>
        <strong className="stat-strip-value">
          {dashboard.todayMinutes}
          <small> 分钟</small>
        </strong>
        <span className="stat-strip-detail">{plan.minutesDetail}</span>
      </div>
    </div>
  )
}

/* ── 训练节奏（连续学习天数唯一展示位） ──────────────────────── */
function TrainingRhythm({ dashboard }: { dashboard: DashboardData }): React.JSX.Element {
  const cells = buildCalendar(dashboard)
  const hasData = cells.some((c) => c.attempts > 0)
  const maxAttempts = Math.max(...cells.map((c) => c.attempts), 1)
  const lastTrained = cells.filter((c) => c.attempts > 0).pop()
  return (
    <Section
      title="训练节奏"
      description={`连续 ${dashboard.studyStreak} 天${lastTrained ? ` · 最近 ${lastTrained.attempts} 题` : ' · 尚未开始'}`}
    >
      <div className="calendar-strip" role="img" aria-label="近14天训练节奏">
        {cells.map((cell) => {
          const intensity = cell.attempts > 0 ? Math.max(0.3, cell.attempts / maxAttempts) : 0
          const cls = [
            'calendar-cell',
            cell.isToday
              ? 'calendar-cell-today'
              : cell.attempts > 0
                ? 'calendar-cell-active'
                : 'calendar-cell-empty'
          ].join(' ')
          return (
            <div
              key={cell.date}
              className={cls}
              style={cell.attempts > 0 && !cell.isToday ? { opacity: intensity } : undefined}
              title={`${cell.date} · ${cell.attempts} 题${cell.accuracy ? ` · 正确率 ${cell.accuracy}%` : ' · 未训练'}`}
            >
              <span className="calendar-cell-num">{cell.attempts || ''}</span>
              <span className="calendar-cell-day">{Number(cell.date.slice(8))}</span>
            </div>
          )
        })}
      </div>
      <div className="calendar-axis">
        <span>14 天前</span>
        <span>7 天前</span>
        <span>今天</span>
      </div>
      {!hasData && (
        <div className="empty-compact" style={{ marginTop: 8 }}>
          <span>
            {dashboard.totalQuestions > 0
              ? '完成第一组训练后开始记录'
              : getCapabilities().knowledgeBuilder
                ? '导入题库并完成训练后开始记录'
                : '题库就绪并完成训练后开始记录'}
          </span>
        </div>
      )}
    </Section>
  )
}

/* ── 科目掌握（移除与首页推荐重复的补强按钮与底部重复复习链接） ── */
function SubjectMastery({
  dashboard,
  recommendedSubject
}: {
  dashboard: DashboardData
  recommendedSubject?: Subject
}): React.JSX.Element {
  const navigate = useNavigate()
  const weakest = findWeakestSubject(dashboard)
  const hasData = dashboard.subjectMastery.some((item) => item.attempts > 0)
  const sorted = [...dashboard.subjectMastery].sort((a, b) => {
    if (a.attempts === 0 && b.attempts === 0) return 0
    if (a.attempts === 0) return 1
    if (b.attempts === 0) return -1
    return a.accuracy - b.accuracy
  })

  if (!hasData) {
    return (
      <Section title="科目掌握" description="能力画像来自真实作答">
        <div className="empty-compact">
          <TargetIcon size={22} className="muted" aria-hidden />
          <div>
            <strong>
              {dashboard.totalQuestions > 0
                ? '完成第一组训练，开始建立能力画像'
                : getCapabilities().knowledgeBuilder
                  ? '导入题库后开始建立能力画像'
                  : '题库就绪后开始建立能力画像'}
            </strong>
            <p>系统根据正确率和错题自动生成各科目掌握度。</p>
          </div>
        </div>
        <div className="mastery-actions">
          {dashboard.totalQuestions > 0 ? (
            <button type="button" className="mastery-action" onClick={() => navigate('/diagnosis')}>
              能力诊断 <ArrowRightIcon size={12} aria-hidden />
            </button>
          ) : getCapabilities().knowledgeBuilder ? (
            <button
              type="button"
              className="mastery-action"
              onClick={() => navigate('/knowledge-builder')}
            >
              前往知识库工坊 <ArrowRightIcon size={12} aria-hidden />
            </button>
          ) : null}
        </div>
      </Section>
    )
  }

  const hasOtherSubjectAction = sorted.some((item) => item.subject !== recommendedSubject)

  return (
    <Section
      title="科目掌握"
      description={
        weakest
          ? weakest.subject === recommendedSubject
            ? `「${weakest.label}」当前正确率最低，已在上方优先推荐。`
            : `「${weakest.label}」掌握度最低，建议优先补强。`
          : undefined
      }
    >
      <div className="mastery-list">
        {sorted.map((item) => {
          const label = getSubjectLabel(item.subject)
          const isWeak = weakest?.subject === item.subject
          const isRecommended = recommendedSubject === item.subject
          const rowClass = [
            'mastery-row',
            isWeak ? 'mastery-row-weak' : '',
            hasOtherSubjectAction ? '' : 'is-two-col'
          ]
            .filter(Boolean)
            .join(' ')
          return (
            <div className={rowClass} key={item.subject}>
              <div className="mastery-info">
                <strong>
                  {label}
                  {isWeak && <span className="mastery-tag">优先补强</span>}
                </strong>
                <span className="mastery-detail">{item.attempts} 次作答</span>
              </div>
              <div className="mastery-bar-wrap">
                <div className="mastery-bar">
                  <div className="mastery-bar-fill" style={{ width: `${item.accuracy}%` }} />
                </div>
                <span className="mastery-percent">{item.accuracy}%</span>
              </div>
              {!isRecommended ? (
                <button
                  type="button"
                  className="mastery-action"
                  aria-label={`训练${label}`}
                  onClick={() =>
                    navigate(
                      buildPracticeRoute({
                        count: 10,
                        subject: item.subject
                      })
                    )
                  }
                >
                  训练 <ArrowRightIcon size={12} aria-hidden />
                </button>
              ) : hasOtherSubjectAction ? (
                <span className="mastery-recommended-note">上方已推荐</span>
              ) : null}
            </div>
          )
        })}
      </div>
      <div className="mastery-actions">
        <button type="button" className="mastery-action" onClick={() => navigate('/diagnosis')}>
          能力诊断 <ArrowRightIcon size={12} aria-hidden />
        </button>
      </div>
    </Section>
  )
}

/* ── 首页 ──────────────────────────────────────────────── */
export function DashboardPage(): React.JSX.Element {
  const navigate = useNavigate()
  const data = useAppStore((state) => state.data)!
  const docBuckets = data.runtime ? data.vault.documentBuckets : undefined
  const refresh = useAppStore((state) => state.refreshDashboard)
  const updateSettings = useAppStore((state) => state.updateSettings)
  const publicBankStatus = useAppStore((state) => state.publicBankStatus)
  const startPublicBankImport = useAppStore((state) => state.startPublicBankImport)
  const cancelPublicBankImport = useAppStore((state) => state.cancelPublicBankImport)
  const capabilities = getCapabilities()
  const dashboard = data.dashboard
  const countdown = computeExamCountdown(data.settings.examGoalDate)
  const [editingGoal, setEditingGoal] = useState(false)
  const [warmupOpen, setWarmupOpen] = useState(false)
  const [goalNameDraft, setGoalNameDraft] = useState(data.settings.examGoalName ?? '')
  const [goalDateDraft, setGoalDateDraft] = useState(data.settings.examGoalDate ?? '')
  const authAvailable = useAuthStore((state) => state.available)
  const authIdentity = useAuthStore((state) => state.identity)
  const hasRecoveryCode = useAuthStore((state) => state.hasRecoveryCode)
  const cumulativeAttempts = dashboard.subjectMastery.reduce((sum, item) => sum + item.attempts, 0)
  const todayKey = formatLocalDateKey(new Date())
  const [guestTipDismissed, setGuestTipDismissed] = useState(() => {
    try {
      return window.localStorage.getItem(STORAGE_KEYS.guestReminderDismissedDate) === todayKey
    } catch {
      return false
    }
  })
  const [publicBankBannerDismissed, setPublicBankBannerDismissed] = useState(() => {
    try {
      return window.localStorage.getItem(STORAGE_KEYS.publicBankBannerDismissedDate) === todayKey
    } catch {
      return false
    }
  })
  const showDesktopPublicBankBanner =
    capabilities.localVault &&
    Boolean(
      publicBankStatus?.running ||
      publicBankStatus?.error ||
      (data.vault.isBuiltin && !publicBankBannerDismissed)
    )
  // E2E 专用（窗口 query 携带 e2e=1 时出现）：触发一次渲染期异常，验证错误边界
  const e2eMode = new URLSearchParams(window.location.search).get('e2e') === '1'
  const [e2eCrash, setE2eCrash] = useState(false)
  if (e2eMode && e2eCrash) throw new Error('E2E：模拟页面渲染崩溃')

  const plan = buildDashboardTodayPlan(dashboard, {
    canBuildKnowledge: getCapabilities().knowledgeBuilder
  })
  const isEmptyBank = plan.state === 'empty-bank'

  return (
    <div className="page">
      {/* E2E 专用：模拟页面渲染崩溃，验证错误边界（仅 e2e=1 窗口出现） */}
      {e2eMode && (
        <button type="button" data-testid="e2e-crash" onClick={() => setE2eCrash(true)}>
          e2e-crash
        </button>
      )}
      {/* 页头 */}
      <div className="dash-header">
        <div className="dash-header-info">
          <div className="dash-header-top">
            <span className="dash-date">{formatToday()}</span>
            {authAvailable && (
              <button
                type="button"
                data-testid="dashboard-account-entry"
                className={`dash-account-pill${authIdentity?.kind === 'user' ? ' is-signed-in' : ' is-guest'}`}
                title={
                  authIdentity?.kind === 'user'
                    ? `${authIdentity.email ?? '已登录'} · 管理账号与云同步`
                    : '登录或注册账号，访客刷题记录会自动合并并跨设备同步'
                }
                onClick={() => navigate('/account')}
              >
                <UserCircleIcon
                  size={15}
                  weight={authIdentity?.kind === 'user' ? 'fill' : 'regular'}
                  aria-hidden
                />
                <span className="dash-account-pill-label">
                  {authIdentity?.kind === 'user'
                    ? (authIdentity.email ?? '已登录')
                    : '访客 · 登录 / 注册'}
                </span>
              </button>
            )}
          </div>
          <h1 className="dash-quote">{getQuote()}</h1>
          <p className="dash-subtitle">
            {dashboard.totalQuestions > 0
              ? `知识库 ${dashboard.totalQuestions} 道题`
              : getCapabilities().knowledgeBuilder
                ? '先导入题库，再开始训练'
                : '在线题库准备中'}
          </p>
          <div className="dash-countdown-row">
            {editingGoal ? (
              <div className="dash-countdown-form">
                <Input
                  size="small"
                  value={goalNameDraft}
                  onChange={(_, d) => setGoalNameDraft(d.value)}
                  placeholder="考试名称（如 2027 国考）"
                />
                <Input
                  size="small"
                  type="date"
                  value={goalDateDraft}
                  onChange={(_, d) => setGoalDateDraft(d.value)}
                />
                <Button
                  size="small"
                  appearance="primary"
                  onClick={() => {
                    void updateSettings({
                      examGoalName: goalNameDraft.trim(),
                      examGoalDate: goalDateDraft.trim()
                    })
                    setEditingGoal(false)
                  }}
                >
                  保存
                </Button>
                <Button size="small" appearance="subtle" onClick={() => setEditingGoal(false)}>
                  取消
                </Button>
              </div>
            ) : countdown ? (
              <button
                type="button"
                className={`dash-countdown-pill${countdown.status === 'today' ? ' is-today' : ''}`}
                title="点击修改目标考试倒计时"
                onClick={() => {
                  setGoalNameDraft(data.settings.examGoalName ?? '')
                  setGoalDateDraft(data.settings.examGoalDate ?? '')
                  setEditingGoal(true)
                }}
              >
                <CalendarCheckIcon size={13} aria-hidden />
                {countdown.status === 'upcoming'
                  ? `距 ${data.settings.examGoalName || '目标考试'} 还有 ${countdown.daysLeft} 天`
                  : countdown.status === 'today'
                    ? `${data.settings.examGoalName || '目标考试'} · 就是今天`
                    : `${data.settings.examGoalName || '目标考试'} 已过 ${Math.abs(countdown.daysLeft)} 天`}
              </button>
            ) : (
              <button
                type="button"
                className="dash-countdown-pill is-unset"
                onClick={() => {
                  setGoalNameDraft(data.settings.examGoalName ?? '')
                  setGoalDateDraft(data.settings.examGoalDate ?? '')
                  setEditingGoal(true)
                }}
              >
                <CalendarCheckIcon size={13} aria-hidden />
                设置目标考试倒计时
              </button>
            )}
          </div>
        </div>
      </div>

      {/* 访客防丢轻提醒：网页端/App 端匿名刷满 10 题且尚未绑定账号或生成恢复码时温和提醒 */}
      {authAvailable &&
        authIdentity?.kind === 'guest' &&
        !hasRecoveryCode &&
        !guestTipDismissed &&
        (cumulativeAttempts >= 10 || dashboard.wrongQuestions > 0 || dashboard.dueReviews > 0) && (
          <div className="guest-sync-banner" role="status">
            <div className="guest-sync-banner-copy">
              <strong>
                当前为访客模式
                {cumulativeAttempts > 0 ? `（已记录 ${cumulativeAttempts} 次作答）` : ''}
              </strong>
              <span>绑定邮箱或保存恢复码可跨设备同步，避免清理浏览器缓存后丢失刷题记录。</span>
            </div>
            <div className="guest-sync-banner-actions">
              <Button appearance="primary" size="small" onClick={() => navigate('/account')}>
                去绑定 / 备份
              </Button>
              <Button
                appearance="subtle"
                size="small"
                onClick={() => {
                  setGuestTipDismissed(true)
                  try {
                    window.localStorage.setItem(STORAGE_KEYS.guestReminderDismissedDate, todayKey)
                  } catch {
                    // 忽略受限存储
                  }
                }}
              >
                今天不再提醒
              </Button>
            </div>
          </div>
        )}

      {/* 桌面端公共真题库一键导入条：首次使用内置 8 道示例题或正在后台下载导入时展示 */}
      {showDesktopPublicBankBanner && (
        <div className="guest-sync-banner" role="status" data-testid="desktop-public-bank-banner">
          <div className="guest-sync-banner-copy" style={{ flex: 1 }}>
            <strong>
              {publicBankStatus?.running
                ? '正在导入线上公共真题库'
                : publicBankStatus?.installedBank
                  ? `已缓存公共真题库（${publicBankStatus.installedBank.questionCount} 题 · ${publicBankStatus.installedBank.documentCount} 文档）`
                  : '当前使用 8 题内置入门示例，可一键导入线上 7 万+ 真题库'}
            </strong>
            <span>
              {publicBankStatus?.running
                ? `${publicBankStatus.message ?? '处理中…'}${
                    publicBankStatus.downloadedBytes !== undefined && publicBankStatus.totalBytes
                      ? `（${formatBytes(publicBankStatus.downloadedBytes)} / ${formatBytes(publicBankStatus.totalBytes)}）`
                      : ''
                  }`
                : publicBankStatus?.error
                  ? publicBankStatus.error
                  : '先下载题库主体即可开始刷题，行测、申论真题及知识方法文档的配图随后在后台自动补齐，导入后离线全量可用。'}
            </span>
            {publicBankStatus?.running && (
              <ProgressBar
                value={
                  typeof publicBankStatus.progress === 'number'
                    ? publicBankStatus.progress / 100
                    : undefined
                }
                style={{ marginTop: 6 }}
              />
            )}
          </div>
          <div className="guest-sync-banner-actions">
            {publicBankStatus?.running ? (
              <Button
                appearance="secondary"
                size="small"
                onClick={() => void cancelPublicBankImport()}
              >
                取消导入
              </Button>
            ) : (
              <>
                <Button
                  appearance="primary"
                  size="small"
                  icon={<DownloadSimpleIcon />}
                  data-testid="dashboard-import-public-bank"
                  onClick={() => void startPublicBankImport(false)}
                >
                  {publicBankStatus?.installedBank ? '一键启用公共题库' : '一键导入公共题库'}
                </Button>
                <Button appearance="subtle" size="small" onClick={() => navigate('/settings')}>
                  题库管理
                </Button>
                {data.vault.isBuiltin && !publicBankStatus?.error && (
                  <Button
                    appearance="subtle"
                    size="small"
                    onClick={() => {
                      setPublicBankBannerDismissed(true)
                      try {
                        window.localStorage.setItem(
                          STORAGE_KEYS.publicBankBannerDismissedDate,
                          todayKey
                        )
                      } catch {
                        /* 忽略受限存储 */
                      }
                    }}
                  >
                    今天不再提醒
                  </Button>
                )}
              </>
            )}
          </div>
        </div>
      )}

      {/* 今日任务主区（唯一主训练入口 + 唯一到期复习入口 + 速算热身次要操作） */}
      <div className="today-task">
        <div className="today-task-info">
          <div className="today-task-label-row">
            <span className="today-task-label">{plan.eyebrow}</span>
            {plan.noDueReviewNote && (
              <span className="today-task-review-note">{plan.noDueReviewNote}</span>
            )}
          </div>
          <strong className="today-task-subject">{plan.headline}</strong>
          <span className="today-task-detail">{plan.detail}</span>
        </div>
        <div className="today-task-actions">
          <Button
            appearance="primary"
            icon={isEmptyBank ? <BookOpenTextIcon weight="fill" /> : <PlayIcon weight="fill" />}
            onClick={() => navigate(plan.primaryAction.to)}
          >
            {plan.primaryAction.label}
          </Button>
          {plan.secondaryImportAction && (
            <Button
              appearance="secondary"
              icon={<FolderOpenIcon />}
              onClick={() => navigate(plan.secondaryImportAction!.to)}
            >
              {plan.secondaryImportAction.label}
            </Button>
          )}
          {plan.dueReviewAction && (
            <Button
              appearance="secondary"
              icon={<CalendarCheckIcon />}
              onClick={() => navigate(plan.dueReviewAction!.to)}
            >
              {plan.dueReviewAction.label}
            </Button>
          )}
          <Button appearance="subtle" icon={<LightningIcon />} onClick={() => setWarmupOpen(true)}>
            2 分钟速算热身
          </Button>
        </div>
      </div>

      {/* 统计带 */}
      <StatStrip dashboard={dashboard} plan={plan} />

      {/* 节奏 + 掌握 */}
      <div className="dashboard-grid">
        <TrainingRhythm dashboard={dashboard} />
        <SubjectMastery dashboard={dashboard} recommendedSubject={plan.recommendedSubject} />
      </div>

      {/* 继续进行 + 最近作答 */}
      <div className="grid two">
        <Section title="继续进行">
          {dashboard.activeExam ? (
            (() => {
              const activeAnsweredCount = Object.values(dashboard.activeExam.answers).filter(
                (entry) => entry.answer.some((value) => value.trim())
              ).length
              return (
                <div>
                  <div className="data-row">
                    <div>
                      <strong>{dashboard.activeExam.title}</strong>
                      <span>
                        已答 {activeAnsweredCount} / {dashboard.activeExam.questionIds.length} 题
                      </span>
                    </div>
                    <ExamIcon size={20} className="accent" aria-hidden />
                  </div>
                  <ProgressBar
                    value={
                      dashboard.activeExam.questionIds.length > 0
                        ? activeAnsweredCount / dashboard.activeExam.questionIds.length
                        : 0
                    }
                    style={{ marginTop: 10 }}
                  />
                  <button
                    type="button"
                    className="mastery-action"
                    style={{ marginTop: 10 }}
                    onClick={() => navigate('/exam/run')}
                  >
                    继续模考 <ArrowRightIcon size={12} aria-hidden />
                  </button>
                </div>
              )
            })()
          ) : dashboard.activePlan ? (
            (() => {
              const activePlan = dashboard.activePlan!
              const todayDay = currentPlanDay(activePlan.startDate, activePlan.durationDays)
              const undone = activePlan.items.filter((item) => !item.done)
              const nextItem = undone.find((item) => item.day === todayDay) ?? undone[0]
              return (
                <div>
                  <div className="data-row">
                    <div>
                      <strong>{activePlan.title}</strong>
                      <span>
                        {nextItem
                          ? `下一步：第 ${nextItem.day} 天 · ${nextItem.title}（${nextItem.completed}/${nextItem.target}）`
                          : activePlan.focus.join(' · ')}
                      </span>
                    </div>
                    <BrainIcon size={20} className="accent" aria-hidden />
                  </div>
                  <ProgressBar
                    value={
                      activePlan.items.filter((i) => i.done).length /
                      Math.max(1, activePlan.items.length)
                    }
                    style={{ marginTop: 10 }}
                  />
                  <div className="button-row" style={{ marginTop: 10 }}>
                    {nextItem && (
                      <Button
                        size="small"
                        appearance="primary"
                        onClick={() => navigate(planItemRoute(nextItem, docBuckets))}
                      >
                        {planItemActionLabel(nextItem, docBuckets)}
                      </Button>
                    )}
                    <button
                      type="button"
                      className="mastery-action"
                      onClick={() => navigate('/diagnosis')}
                    >
                      查看计划 <ArrowRightIcon size={12} aria-hidden />
                    </button>
                  </div>
                  <span className="muted" style={{ display: 'block', marginTop: 6, fontSize: 12 }}>
                    刷题 / 复习 / 变式 / 阅读打卡将自动同步进度
                  </span>
                </div>
              )
            })()
          ) : isEmptyBank ? (
            <div className="empty-compact">
              <span>
                {getCapabilities().knowledgeBuilder
                  ? '导入题库后可在此续练模考或学习计划'
                  : '当前题库暂无可用题目，请稍后刷新或联系管理员发布题库'}
              </span>
              {getCapabilities().knowledgeBuilder && (
                <button
                  type="button"
                  className="mastery-action"
                  onClick={() => navigate('/knowledge-builder')}
                >
                  导入题库 <ArrowRightIcon size={12} aria-hidden />
                </button>
              )}
            </div>
          ) : (
            <div className="empty-compact">
              <span>
                {dashboard.todayAttempts > 0
                  ? '当前没有进行中的模考或学习计划'
                  : '今天还没有进行中的模考或学习计划'}
              </span>
              <button
                type="button"
                className="mastery-action"
                onClick={() => navigate(dashboard.todayAttempts > 0 ? '/exam' : '/practice')}
              >
                {dashboard.todayAttempts > 0 ? '去模考' : '自主选题'}{' '}
                <ArrowRightIcon size={12} aria-hidden />
              </button>
            </div>
          )}
        </Section>
        <Section
          title="最近作答"
          actions={
            <button type="button" className="mastery-action" onClick={() => void refresh()}>
              刷新
            </button>
          }
        >
          {dashboard.recentAttempts.length ? (
            <ul className="data-list data-list-scroll">
              {dashboard.recentAttempts.slice(0, 6).map((attempt) => (
                <li className="data-row" key={attempt.id}>
                  <div>
                    <strong>{attempt.questionTitle}</strong>
                    <span>{formatDate(attempt.createdAt)}</span>
                  </div>
                  <span className={attempt.correct ? 'positive' : 'negative'}>
                    {attempt.correct ? '✓' : '✗'}
                  </span>
                </li>
              ))}
            </ul>
          ) : isEmptyBank ? (
            <div className="empty-compact">
              <span>
                {getCapabilities().knowledgeBuilder
                  ? '导入题库并作答后，这里会记录你的错题和笔记'
                  : '题库就绪并作答后，这里会记录你的错题和笔记'}
              </span>
              {getCapabilities().knowledgeBuilder && (
                <button
                  type="button"
                  className="mastery-action"
                  onClick={() => navigate('/knowledge-builder')}
                >
                  导入题库 <ArrowRightIcon size={12} aria-hidden />
                </button>
              )}
            </div>
          ) : (
            <div className="empty-compact">
              <span>完成一道题后，这里会保留你的错题和笔记</span>
              <button
                type="button"
                className="mastery-action"
                onClick={() => navigate('/practice')}
              >
                前往练习 <ArrowRightIcon size={12} aria-hidden />
              </button>
            </div>
          )}
        </Section>
      </div>
      <SpeedCalcWarmupDialog open={warmupOpen} onClose={() => setWarmupOpen(false)} />
    </div>
  )
}
