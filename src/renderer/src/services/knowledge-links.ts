import type { KnowledgeDocument, Question } from '@shared/contracts'
import { APP_ROUTES } from '@shared/routes'
import type { ShenlunQuestionType } from '@shared/shenlun'
import {
  XINGCE_MODULE_ORDER,
  isShenlunCategoryName,
  normalizeXingceModule
} from '@shared/study-constants'
import { isMaterialFragmentDoc } from './study-helpers'

const GENERIC_TAGS = new Set([
  '行测',
  '申论',
  '真题',
  '国考',
  '省考',
  '联考',
  '公共基础',
  '综合',
  '方法',
  '知识',
  '规律'
])

const XINGCE_SUBCATEGORY_KEYWORDS: Array<{ keyword: string; category: string }> = [
  { keyword: '图形推理', category: '图形推理' },
  { keyword: '图推', category: '图形推理' },
  { keyword: '类比推理', category: '类比推理' },
  { keyword: '定义判断', category: '定义判断' },
  { keyword: '逻辑判断', category: '逻辑判断' },
  { keyword: '加强削弱', category: '逻辑判断' },
  { keyword: '翻译推理', category: '逻辑判断' },
  { keyword: '逻辑填空', category: '逻辑填空' },
  { keyword: '选词填空', category: '逻辑填空' },
  { keyword: '片段阅读', category: '片段阅读' },
  { keyword: '中心理解', category: '片段阅读' },
  { keyword: '语句表达', category: '语句表达' },
  { keyword: '资料分析', category: '资料分析' },
  { keyword: '百化分', category: '资料分析' },
  { keyword: '增长率', category: '资料分析' },
  { keyword: '基期', category: '资料分析' },
  { keyword: '比重', category: '资料分析' },
  { keyword: '数量关系', category: '数量关系' },
  { keyword: '数学运算', category: '数量关系' },
  { keyword: '政治理论', category: '政治理论' },
  { keyword: '常识判断', category: '常识判断' },
  { keyword: '判断推理', category: '判断推理' },
  { keyword: '言语理解', category: '言语理解与表达' }
]

function resolveShenlunTypeFromText(text: string): ShenlunQuestionType | undefined {
  if (/大作文|作文题?|申发论述|文章写作/.test(text)) return '作文题'
  if (/贯彻执行|应用文|公文题?/.test(text)) return '公文题'
  if (/综合分析|综合题/.test(text)) return '综合题'
  if (/归纳概括|提出对策|单一题/.test(text)) return '单一题'
  return undefined
}

/** 按文档科目与类型生成可直达的前端路由 */
export function routeForDocument(doc: Pick<KnowledgeDocument, 'id' | 'subject' | 'kind'>): string {
  const query = `?docId=${encodeURIComponent(doc.id)}`
  if (doc.kind === 'pattern') return `${APP_ROUTES.patterns}${query}`
  if (doc.subject === 'shenlun') {
    return doc.kind === 'method'
      ? `${APP_ROUTES.thinkingShenlun}${query}`
      : `${APP_ROUTES.knowledgeShenlun}${query}`
  }
  return doc.kind === 'method'
    ? `${APP_ROUTES.thinkingXingce}${query}`
    : `${APP_ROUTES.knowledgeXingce}${query}`
}

export function documentKindLabel(kind: KnowledgeDocument['kind']): string {
  if (kind === 'method') return '方法'
  if (kind === 'pattern') return '规律'
  return '知识'
}

function splitCategoryTokens(category: string): string[] {
  const cleaned = category.trim()
  if (!cleaned) return []
  const parts = cleaned
    .split(/[-—/·\s]+/)
    .map((part) => part.trim())
    .filter((part) => part.length >= 2)
  const tokens = new Set<string>([cleaned, ...parts])
  const normalizedModule = normalizeXingceModule(cleaned)
  if (normalizedModule && normalizedModule !== '其他') {
    tokens.add(normalizedModule)
    if (normalizedModule === '言语理解与表达') tokens.add('言语理解')
  }
  return [...tokens]
}

/** 为单道题目匹配最相关的知识 / 方法 / 规律文档（过滤低相关噪音） */
export function matchRelatedDocuments(
  question: Pick<Question, 'subject' | 'category' | 'tags'>,
  documents: KnowledgeDocument[],
  limit = 3
): KnowledgeDocument[] {
  if (!documents.length || limit <= 0) return []
  const categoryTokens = splitCategoryTokens(question.category)
  const primaryCategory = question.category.trim()
  const questionTags = question.tags
    .map((tag) => tag.trim())
    .filter((tag) => tag.length >= 2 && !GENERIC_TAGS.has(tag) && !/^第\d+套$/.test(tag))

  const scored: Array<{ doc: KnowledgeDocument; score: number }> = []
  for (const doc of documents) {
    // 严格隔离跨科目文档（允许 common 通用规律/方法）
    if (doc.subject !== question.subject && doc.subject !== 'common') continue
    let score = 0
    const docTags = doc.tags.map((tag) => tag.trim())
    const title = doc.title.trim()
    const summary = doc.summary.trim()

    let topicMatched = false
    for (const token of categoryTokens) {
      const exactWeight = token === primaryCategory ? 12 : 8
      if (docTags.some((tag) => tag === token || tag.includes(token) || token.includes(tag))) {
        score += exactWeight
        topicMatched = true
      } else if (title.includes(token)) {
        score += exactWeight - 2
        topicMatched = true
      } else if (summary.includes(token)) {
        score += 4
        topicMatched = true
      }
    }

    for (const qTag of questionTags) {
      if (docTags.includes(qTag) || title.includes(qTag)) {
        score += 5
        topicMatched = true
      }
    }

    if (!topicMatched) continue
    if (doc.subject === question.subject) score += 3
    if (doc.kind === 'method') score += 2
    else if (doc.kind === 'pattern') score += 1
    // 申论碎片素材卡（单条案例/金句）在错题直达时降权，优先呈现完整方法论/知识体系
    if (isMaterialFragmentDoc(doc)) score -= 6

    if (score >= 10) scored.push({ doc, score })
  }

  return scored
    .sort((a, b) => b.score - a.score || a.doc.title.localeCompare(b.doc.title, 'zh-CN'))
    .slice(0, limit)
    .map((entry) => entry.doc)
}

/** 根据知识 / 方法 / 规律文档推导「练 5 题检验」专项练习直达链接 */
export function buildPracticeLinkForDocument(
  doc: Pick<KnowledgeDocument, 'subject' | 'title' | 'tags' | 'summary'>,
  count = 5
): string {
  const haystack = [doc.title, ...doc.tags, doc.summary].join(' ')
  const params = new URLSearchParams()
  params.set('count', String(Math.max(1, Math.min(20, Math.round(count)))))
  params.set('recommended', `知识检验：${doc.title.slice(0, 24)}`)

  if (doc.subject === 'shenlun' || doc.tags.some((tag) => isShenlunCategoryName(tag))) {
    const shenlunParams = new URLSearchParams()
    const matchedType = resolveShenlunTypeFromText(haystack)
    if (matchedType) shenlunParams.set('type', matchedType)
    const qs = shenlunParams.toString()
    return qs ? `${APP_ROUTES.shenlunSolution}?${qs}` : APP_ROUTES.shenlunSolution
  }

  params.set('subject', 'xingce')
  const matchedSub = XINGCE_SUBCATEGORY_KEYWORDS.find((item) => haystack.includes(item.keyword))
  if (matchedSub) {
    params.set('category', matchedSub.category)
  } else {
    const matchedModule = XINGCE_MODULE_ORDER.find((mod) => haystack.includes(mod))
    if (matchedModule) params.set('category', matchedModule)
  }
  return `${APP_ROUTES.practice}?${params.toString()}`
}
