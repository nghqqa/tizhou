import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Button, Field, Input, Select, Tab, TabList } from '@fluentui/react-components'
import { CheckCircleIcon, ExamIcon, LightningIcon, NotePencilIcon } from '@phosphor-icons/react'
import type { ExamSession, QuestionFacets, ShenlunPaperSummary } from '@shared/contracts'
import { normalizeRegionName } from '@shared/region'
import { EXAM_PRESETS, type ExamPreset } from '@shared/study-constants'
import { formatFullDate, invoke } from '../../api'
import { RegionCascadePicker } from '../../components/RegionCascadePicker'
import {
  ConfirmDialog,
  EmptyState,
  ErrorState,
  LoadingState,
  PageHeader,
  Section
} from '../../components/ui'
import {
  readStoredRegion,
  reconcilePaper,
  reconcileRegion,
  reconcileYear,
  writeStoredRegion
} from '../../services/study-helpers'
import { STORAGE_KEYS } from '../../services/storage-keys'
import { useAppStore } from '../../store'
import { PaperProgressWall } from './PaperProgressWall'
import { pruneStaleExamUncertainKeys } from './shared'

export function ExamHomePage(): React.JSX.Element {
  const navigate = useNavigate()
  const data = useAppStore((state) => state.data)!
  const refreshDashboard = useAppStore((state) => state.refreshDashboard)
  const showToast = useAppStore((state) => state.showToast)
  const [viewTab, setViewTab] = useState<'create' | 'matrix'>('create')
  const [title, setTitle] = useState('行测自定义模考')
  const subject = 'xingce' as const
  const [durationMinutes, setDurationMinutes] = useState(data.settings.defaultExamMinutes)
  const [questionCount, setQuestionCount] = useState(20)
  const [facets, setFacets] = useState<QuestionFacets>({ years: [], regions: [], papers: [] })
  const [year, setYear] = useState('')
  const [region, setRegion] = useState(() =>
    readStoredRegion(STORAGE_KEYS.examRegion, data.settings.defaultRegion ?? '')
  )
  const [paper, setPaper] = useState('')
  const [history, setHistory] = useState<ExamSession[]>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [abandonConfirmOpen, setAbandonConfirmOpen] = useState(false)
  const [abandoning, setAbandoning] = useState(false)
  const [papers, setPapers] = useState<Array<{ paper: string; count: number; year?: number }>>([])
  const [paperChoice, setPaperChoice] = useState('')
  const [shenlunPapers, setShenlunPapers] = useState<ShenlunPaperSummary[]>([])
  const [shenlunChoice, setShenlunChoice] = useState('')
  const [shenlunMinutes, setShenlunMinutes] = useState(150)

  useEffect(() => {
    void invoke<ExamSession[]>({ method: 'exam.history' })
      .then((items) => {
        setHistory(items)
        pruneStaleExamUncertainKeys(items.find((item) => item.status === 'active')?.id)
      })
      .catch(() => setHistory([]))
    void invoke<Array<{ paper: string; count: number; year?: number }>>({ method: 'exam.papers' })
      .then(setPapers)
      .catch(() => setPapers([]))
    void invoke<ShenlunPaperSummary[]>({ method: 'exam.shenlunPapers' })
      .then(setShenlunPapers)
      .catch(() => setShenlunPapers([]))
  }, [])

  useEffect(() => {
    let cancelled = false
    void invoke<QuestionFacets>({
      method: 'vault.facets',
      params: { subject: 'xingce', region: region || undefined }
    })
      .then((nextFacets) => {
        if (cancelled) return
        setFacets(nextFacets)
        // 记住的地区已不在当前题库：回退为全部地区并同步写回存储，避免下次进入仍带着失效地区；
        // 年份 / 试卷留待以新地区重新拉取后再校正
        const nextRegion = reconcileRegion(region, nextFacets.regions)
        if (nextRegion !== region) {
          setRegion(nextRegion)
          writeStoredRegion(STORAGE_KEYS.examRegion, nextRegion)
          return
        }
        setPaper((currentPaper) => reconcilePaper(currentPaper, nextFacets.papers))
        setYear((currentYear) => reconcileYear(currentYear, nextFacets.years))
      })
      .catch(() => {
        if (cancelled) return
        setFacets({ years: [], regions: [], papers: [] })
      })
    return () => {
      cancelled = true
    }
  }, [region])

  async function createPaperExam(): Promise<void> {
    if (!paperChoice) return
    setBusy(true)
    setError('')
    try {
      await invoke<ExamSession>({ method: 'exam.createPaper', params: { paper: paperChoice } })
      navigate('/exam/run')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '原卷组卷失败')
    } finally {
      setBusy(false)
    }
  }

  async function createExam(): Promise<void> {
    setBusy(true)
    setError('')
    try {
      await invoke<ExamSession>({
        method: 'exam.create',
        params: {
          title,
          subject,
          durationMinutes,
          questionCount,
          filter: {
            year: year ? Number(year) : undefined,
            region: region || undefined,
            paper: paper || undefined
          }
        }
      })
      navigate('/exam/run')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '创建模考失败')
    } finally {
      setBusy(false)
    }
  }

  async function createShenlunExam(): Promise<void> {
    if (!shenlunChoice) return
    setBusy(true)
    setError('')
    try {
      await invoke<ExamSession>({
        method: 'exam.createShenlunPaper',
        params: { paper: shenlunChoice, durationMinutes: shenlunMinutes }
      })
      navigate('/exam/run')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '创建申论整卷模考失败')
    } finally {
      setBusy(false)
    }
  }

  async function createPresetExam(preset: ExamPreset): Promise<void> {
    setBusy(true)
    setError('')
    const isGuokaoPreset = preset.id.startsWith('guokao')
    const effectiveRegion =
      isGuokaoPreset && region && normalizeRegionName(region) !== '国考'
        ? undefined
        : region || undefined
    try {
      await invoke<ExamSession>({
        method: 'exam.create',
        params: {
          title: preset.name,
          subject: preset.subject,
          durationMinutes: preset.durationMinutes,
          questionCount: preset.questionCount,
          categoryQuotas: preset.categoryQuotas,
          filter: {
            year: year ? Number(year) : undefined,
            region: effectiveRegion
          }
        }
      })
      navigate('/exam/run')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '按预设组卷失败')
    } finally {
      setBusy(false)
    }
  }

  const active = history?.find((exam) => exam.status === 'active')

  async function abandonActiveExam(): Promise<void> {
    if (!active || abandoning) return
    setAbandoning(true)
    setError('')
    try {
      await invoke<ExamSession>({ method: 'exam.abandon', params: { examId: active.id } })
      pruneStaleExamUncertainKeys(undefined)
      const items = await invoke<ExamSession[]>({ method: 'exam.history' }).catch(() => [])
      setHistory(items)
      void refreshDashboard()
      setAbandonConfirmOpen(false)
      showToast('已放弃本次模考')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '放弃模考失败')
    } finally {
      setAbandoning(false)
    }
  }

  const hasProvincialRegion = Boolean(region && normalizeRegionName(region) !== '国考')

  return (
    <div className="page page-wide">
      <PageHeader
        eyebrow="训练 · 模拟考试"
        title="模拟考试"
        description="答案逐题落盘，关闭应用后仍可继续；支持行测模块配速、冲刺仿真配比、申论整卷连作与套卷进度追踪。"
        actions={
          active && (
            <div className="button-row">
              <Button appearance="primary" onClick={() => navigate('/exam/run')}>
                继续未完成模考
              </Button>
              <Button
                appearance="secondary"
                disabled={busy || abandoning}
                onClick={() => setAbandonConfirmOpen(true)}
              >
                放弃本次模考
              </Button>
            </div>
          )
        }
      />
      <TabList
        className="review-tabs"
        selectedValue={viewTab}
        onTabSelect={(_, dataValue) => setViewTab(dataValue.value as 'create' | 'matrix')}
      >
        <Tab value="create">开始模考与冲刺预设</Tab>
        <Tab value="matrix">真题套卷进度墙</Tab>
      </TabList>
      {viewTab === 'matrix' ? (
        <PaperProgressWall hasAnyActiveExam={Boolean(active)} onBusyChange={setBusy} />
      ) : (
        <>
          <div className="grid two">
            <Section title="新建模考" description="只从当前活动知识库选题。">
              {error && <ErrorState message={error} />}
              <div className="form-grid">
                <Field className="full" label="考试名称">
                  <Input value={title} onChange={(_, dataValue) => setTitle(dataValue.value)} />
                </Field>
                <Field label="科目">
                  <Input value="行政职业能力测验" readOnly />
                </Field>
                <Field label="题目数量">
                  <Input
                    type="number"
                    min={1}
                    max={135}
                    value={String(questionCount)}
                    onChange={(_, dataValue) =>
                      setQuestionCount(Math.max(1, Math.min(135, Number(dataValue.value) || 1)))
                    }
                  />
                </Field>
                <Field label="限时分钟">
                  <Input
                    type="number"
                    min={10}
                    max={300}
                    value={String(durationMinutes)}
                    onChange={(_, dataValue) =>
                      setDurationMinutes(Math.max(10, Math.min(300, Number(dataValue.value) || 10)))
                    }
                  />
                </Field>
                <Field label="年份">
                  <Select value={year} onChange={(_, dataValue) => setYear(dataValue.value)}>
                    <option value="">全部年份</option>
                    {facets.years.map((item) => (
                      <option key={item} value={item}>
                        {item}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field label="地区 / 分类">
                  <RegionCascadePicker
                    regions={facets.regions}
                    regionCounts={facets.regionCounts}
                    value={region}
                    papers={facets.papers}
                    selectedPaper={paper}
                    onChange={(nextRegion, nextPaper) => {
                      setRegion(nextRegion)
                      writeStoredRegion(STORAGE_KEYS.examRegion, nextRegion)
                      if (nextPaper !== undefined) setPaper(nextPaper)
                    }}
                  />
                </Field>
                {facets.papers.length > 0 && (
                  <Field label="指定试卷">
                    <Select value={paper} onChange={(_, dataValue) => setPaper(dataValue.value)}>
                      <option value="">全部试卷</option>
                      {facets.papers.map((item) => (
                        <option key={item} value={item}>
                          {item}
                        </option>
                      ))}
                    </Select>
                  </Field>
                )}
              </div>
              <div className="exam-create-actions">
                <Button
                  appearance="primary"
                  icon={<ExamIcon />}
                  disabled={busy || Boolean(active)}
                  onClick={() => void createExam()}
                >
                  {active ? '请先完成当前模考' : '创建并开始'}
                </Button>
              </div>
            </Section>
            <Section title="考试规则">
              <ul className="data-list">
                <li className="data-row">
                  <div>
                    <strong>断点续答</strong>
                    <span>每次选择答案后立即保存</span>
                  </div>
                  <CheckCircleIcon className="positive" />
                </li>
                <li className="data-row">
                  <div>
                    <strong>统一交卷</strong>
                    <span>交卷后才进入训练统计和错题系统</span>
                  </div>
                  <CheckCircleIcon className="positive" />
                </li>
                <li className="data-row">
                  <div>
                    <strong>题目快照</strong>
                    <span>知识库更新不会篡改历史作答</span>
                  </div>
                  <CheckCircleIcon className="positive" />
                </li>
                <li className="data-row">
                  <div>
                    <strong>模块顺序与配速</strong>
                    <span>行测多模块支持自定义作答顺序与考场建议用时提示</span>
                  </div>
                  <CheckCircleIcon className="positive" />
                </li>
                <li className="data-row">
                  <div>
                    <strong>申论独立留痕</strong>
                    <span>申论整卷交卷自动落盘草稿，不污染客观错题本</span>
                  </div>
                  <CheckCircleIcon className="positive" />
                </li>
              </ul>
            </Section>
          </div>
          <Section
            title="高频专项冲刺 & 国省考仿真配比"
            description="结合当前年份/考区筛选一键开考；「资料分析」严格锁定 4 套 5 题连续出题，考场按个人模块顺序计时。"
          >
            <div
              className="button-row"
              style={{ marginBottom: 12, flexWrap: 'wrap', alignItems: 'center' }}
            >
              {year || region ? (
                <>
                  <span className="pill warning">
                    当前筛选范围：
                    {[region ? `地区「${region}」` : '', year ? `${year} 年` : '']
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                  {hasProvincialRegion && (
                    <span className="muted" style={{ fontSize: 12 }}>
                      「国考」仿真预设默认忽略省级地区筛选，避免误抽空卷
                    </span>
                  )}
                  <Button
                    size="small"
                    appearance="subtle"
                    onClick={() => {
                      setYear('')
                      setRegion('')
                      setPaper('')
                      writeStoredRegion(STORAGE_KEYS.examRegion, '')
                    }}
                  >
                    清除范围按全库组卷
                  </Button>
                </>
              ) : (
                <span className="pill">当前筛选范围：全库不限地区与年份</span>
              )}
            </div>
            <div className="exam-preset-grid">
              {EXAM_PRESETS.map((preset) => (
                <div className="exam-preset-card" key={preset.id}>
                  <div className="exam-preset-head">
                    <strong>{preset.name}</strong>
                    <span className="pill">{preset.badge}</span>
                  </div>
                  <p className="muted">{preset.description}</p>
                  <div className="exam-preset-foot">
                    <Button
                      size="small"
                      appearance="secondary"
                      icon={<LightningIcon />}
                      disabled={busy || Boolean(active)}
                      onClick={() => void createPresetExam(preset)}
                    >
                      {active ? '有未完成模考' : '一键开考'}
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          </Section>
          <div className="grid two">
            <Section
              title="行测真题原卷模考"
              description="按试卷原题号顺序整卷组卷、限时 120 分钟；联考共用题已去重，题量不足 30 的卷不出现在列表。"
            >
              <div className="exam-paper-form">
                <Field label="选择真题卷">
                  <Select
                    value={paperChoice}
                    onChange={(_, dataValue) => setPaperChoice(dataValue.value)}
                  >
                    <option value="">选择试卷…</option>
                    {papers.map((item) => (
                      <option key={item.paper} value={item.paper}>
                        {item.paper}（{item.count} 题）
                      </option>
                    ))}
                  </Select>
                </Field>
                <div className="exam-paper-actions">
                  <Button
                    appearance="primary"
                    icon={<ExamIcon />}
                    disabled={busy || !paperChoice || Boolean(active)}
                    onClick={() => void createPaperExam()}
                  >
                    {active ? '请先完成当前模考' : '开始整卷模考'}
                  </Button>
                </div>
              </div>
              {!papers.length && (
                <p className="muted exam-empty-hint">
                  当前知识库没有带试卷归属信息的行测真题（真题库导入后自动出现）。
                </p>
              )}
            </Section>
            <Section
              title="申论整卷连作模考"
              description="同一套申论真题按原题序连续作答全卷大题，共享给定资料并统一倒计时交卷。"
            >
              <div className="exam-paper-form">
                <Field label="选择申论真题卷">
                  <Select
                    value={shenlunChoice}
                    onChange={(_, dataValue) => setShenlunChoice(dataValue.value)}
                  >
                    <option value="">选择申论套卷…</option>
                    {shenlunPapers.map((item) => (
                      <option key={item.paper} value={item.paper}>
                        {item.paper}（{item.count} 大题）
                      </option>
                    ))}
                  </Select>
                </Field>
                <div className="exam-paper-actions">
                  <Field label="限时" className="exam-paper-duration-field">
                    <Select
                      value={String(shenlunMinutes)}
                      onChange={(_, d) => setShenlunMinutes(Number(d.value) || 150)}
                    >
                      <option value="150">150 分钟（国考副省/省考）</option>
                      <option value="180">180 分钟（国考地市/长文）</option>
                    </Select>
                  </Field>
                  <Button
                    appearance="primary"
                    icon={<NotePencilIcon />}
                    disabled={busy || !shenlunChoice || Boolean(active)}
                    onClick={() => void createShenlunExam()}
                  >
                    {active ? '请先完成当前模考' : '开始申论连作'}
                  </Button>
                </div>
              </div>
              {!shenlunPapers.length && (
                <p className="muted exam-empty-hint">
                  当前知识库暂未导入包含 2 题以上的完整申论套卷。
                </p>
              )}
            </Section>
          </div>
          <Section title="历史模考">
            {!history ? (
              <LoadingState />
            ) : history.length ? (
              <table className="report-table">
                <thead>
                  <tr>
                    <th>名称</th>
                    <th>科目</th>
                    <th>进度</th>
                    <th>分数</th>
                    <th>更新时间</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {history.map((exam) => (
                    <tr key={exam.id}>
                      <td>{exam.title}</td>
                      <td>{exam.subject === 'xingce' ? '行测' : '申论'}</td>
                      <td>
                        {exam.status === 'active'
                          ? `已答 ${Object.values(exam.answers).filter((a) => a.answer.some((v) => v.trim())).length}/${exam.questionIds.length}`
                          : exam.status === 'abandoned'
                            ? '已放弃'
                            : '已交卷'}
                      </td>
                      <td>
                        {exam.status === 'abandoned'
                          ? '—'
                          : exam.score === undefined
                            ? exam.subject === 'shenlun' && exam.status === 'finished'
                              ? '待自查/批改'
                              : '暂未评分'
                            : `${exam.score} 分`}
                      </td>
                      <td>{formatFullDate(exam.updatedAt)}</td>
                      <td>
                        {exam.status === 'abandoned' ? (
                          <span className="muted">已放弃</span>
                        ) : (
                          <Button
                            size="small"
                            appearance="secondary"
                            onClick={() =>
                              navigate(
                                exam.status === 'finished' ? `/exam/result/${exam.id}` : '/exam/run'
                              )
                            }
                          >
                            {exam.status === 'finished' ? '查看复盘' : '继续作答'}
                          </Button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <EmptyState
                title="暂无模考记录"
                description="创建第一场自定义模考后，成绩和作答进度会显示在这里。"
              />
            )}
          </Section>
        </>
      )}
      <ConfirmDialog
        open={abandonConfirmOpen}
        title="确认放弃本次模考"
        description={
          <>
            确认放弃「{active?.title ?? '当前模考'}」？放弃后本次作答将标记为已放弃，
            <strong>不会写入错题本、作答记录或影响正确率统计</strong>，之后可立即开始新模考。
          </>
        }
        cancelLabel="继续保留"
        confirmLabel="确认放弃"
        busy={abandoning}
        onConfirm={abandonActiveExam}
        onCancel={() => setAbandonConfirmOpen(false)}
      />
    </div>
  )
}
