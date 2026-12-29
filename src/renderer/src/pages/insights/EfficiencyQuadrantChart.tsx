import { useMemo } from 'react'
import {
  CartesianGrid,
  Cell,
  ReferenceArea,
  ReferenceLine,
  ResponsiveContainer,
  Scatter,
  ScatterChart,
  Tooltip as ChartTooltip,
  XAxis,
  YAxis,
  ZAxis
} from 'recharts'
import { useNavigate } from 'react-router-dom'
import type { ReportData } from '@shared/contracts'
import { XINGCE_PACE_SECONDS_PER_QUESTION, normalizeXingceModule } from '@shared/study-constants'
import { Section } from '../../components/ui'

interface QuadrantPoint {
  category: string
  moduleName: string
  avgSeconds: number
  recommendedSeconds: number
  paceDeltaSeconds: number
  accuracy: number
  attempts: number
  quadrantLabel: string
  color: string
}

function resolveModuleTargetSeconds(category: string): {
  moduleName: string
  recommendedSeconds: number
} {
  const normalized = normalizeXingceModule(category)
  const recommendedSeconds =
    XINGCE_PACE_SECONDS_PER_QUESTION[category] ?? XINGCE_PACE_SECONDS_PER_QUESTION[normalized] ?? 60
  return { moduleName: normalized, recommendedSeconds }
}

function classifyQuadrant(
  accuracy: number,
  avgSeconds: number,
  targetAccuracy: number,
  targetSeconds: number
): { label: string; color: string } {
  if (accuracy >= targetAccuracy && avgSeconds <= targetSeconds) {
    return { label: '稳健优势（保持手感）', color: 'var(--tz-pine)' }
  }
  if (accuracy >= targetAccuracy && avgSeconds > targetSeconds) {
    return { label: '准但偏慢（重点提速/练速算）', color: 'var(--tz-amber, #c97a16)' }
  }
  if (accuracy < targetAccuracy && avgSeconds <= targetSeconds) {
    return { label: '快而不准（防粗心与审题陷阱）', color: 'var(--tz-vermillion)' }
  }
  return { label: '慢且不准（专项补基 / 考场取舍）', color: '#8f3b5b' }
}

function QuadrantTooltip({
  active,
  payload
}: {
  active?: boolean
  payload?: Array<{ payload?: QuadrantPoint }>
}): React.JSX.Element | null {
  const item = active ? payload?.[0]?.payload : undefined
  if (!item) return null
  const paceSummary =
    item.paceDeltaSeconds > 0
      ? `超配速 +${item.paceDeltaSeconds}s`
      : item.paceDeltaSeconds < 0
        ? `快于配速 ${Math.abs(item.paceDeltaSeconds)}s`
        : '恰好贴合配速'
  return (
    <div className="quadrant-tooltip">
      <strong>{item.category}</strong>
      <span>正确率：{item.accuracy}%</span>
      <span>
        均题耗时：{item.avgSeconds} 秒（{item.moduleName}建议 ≤{item.recommendedSeconds} 秒 ·{' '}
        {paceSummary}）
      </span>
      <span>累计作答：{item.attempts} 题</span>
      <span className="quadrant-tooltip-advice">{item.quadrantLabel}</span>
    </div>
  )
}

/** 正确率 × 均题耗时四象限效率矩阵（点击模块气泡可直达对应专项训练） */
export function EfficiencyQuadrantChart({
  categoryStats
}: {
  categoryStats: ReportData['categoryStats']
}): React.JSX.Element | null {
  const navigate = useNavigate()
  const activeStats = useMemo(
    () => categoryStats.filter((item) => item.attempts > 0),
    [categoryStats]
  )

  const { points, targetAccuracy, targetSeconds, maxSeconds } = useMemo(() => {
    const accBase = 70
    const durations = activeStats.map((item) => Math.max(5, item.averageDurationSeconds))
    const built: QuadrantPoint[] = activeStats.map((item) => {
      const dur = Math.max(1, item.averageDurationSeconds)
      const { moduleName, recommendedSeconds } = resolveModuleTargetSeconds(item.category)
      const q = classifyQuadrant(item.accuracy, dur, accBase, recommendedSeconds)
      return {
        category: item.category,
        moduleName,
        avgSeconds: dur,
        recommendedSeconds,
        paceDeltaSeconds: dur - recommendedSeconds,
        accuracy: item.accuracy,
        attempts: item.attempts,
        quadrantLabel: q.label,
        color: q.color
      }
    })
    const avgRecommended = built.length
      ? Math.round(built.reduce((sum, item) => sum + item.recommendedSeconds, 0) / built.length)
      : 55
    const maxSec = Math.max(
      110,
      ...durations.map((sec) => Math.ceil((sec + 15) / 10) * 10),
      ...built.map((item) => Math.ceil((item.recommendedSeconds + 20) / 10) * 10)
    )
    return {
      points: built,
      targetAccuracy: accBase,
      targetSeconds: avgRecommended,
      maxSeconds: maxSec
    }
  }, [activeStats])

  if (points.length === 0) return null

  return (
    <Section
      title="效率四象限矩阵（正确率 × 均题耗时）"
      description={`各模块按考场建议均题配速独立判定快慢（政治理论/常识 35s · 言语 48s · 判断 50s · 数量/资料 75s），正确率门槛 ${targetAccuracy}%，竖虚线为当前模块平均建议配速（${targetSeconds}s）；点击气泡直达专项训练。`}
    >
      <div className="quadrant-legend">
        <span className="pill positive">左上 · 准且快（优势保分）</span>
        <span className="pill warning">右上 · 准但慢（练速算提速）</span>
        <span className="pill">左下 · 快而不准（慢审防错）</span>
        <span className="pill negative">右下 · 慢且不准（补基或战略取舍）</span>
      </div>
      <div className="quadrant-chart-wrap">
        <ResponsiveContainer width="100%" height="100%">
          <ScatterChart margin={{ top: 18, right: 24, bottom: 16, left: 4 }}>
            <CartesianGrid strokeDasharray="3 3" stroke="var(--tz-border)" />
            <ReferenceArea
              x1={0}
              x2={targetSeconds}
              y1={targetAccuracy}
              y2={100}
              fill="rgba(45, 117, 79, 0.06)"
            />
            <ReferenceArea
              x1={targetSeconds}
              x2={maxSeconds}
              y1={0}
              y2={targetAccuracy}
              fill="rgba(191, 63, 47, 0.05)"
            />
            <XAxis
              type="number"
              dataKey="avgSeconds"
              name="均题耗时"
              domain={[0, maxSeconds]}
              tickFormatter={(value: number) => `${value}s`}
              tick={{ fill: 'var(--tz-ink-3)', fontSize: 11 }}
              axisLine={false}
              tickLine={false}
            />
            <YAxis
              type="number"
              dataKey="accuracy"
              name="正确率"
              domain={[0, 100]}
              tickFormatter={(value: number) => `${value}%`}
              tick={{ fill: 'var(--tz-ink-3)', fontSize: 11 }}
              axisLine={false}
              tickLine={false}
            />
            <ZAxis type="number" dataKey="attempts" range={[140, 640]} name="题量" />
            <ReferenceLine
              x={targetSeconds}
              stroke="var(--tz-border-strong)"
              strokeDasharray="4 4"
            />
            <ReferenceLine
              y={targetAccuracy}
              stroke="var(--tz-border-strong)"
              strokeDasharray="4 4"
            />
            <ChartTooltip cursor={{ strokeDasharray: '3 3' }} content={<QuadrantTooltip />} />
            <Scatter
              data={points}
              cursor="pointer"
              onClick={(entry) => {
                const candidate =
                  entry && typeof entry === 'object' && 'category' in entry
                    ? String((entry as { category?: unknown }).category ?? '')
                    : ''
                if (candidate) {
                  navigate(
                    `/practice?mode=adaptive&category=${encodeURIComponent(candidate)}&recommended=${encodeURIComponent(candidate)}`
                  )
                }
              }}
            >
              {points.map((point) => (
                <Cell key={point.category} fill={point.color} />
              ))}
            </Scatter>
          </ScatterChart>
        </ResponsiveContainer>
      </div>
      <div className="quadrant-chip-list">
        {points.map((point) => (
          <button
            key={point.category}
            type="button"
            className="quadrant-chip"
            onClick={() =>
              navigate(
                `/practice?mode=adaptive&category=${encodeURIComponent(point.category)}&recommended=${encodeURIComponent(point.category)}`
              )
            }
          >
            <span className="quadrant-dot" style={{ background: point.color }} />
            <strong>{point.category}</strong>
            <span className="muted">
              {point.accuracy}% · {point.avgSeconds}s / 建议{point.recommendedSeconds}s ·{' '}
              {point.attempts} 题
            </span>
          </button>
        ))}
      </div>
    </Section>
  )
}
