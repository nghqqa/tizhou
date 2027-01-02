import { describe, expect, it } from 'vitest'
import type { ConstructedAttemptRecord, Question, QuestionSummary } from '../src/shared/contracts'
import {
  appendExtractedExcerpts,
  buildStatusByPrompt,
  computeQualityCounts,
  computeTypeCounts,
  filterPromptsByQuality,
  filterVisiblePrompts,
  mergeSavedPromptIntoList,
  resolveNextPromptIdAfterLoad
} from '../src/renderer/src/pages/shenlun/shenlun-solution-state'

function makeSummary(overrides: Partial<QuestionSummary> = {}): QuestionSummary {
  return {
    id: 'sl-1',
    subject: 'shenlun',
    category: '归纳概括',
    type: 'essay',
    difficulty: 3,
    source: 'test',
    stemPreview: '请根据给定资料1概括主要做法',
    materialQuality: 'verified',
    ...overrides
  }
}

function makeRecord(promptId: string, score: number, createdAt: string): ConstructedAttemptRecord {
  return {
    id: `rec-${promptId}-${score}`,
    promptId,
    title: '测试',
    content: '作答内容',
    createdAt,
    evaluation: {
      id: `eval-${promptId}-${score}`,
      promptId,
      score,
      dimensions: [],
      summary: '总结',
      suggestions: [],
      createdAt,
      provider: 'local'
    }
  }
}

describe('shenlun-solution-state 纯状态派生与筛选不变量', () => {
  it('按题汇总评估记录时保留首条（最新）分数并累计次数', () => {
    const status = buildStatusByPrompt([
      makeRecord('sl-1', 82, '2026-01-02T00:00:00Z'),
      makeRecord('sl-1', 70, '2026-01-01T00:00:00Z'),
      makeRecord('sl-2', 76, '2026-01-02T00:00:00Z')
    ])
    expect(status.get('sl-1')).toEqual({
      count: 2,
      latestScore: 82,
      latestAt: '2026-01-02T00:00:00Z'
    })
    expect(status.get('sl-2')?.count).toBe(1)
  })

  it('质量分层统计、质量筛选、题型计数与只看未做组合过滤正确', () => {
    const prompts = [
      makeSummary({ id: 'sl-1', category: '归纳概括', materialQuality: 'verified' }),
      makeSummary({
        id: 'sl-2',
        category: '公文写作',
        stemPreview: '写一份倡议书',
        materialQuality: 'normal'
      }),
      makeSummary({
        id: 'sl-3',
        category: '大作文',
        stemPreview: '写一篇议论文',
        materialQuality: 'incomplete'
      })
    ]
    expect(computeQualityCounts(prompts)).toEqual({
      all: 3,
      cleanable: 2,
      verified: 1,
      incomplete: 1
    })

    const hideIncomplete = filterPromptsByQuality(prompts, 'hide-incomplete')!
    expect(hideIncomplete.map((item) => item.id)).toEqual(['sl-1', 'sl-2'])
    expect(computeTypeCounts(hideIncomplete)).toEqual({
      单一题: 1,
      综合题: 0,
      公文题: 1,
      作文题: 0
    })

    const status = buildStatusByPrompt([makeRecord('sl-1', 80, '2026-01-02T00:00:00Z')])
    const unattempted = filterVisiblePrompts(hideIncomplete, '', true, status)!
    expect(unattempted.map((item) => item.id)).toEqual(['sl-2'])
  })

  it('列表加载后按 URL 指定 -> 保留原题 -> 首题优先级决策选中题号', () => {
    const items = [makeSummary({ id: 'sl-1' }), makeSummary({ id: 'sl-2' })]
    expect(resolveNextPromptIdAfterLoad(items, 'sl-2', 'sl-1')).toBe('sl-2')
    expect(resolveNextPromptIdAfterLoad(items, 'sl-missing', 'sl-2')).toBe('sl-2')
    expect(resolveNextPromptIdAfterLoad(items, '', 'sl-old')).toBe('sl-1')
    expect(resolveNextPromptIdAfterLoad([], '', 'sl-old')).toBe('')
  })

  it('高亮摘录去重追加与就地勘误更新摘要元数据正确', () => {
    const first = appendExtractedExcerpts('', ['举措一', '举措一', '  举措二 '])
    expect(first).toEqual({ nextContent: '· 举措一\n· 举措二', changed: true })
    expect(appendExtractedExcerpts(first.nextContent, ['举措二'])).toEqual({
      nextContent: first.nextContent,
      changed: false
    })

    const updatedQuestion: Question = {
      id: 'sl-1',
      subject: 'shenlun',
      category: '综合分析',
      type: 'essay',
      difficulty: 4,
      stem: '更新后的申论题干',
      options: [],
      answer: ['要点一'],
      explanation: '详细参考解析内容足够长以通过精校检查',
      material: '给定资料1：' + '段落内容'.repeat(60),
      source: 'test',
      contentHash: 'hash-1',
      tags: []
    }
    const nextList = mergeSavedPromptIntoList([makeSummary({ id: 'sl-1' })], updatedQuestion)!
    expect(nextList[0]?.category).toBe('综合分析')
    expect(nextList[0]?.difficulty).toBe(4)
    expect(nextList[0]?.stemPreview).toBe('更新后的申论题干')
  })
})
