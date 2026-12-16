import type { QuestionFacets } from '../../../shared/contracts'
import { UNLABELED_REGION_FILTER, expandRegionAliases } from '../../../shared/region'
import { splitSearchTerms } from '../../../shared/search'
import {
  expandCategoryAliases,
  isWholeXingceModule,
  normalizeXingceModule
} from '../../../shared/study-constants'
import { type EssayWordLimit, extractWordLimit } from '../../../shared/shenlun-rubric'
import {
  readLocalStorage,
  removeLocalStorage,
  writeLocalStorage
} from '../hooks/useLocalStorageState'

export type { EssayWordLimit }
export { extractWordLimit }

/** 在正文中查找关键词匹配片段（支持空格分隔多词，用于知识中心与全局检索预览） */
export function extractSearchSnippet(
  content: string,
  query: string,
  maxLength = 72
): string | null {
  const fullNeedle = query.trim().toLowerCase()
  if (!fullNeedle || !content) return null
  const plain = content
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]+\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[#>*_`]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const lower = plain.toLowerCase()
  let idx = lower.indexOf(fullNeedle)
  if (idx < 0) {
    const terms = splitSearchTerms(query).sort((a, b) => b.length - a.length)
    for (const term of terms) {
      idx = lower.indexOf(term.toLowerCase())
      if (idx >= 0) break
    }
  }
  if (idx < 0) return null
  const start = Math.max(0, idx - 18)
  const end = Math.min(plain.length, start + maxLength)
  return `${start > 0 ? '…' : ''}${plain.slice(start, end)}${end < plain.length ? '…' : ''}`
}

export interface ExamCountdown {
  daysLeft: number
  status: 'upcoming' | 'today' | 'passed'
}

/** 计算目标考试日期距今天的日历天数差（严格 YYYY-MM-DD 本地自然日） */
export function computeExamCountdown(
  examGoalDate?: string,
  nowDate: Date = new Date()
): ExamCountdown | null {
  if (!examGoalDate || !/^\d{4}-\d{2}-\d{2}$/.test(examGoalDate)) return null
  const [y, m, d] = examGoalDate.split('-').map(Number)
  if (!y || !m || !d) return null
  const target = new Date(y, m - 1, d)
  if (target.getFullYear() !== y || target.getMonth() !== m - 1 || target.getDate() !== d) {
    return null
  }
  const today = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate())
  const daysLeft = Math.round((target.getTime() - today.getTime()) / 86_400_000)
  return {
    daysLeft,
    status: daysLeft > 0 ? 'upcoming' : daysLeft === 0 ? 'today' : 'passed'
  }
}

/** 规范化展示教材/题目来源（去掉「本地资料/」前缀及常见文档后缀） */
export function formatMaterialSource(source?: string): string {
  const trimmed = source?.trim() ?? ''
  if (!trimmed) return ''
  const withoutPrefix = trimmed.replace(/^本地资料[\\/]+/, '')
  const segments = withoutPrefix.split(/[\\/]+/).filter(Boolean)
  const leaf = segments[segments.length - 1] ?? withoutPrefix
  return leaf.replace(/\.(pdf|docx?|md|txt)$/i, '')
}

/** 读取已记忆的筛选地区（页内未单独选择时回退全局默认考区） */
export function readStoredRegion(storageKey: string, fallbackRegion = ''): string {
  return readLocalStorage(storageKey, fallbackRegion)
}

/** 持久化当前选择的筛选地区 */
export function writeStoredRegion(storageKey: string, region: string): void {
  if (region) writeLocalStorage(storageKey, region)
  else removeLocalStorage(storageKey)
}

// ---- 专项练习 / 模考筛选联动：地区、年份、试卷、模块的纯逻辑 ----

/** 判断是否为资料分析模块：与主进程 StudyService 同口径（经行测模块归一后比较），
 *  同时覆盖「资料分析-xxx」二级前缀与「文字资料 / 表格资料」等独立子类目 */
export function isDataAnalysisCategory(category: string): boolean {
  return normalizeXingceModule(category) === '资料分析'
}

/** 资料分析按整套材料 5 题取整，并限制在 5 到 100 之间 */
export function snapDataAnalysisCount(value: number): number {
  return Math.max(5, Math.min(100, Math.round(value / 5) * 5))
}

/** 筛选地区是否仍可用：空值与「专项教材 / 未标注」哨兵始终可用（哨兵不在候选地区列表里属正常）；
 *  其余地区须出现在候选列表中，兼容「江苏 / 江苏省」这类仍能被主进程识别的同义旧写法 */
export function isRegionFilterUsable(region: string, regions: readonly string[]): boolean {
  if (!region || region === UNLABELED_REGION_FILTER) return true
  if (regions.includes(region)) return true
  return expandRegionAliases(region).some((alias) => regions.includes(alias))
}

/** 地区不在候选列表中时回退为空（全部地区），否则原样保留 */
export function reconcileRegion(region: string, regions: readonly string[]): string {
  return isRegionFilterUsable(region, regions) ? region : ''
}

/** 年份不在候选列表中时清空 */
export function reconcileYear(year: string, years: readonly number[]): string {
  return year && !years.includes(Number(year)) ? '' : year
}

/** 试卷不在候选列表中时清空 */
export function reconcilePaper(paper: string, papers: readonly string[]): string {
  return paper && !papers.includes(paper) ? '' : paper
}

/** 专项练习进入时的初始地区：
 *  - 错题复习与 URL 深链（带模块 / 只练错题 / 收藏 / 学习计划直达）不套用记住的地区与默认考区，
 *    避免其他地区的错题、收藏或推荐题目被静默过滤；
 *  - 普通入口沿用上次记住的地区，未记住时回落到用户在设置里配置的「目标考区（默认地区）」 */
export function resolvePracticeEntryRegion(options: {
  review: boolean
  deepLink: boolean
  defaultRegion: string
  storedRegion: string
}): string {
  if (options.review || options.deepLink) return ''
  return options.storedRegion || options.defaultRegion
}

/** 专项练习进入时的初始题数：仅资料分析整组训练按整套 5 题取整；
 *  只练错题 / 只练收藏 / 只练未做凑不齐整套，保持原题数 */
export function resolvePracticeEntryCount(initial?: {
  count?: number
  category?: string
  onlyWrong?: boolean
  onlyFavorite?: boolean
  onlyUnattempted?: boolean
}): number {
  const baseCount = initial?.count ?? 10
  return initial?.category &&
    isDataAnalysisCategory(initial.category) &&
    !initial.onlyWrong &&
    !initial.onlyFavorite &&
    !initial.onlyUnattempted
    ? snapDataAnalysisCount(baseCount)
    : baseCount
}

/** 拆出「父模块-子类目」里的父模块与子类目（与主进程 selectPractice 一致，只认第一个半角连字符） */
function splitSubCategory(category: string): { parent: string; sub: string } | undefined {
  const raw = category.trim()
  const dashIndex = raw.indexOf('-')
  if (dashIndex < 0) return undefined
  const parent = raw.slice(0, dashIndex).trim()
  const sub = raw.slice(dashIndex + 1).trim()
  return parent && sub ? { parent, sub } : undefined
}

/** 模块候选列表刷新后校正当前选中的模块：
 *  - 仍在列表里：原样保留；
 *  - 别名在列表里（如「言语理解」对应「言语理解与表达」）：切换为列表里的写法；
 *  - 「父模块-子类目」二级分类（如「判断推理-图形推理」）本身不在列表里，但父模块（或父模块别名）在列表里：
 *    保留，交给主进程 selectPractice 按父模块取池再按标签过滤。资料分析在主进程不走该回退，仍按失效清空；
 *  - 其余失效值：清空为全部模块 */
export function reconcileCategory(category: string, names: readonly string[]): string {
  if (!category || names.includes(category)) return category
  const aliases = expandCategoryAliases(category)
  const matched = names.find((name) => aliases.includes(name))
  if (matched) return matched
  if (!isDataAnalysisCategory(category)) {
    const subCategory = splitSubCategory(category)
    const parentAliases = subCategory ? expandCategoryAliases(subCategory.parent) : []
    if (parentAliases.some((alias) => names.includes(alias))) return category
  }
  if (
    isWholeXingceModule(category) &&
    names.some((name) => normalizeXingceModule(name) === normalizeXingceModule(category))
  ) {
    return category
  }
  return ''
}

export interface CategoryOption {
  name: string
  count: number
}

/** 受控下拉框的当前模块不在候选列表里（如保留下来的二级分类）时，补一个同名临时项，
 *  保证 select 的 value 始终有对应 option；临时项不重复计数（count 记 0，不影响「全部模块」合计） */
export function withCurrentCategoryOption(
  categories: CategoryOption[],
  category: string
): CategoryOption[] {
  if (!category || categories.some((item) => item.name === category)) return categories
  return [...categories, { name: category, count: 0 }]
}

export type FilterCascadeStep<C> =
  | { kind: 'reset'; facets: QuestionFacets; region: string; year: string; paper: string }
  | {
      kind: 'ready'
      /** facets 请求失败时为 undefined（此时不做校正，筛选值原样返回） */
      facets?: QuestionFacets
      region: string
      year: string
      paper: string
      categories: C
    }
  | {
      kind: 'categories-failed'
      facets?: QuestionFacets
      region: string
      year: string
      paper: string
    }

/** 筛选级联刷新：先取 facets 校正失效的地区 / 年份 / 试卷，再用校正后的有效值请求模块列表。
 *  有筛选值被校正时不请求模块列表（返回 reset，调用方以新值重跑），
 *  避免切换地区时模块请求带着过期的年份 / 试卷返回空列表而误清当前模块 */
export async function runFilterCascade<C>(options: {
  region: string
  year: string
  paper: string
  loadFacets: () => Promise<QuestionFacets>
  loadCategories: (valid: { year: string; paper: string }) => Promise<C>
}): Promise<FilterCascadeStep<C>> {
  const { region, year, paper, loadFacets, loadCategories } = options
  const requestCategories = async (facets?: QuestionFacets): Promise<FilterCascadeStep<C>> => {
    try {
      const categories = await loadCategories({ year, paper })
      return { kind: 'ready', facets, region, year, paper, categories }
    } catch {
      return { kind: 'categories-failed', facets, region, year, paper }
    }
  }
  let facets: QuestionFacets
  try {
    facets = await loadFacets()
  } catch {
    // facets 失败不阻断模块列表：沿用未校正的筛选值继续请求
    return requestCategories()
  }
  const nextRegion = reconcileRegion(region, facets.regions)
  if (nextRegion !== region) {
    // 地区已失效：先只重置地区，年份 / 试卷留待以新地区重跑时再校正
    return { kind: 'reset', facets, region: nextRegion, year, paper }
  }
  const nextYear = reconcileYear(year, facets.years)
  const nextPaper = reconcilePaper(paper, facets.papers)
  if (nextYear !== year || nextPaper !== paper) {
    return { kind: 'reset', facets, region, year: nextYear, paper: nextPaper }
  }
  return requestCategories(facets)
}

/** 地区级联选择器第三栏「全部试卷」摘要项的文案；哨兵值不得出现在可见文案里 */
export function formatRegionPaperScopeLabel(value: string): string {
  if (value === UNLABELED_REGION_FILTER) return '专项教材 / 未标注 · 全部试卷'
  return value ? `${value} · 全部试卷` : '全部试卷'
}

export interface DocumentCategoryBucket {
  key: string
  label: string
  count: number
}

const GENERIC_DOC_TAGS = new Set([
  '申论',
  '行测',
  '申论方法',
  '申论知识',
  '申论素材',
  '行测方法',
  '行测知识'
])

/** 判断知识文档是否为题库切分的碎片素材（如 kg-sc-* 政策/金句卡片） */
export function isMaterialFragmentDoc(doc: { id: string }): boolean {
  return doc.id.includes(':kg-sc-') || doc.id.startsWith('kg-sc-')
}

/** 知识中心阅读排序：体系手册/专题汇编优先展示，碎片素材排后；同组按中文标题排序 */
export function sortDocumentsForReading<T extends { id: string; title: string }>(docs: T[]): T[] {
  return [...docs].sort((a, b) => {
    const fragA = isMaterialFragmentDoc(a) ? 1 : 0
    const fragB = isMaterialFragmentDoc(b) ? 1 : 0
    if (fragA !== fragB) return fragA - fragB
    return a.title.localeCompare(b.title, 'zh-CN')
  })
}

const SHENLUN_KNOWLEDGE_TYPES = ['政策理论', '金句', '案例', '范文'] as const

/** 提取当前知识中心视图下的分类筛选胶囊及条数 */
export function classifyDocumentFilters<T extends { id: string; tags: string[] }>(
  docs: T[],
  subject: 'xingce' | 'shenlun' | 'common',
  kind: 'knowledge' | 'method' | 'pattern'
): DocumentCategoryBucket[] {
  const buckets: DocumentCategoryBucket[] = [{ key: 'all', label: '全部', count: docs.length }]
  if (subject === 'shenlun' && kind === 'knowledge') {
    const handbookCount = docs.filter((d) => !isMaterialFragmentDoc(d)).length
    if (handbookCount > 0) {
      buckets.push({ key: 'handbook', label: '手册与汇编', count: handbookCount })
    }
    for (const typeName of SHENLUN_KNOWLEDGE_TYPES) {
      const cnt = docs.filter((d) => isMaterialFragmentDoc(d) && d.tags.includes(typeName)).length
      if (cnt > 0) buckets.push({ key: typeName, label: typeName, count: cnt })
    }
    return buckets
  }

  const tagCounts = new Map<string, number>()
  for (const doc of docs) {
    for (const rawTag of doc.tags) {
      const tag = rawTag.trim()
      if (!tag || GENERIC_DOC_TAGS.has(tag)) continue
      tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1)
    }
  }
  const topTags = [...tagCounts.entries()]
    .filter(([, count]) => count >= 2)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-CN'))
    .slice(0, 6)
  for (const [tag, count] of topTags) {
    buckets.push({ key: `tag:${tag}`, label: tag, count })
  }
  return buckets
}

/** 按分类键值过滤知识文档列表 */
export function filterDocumentsByCategory<T extends { id: string; tags: string[] }>(
  docs: T[],
  categoryKey: string,
  subject: 'xingce' | 'shenlun' | 'common',
  kind: 'knowledge' | 'method' | 'pattern'
): T[] {
  if (!categoryKey || categoryKey === 'all') return docs
  if (subject === 'shenlun' && kind === 'knowledge') {
    if (categoryKey === 'handbook') return docs.filter((d) => !isMaterialFragmentDoc(d))
    return docs.filter((d) => isMaterialFragmentDoc(d) && d.tags.includes(categoryKey))
  }
  if (categoryKey.startsWith('tag:')) {
    const targetTag = categoryKey.slice(4)
    return docs.filter((d) => d.tags.includes(targetTag))
  }
  return docs
}
