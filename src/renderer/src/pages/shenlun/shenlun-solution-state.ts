import type { ConstructedAttemptRecord, Question, QuestionSummary } from '@shared/contracts'
import {
  classifyShenlunType,
  inspectShenlunMaterialQuality,
  recommendShenlunMaterialIndices,
  splitShenlunMaterialBlocks,
  type ShenlunQuestionType
} from '@shared/shenlun'
import type { ShenlunQualityFilter } from './constants'

export interface PromptAttemptStatus {
  count: number
  latestScore: number
  latestAt: string
}

export interface ShenlunQualityCounts {
  all: number
  cleanable: number
  verified: number
  incomplete: number
}

export type ShenlunTypeCounts = Record<ShenlunQuestionType, number>

/** 按题汇总已评估状态（最新得分与提交次数） */
export function buildStatusByPrompt(
  allHistory: ConstructedAttemptRecord[]
): Map<string, PromptAttemptStatus> {
  const map = new Map<string, PromptAttemptStatus>()
  for (const item of allHistory) {
    const existing = map.get(item.promptId)
    if (!existing) {
      map.set(item.promptId, {
        count: 1,
        latestScore: item.evaluation.score,
        latestAt: item.createdAt
      })
    } else {
      existing.count += 1
    }
  }
  return map
}

export function computeQualityCounts(prompts?: QuestionSummary[]): ShenlunQualityCounts {
  let all = 0
  let cleanable = 0
  let verified = 0
  let incomplete = 0
  for (const prompt of prompts ?? []) {
    all += 1
    if (prompt.materialQuality === 'incomplete') {
      incomplete += 1
    } else {
      cleanable += 1
      if (prompt.materialQuality === 'verified') verified += 1
    }
  }
  return { all, cleanable, verified, incomplete }
}

export function filterPromptsByQuality(
  prompts: QuestionSummary[] | undefined,
  qualityFilter: ShenlunQualityFilter
): QuestionSummary[] | undefined {
  if (!prompts) return undefined
  if (qualityFilter === 'all') return prompts
  return prompts.filter((prompt) => {
    if (qualityFilter === 'hide-incomplete') return prompt.materialQuality !== 'incomplete'
    return prompt.materialQuality === 'verified'
  })
}

export function computeTypeCounts(qualityFilteredPrompts?: QuestionSummary[]): ShenlunTypeCounts {
  const counts: ShenlunTypeCounts = {
    单一题: 0,
    综合题: 0,
    公文题: 0,
    作文题: 0
  }
  for (const prompt of qualityFilteredPrompts ?? []) {
    const kind = classifyShenlunType(prompt.category, prompt.stemPreview)
    counts[kind] += 1
  }
  return counts
}

export function filterVisiblePrompts(
  qualityFilteredPrompts: QuestionSummary[] | undefined,
  shenlunType: '' | ShenlunQuestionType,
  onlyUnattempted: boolean,
  statusByPrompt: ReadonlyMap<string, PromptAttemptStatus>
): QuestionSummary[] | undefined {
  if (!qualityFilteredPrompts) return undefined
  return qualityFilteredPrompts.filter((prompt) => {
    if (shenlunType && classifyShenlunType(prompt.category, prompt.stemPreview) !== shenlunType) {
      return false
    }
    if (onlyUnattempted && statusByPrompt.has(prompt.id)) {
      return false
    }
    return true
  })
}

/** 列表加载后决定选中的题号：优先 URL 指定题号 -> 保留原题 -> 回落首题 */
export function resolveNextPromptIdAfterLoad(
  items: QuestionSummary[],
  requestedPromptId: string,
  previousPromptId: string
): string {
  if (requestedPromptId && items.some((item) => item.id === requestedPromptId)) {
    return requestedPromptId
  }
  if (previousPromptId && items.some((item) => item.id === previousPromptId)) {
    return previousPromptId
  }
  return items[0]?.id ?? ''
}

/** 计算给定资料分块默认选中的 Tab：分块 >= 3 且有推荐相关材料时自动定位首块相关资料 */
export function resolveInitialMaterialTab(
  question?: Pick<Question, 'material' | 'stem' | 'explanation' | 'category'>
): 'all' | number {
  if (!question?.material) return 'all'
  const blocks = splitShenlunMaterialBlocks(question.material)
  const rec = recommendShenlunMaterialIndices(
    blocks,
    question.stem,
    question.explanation,
    classifyShenlunType(question.category, question.stem)
  )
  return blocks.length >= 3 && rec.length > 0 ? rec[0]! : 'all'
}

/** 将材料高亮摘录去重追加到申论草稿 */
export function appendExtractedExcerpts(
  currentContent: string,
  excerpts: string[]
): { nextContent: string; changed: boolean } {
  let nextContent = currentContent
  let changed = false
  for (const raw of excerpts) {
    const clean = raw.trim()
    if (!clean || nextContent.includes(clean)) continue
    const sep = nextContent.trim().length > 0 ? '\n' : ''
    nextContent = `${nextContent}${sep}· ${clean}`
    changed = true
  }
  return { nextContent, changed }
}

/** 就地勘误保存后同步刷新左侧题单摘要的质量分层与预览文本 */
export function mergeSavedPromptIntoList(
  prompts: QuestionSummary[] | undefined,
  updated: Question
): QuestionSummary[] | undefined {
  if (!prompts) return prompts
  const quality = inspectShenlunMaterialQuality(updated.material, {
    explanation: updated.explanation
  })
  return prompts.map((item) =>
    item.id === updated.id
      ? {
          ...item,
          category: updated.category,
          difficulty: updated.difficulty,
          stemPreview: updated.stem.slice(0, 120),
          hasReferenceAnswer: quality.hasReferenceAnswer,
          materialQuality: quality.level,
          materialIssues: quality.issues
        }
      : item
  )
}
