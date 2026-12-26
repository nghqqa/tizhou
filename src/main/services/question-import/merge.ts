import { createHash } from 'node:crypto'
import { yamlQuote } from '../../utils/common'
import type { DirectQuestion, ParsedQuestion, ParsedSolution } from './types'

/** 题干可用性：不以字数设限（类比推理的「水：冰」「词语：词语」是合法短题干），
 *  只拒绝空题干与去掉图片引用、HTML 标签和标点后不足 2 个实义字符（汉字/字母/数字）的残渣；
 *  带图片引用的题干（图形题题干即图片）直接可用。选项数量门禁由调用方另行判定。 */
export function isUsableStem(stem: string | undefined): boolean {
  const text = String(stem ?? '')
  if (/!\[[^\]]*\]\([^)]*\)/.test(text)) return true
  return text.replace(/<[^>]*>/g, '').replace(/[^\p{L}\p{N}]/gu, '').length >= 2
}

// 组题标识：同一来源同一套的小题共享 groupId（资料分析一组材料带 N 道连续小题）
function groupKey(sourceFile: string, set: number): string {
  return `kbg-${createHash('sha256').update(`${sourceFile}\n${set}`).digest('hex').slice(0, 16)}`
}

// 去重签名：题干+材料全量归一化 + 首选项前缀，跨来源按精确匹配（OCR 与网络文本的标点差异不保证命中）。
// 首选项为图片（图形推理选项 text 常为空）时，不同题会因题干雷同而同签名误判重复：
// 可选第 4 参纳入首选项图片引用（为空时签名与三参调用完全一致）
export function directSignature(
  stem: string,
  material: string,
  firstOption: string,
  firstOptionImage?: string
): string {
  const image = String(firstOptionImage ?? '').replace(/\s+/g, '')
  return `${String(stem ?? '').replace(/\s+/g, '')}|${String(material ?? '').replace(/\s+/g, '')}|${String(
    firstOption ?? ''
  )
    .replace(/\s+/g, '')
    .slice(0, 50)}${image ? `|${image}` : ''}`
}

// ---- 配对一致性校验：解析册重印题干 vs 题本题干的字符二元组包含度 ----

function normalizeForAlignment(value: string): string {
  return (
    String(value ?? '')
      // 图片引用与 HTML 标签（RapidDoc 表格/换行）两侧版本不一，不参与相似度
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/<\/?[a-zA-Z][^>]*>/g, '')
      .replace(/[\s\p{P}\p{S}]/gu, '')
      .slice(0, 140)
  )
}

export function alignmentScore(stem: string, stemExcerpt: string | undefined): number {
  if (!stemExcerpt) return 1 // 无重印可比（如书尾分组答案），不参与对齐判定
  const query = normalizeForAlignment(stem)
  const target = normalizeForAlignment(stemExcerpt)
  if (query.length < 4 || target.length < 4) return 0
  const queryGrams = new Set<string>()
  for (let index = 0; index + 1 < query.length; index += 1)
    queryGrams.add(query.slice(index, index + 2))
  // 重印片段里的二元组去重：重复出现的片段只计一次，得分不超过 1
  const targetGrams = new Set<string>()
  for (let index = 0; index + 1 < target.length; index += 1)
    targetGrams.add(target.slice(index, index + 2))
  let hit = 0
  for (const gram of targetGrams) if (queryGrams.has(gram)) hit += 1
  return hit / queryGrams.size
}

export const ALIGNMENT_THRESHOLD = 0.55
export const ALIGNMENT_ABORT_RATE = 0.4
export const ALIGNMENT_MIN_VERIFIABLE = 10

export function mergeDirectQuestions(
  questions: ParsedQuestion[],
  solutions: Map<string, ParsedSolution>,
  answerGroups: Map<string, string>,
  options: {
    subject: string
    category: string
    sourceFile: string
    tags: string[]
    /** 解析条目 → 解析册 sourceId（来源证据分别记录题本页与解析册页） */
    solutionSourceOf?: Map<string, string>
    /** 独立答案册按段标题索引的答案（如 "考点刷题1-5" -> "A"），优先于纯套号匹配 */
    sectionAnswers?: Map<string, string>
  }
): {
  items: DirectQuestion[]
  skippedNoAnswer: number
  skippedIncomplete: number
  skippedMisaligned: number
  verifiable: number
  verifiedPassed: number
  offsetAdjustedSets: number
  aborted: boolean
} {
  const items: DirectQuestion[] = []
  let skippedNoAnswer = 0
  let skippedIncomplete = 0
  let skippedMisaligned = 0
  let verifiable = 0
  const scores: number[] = []
  for (const question of questions) {
    // 空题干 / 标点残渣 / 选项不足仍丢弃；合法短题干（类比推理「水：冰」）不再按 8 字门禁丢弃
    if (!isUsableStem(question.stem) || question.options.length < 2) {
      skippedIncomplete += 1
      continue
    }
    const key = `${question.set}-${question.num}`
    const solution = solutions.get(key)
    const sectionAnswer = question.sectionTitle
      ? options.sectionAnswers?.get(
          `${question.sectionTitle}-${question.sectionQuestionNum ?? question.num}`
        )
      : undefined
    const groupAnswer = sectionAnswer ?? answerGroups.get(key)
    const answerText = (solution?.answer || groupAnswer || '').toUpperCase().replace(/[^A-D]/g, '')
    if (!answerText) {
      skippedNoAnswer += 1
      continue
    }
    // 配对校验：解析册重印题干与题本题干不匹配 → 疑似套号错位，剔除该题
    if (solution?.stemExcerpt) {
      verifiable += 1
      const score = alignmentScore(question.stem, solution.stemExcerpt)
      scores.push(score)
      if (score < ALIGNMENT_THRESHOLD) {
        skippedMisaligned += 1
        continue
      }
    }
    const rate =
      solution?.origin?.rate ??
      (solution?.answerRate !== undefined ? solution.answerRate * 100 : undefined)
    const difficulty =
      rate === undefined ? 2 : rate >= 80 ? 1 : rate >= 65 ? 2 : rate >= 50 ? 3 : rate >= 35 ? 4 : 5
    const explanation =
      [solution?.qtype, solution?.explanation].filter(Boolean).join('\n\n') || '该题暂未提供解析。'
    items.push({
      id: `kb-d${createHash('sha256')
        .update(`${options.sourceFile}\n${key}`)
        .digest('hex')
        .slice(0, 19)}`,
      set: question.set,
      num: question.num,
      groupId: groupKey(options.sourceFile, question.set),
      groupOrder: question.num,
      subject: options.subject,
      category: options.category,
      tags: [...new Set([...options.tags, `第${question.set}套`])],
      sourceFile: options.sourceFile,
      year: solution?.origin?.year,
      region: solution?.origin?.region || undefined,
      questionType: answerText.length > 1 ? 'multiple' : 'single',
      difficulty,
      stem: question.stem,
      options: question.options,
      material: question.material,
      cleanupWarnings: solution?.cleanupWarnings,
      lineStart: question.lineStart,
      materialLineRange: question.materialLineRange,
      solutionLineStart: solution?.lineStart,
      solutionSourceId: solution
        ? options.solutionSourceOf?.get(`${question.set}-${question.num}`)
        : undefined,
      answer: answerText.split(''),
      explanation
    })
  }
  // 整书对齐率过低 → 题本与解析册疑似套号错位，中止该书导入（防止题目配错答案整批入库）
  const aborted =
    verifiable >= ALIGNMENT_MIN_VERIFIABLE && skippedMisaligned / verifiable > ALIGNMENT_ABORT_RATE
  return {
    items,
    skippedNoAnswer,
    skippedIncomplete,
    skippedMisaligned,
    verifiable,
    verifiedPassed: verifiable - skippedMisaligned,
    offsetAdjustedSets: 0,
    aborted
  }
}

export function directQuestionMarkdown(question: DirectQuestion): string {
  const frontmatter = [
    '---',
    `id: ${yamlQuote(question.id)}`,
    `subject: ${yamlQuote(question.subject)}`,
    `category: ${yamlQuote(question.category)}`,
    `tags: ${JSON.stringify(question.tags)}`,
    `source: ${yamlQuote(`本地资料/${question.sourceFile}`)}`,
    `sourceFile: ${yamlQuote(question.sourceFile)}`,
    'confidence: 1.00',
    'reviewStatus: "pending"',
    'generatedBy: "direct-import"',
    ...(question.year ? [`year: ${question.year}`] : []),
    ...(question.region ? [`region: ${yamlQuote(question.region)}`] : []),
    ...(question.paper ? [`paper: ${yamlQuote(question.paper)}`] : []),
    'kind: "question"',
    `questionType: ${yamlQuote(question.questionType)}`,
    `difficulty: ${question.difficulty}`,
    `stem: ${yamlQuote(question.stem)}`,
    ...(question.material ? [`material: ${yamlQuote(question.material)}`] : []),
    ...(question.groupId ? [`groupId: ${yamlQuote(question.groupId)}`] : []),
    ...(question.groupOrder !== undefined ? [`groupOrder: ${question.groupOrder}`] : []),
    `options: ${JSON.stringify(question.options)}`,
    `answer: ${JSON.stringify(question.answer)}`,
    `explanation: ${yamlQuote(question.explanation)}`,
    '---'
  ]
  const body = [
    '',
    // 共享材料（含图表/表格）置顶：资料分析先看材料再看题，图表缺失一眼可见
    ...(question.material ? ['## 共享材料', '', question.material, ''] : []),
    '# 题目',
    '',
    question.stem,
    '',
    ...(question.options.length
      ? [
          '## 选项',
          '',
          ...question.options.map((option) =>
            option.image
              ? `${option.key}. ${option.text ? `${option.text} ` : ''}![选项${option.key}](${option.image})`
              : `${option.key}. ${option.text}`
          ),
          ''
        ]
      : []),
    '## 答案',
    '',
    question.answer.join('、'),
    '',
    '## 解析',
    '',
    question.explanation
  ]
  return [...frontmatter, ...body].join('\n') + '\n'
}
