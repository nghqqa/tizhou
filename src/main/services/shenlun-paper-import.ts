// 申论真题整卷确定性解析器（如粉笔导出的标准国/省考申论试卷）：
// 版式特征：前置集中「给定材料 / 给定资料」（分篇材料1..N）+ 集中「作答要求」（第一题..第N题）+ 末尾可选「答题纸」或「参考解析」。
// 不调用 AI 模型；保持输入 lines 的 0-based 行号与外层 pageMap 严格平行，确保来源页证据精确可用。
import { extractRegionFromText } from '../../shared/region'
import { classifyShenlunType } from '../../shared/shenlun'
import type { ParsedEssayBook, ParsedEssayUnit } from './question-import'

const CJK_CHAR = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/
const WIDE_CHAR = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/

const INLINE_PAPER_NOISE = [
  /[·•.]?\s*本试卷由粉笔用户[^\n]{0,40}?生成(?:\s*第\s*\d+\s*页\s*[,，/]?\s*共\s*\d+\s*页)?/g,
  /扫描二维码\s*下载[「“"'《]?粉笔[」”"'》]?\s*APP/gi,
  /听课刷题\s*[·•.。]?\s*就用粉笔/g
] as const

const STANDALONE_IMAGE_RE = /^!\[[^\]]*\]\([^)]*\)$/
const PURE_PAGE_NUMBER_RE = /^\d{1,4}$/
const LEADER_LINE_RE = /^[.。…·•]{2,}\s*\d{0,4}$/
const FOOTER_PAGE_RE = /^#{0,4}\s*[·•.]?\s*第\s*\d{1,4}\s*页(?:\s*[,，/]\s*共\s*\d{1,4}\s*页)?\s*$/
const FENBI_WATERMARK_RE = /^#{0,4}\s*(?:Fb\s*)?粉笔(?:公考|模考|APP)?\s*$/i
const GRID_COUNTER_RE = /^\d{2,4}\s*字$/

const PAPER_TITLE_KEYWORD_RE =
  /申论|公考|公务员|联考|省考|国考|真题|模考|模拟|试卷|行政执法|综合管理|通用卷|县级|市地|副省/
const YEAR_RE = /((?:19|20)\d{2})\s*年?/

const PAPER_MATERIALS_HEADER_RE =
  /^(?:第[一二三四五六七八九十0-9]{1,2}部分\s*|[一二三四五六七八九十0-9]{1,2}[、.．]\s*)?给定(?:材料|资料)\s*[:：]?\s*$/
const MATERIAL_BLOCK_STANDALONE_RE =
  /^((?:给定)?(?:材料|资料)\s*([一二三四五六七八九十\d]{1,2}))\s*[:：]?\s*$/
const MATERIAL_BLOCK_COLON_RE =
  /^((?:给定)?(?:材料|资料)\s*([一二三四五六七八九十\d]{1,2}))\s*[:：]\s*(.+)$/

const PAPER_PROMPTS_HEADER_RE =
  /^(?:第[一二三四五六七八九十0-9]{1,2}部分\s*|[一二三四五六七八九十0-9]{1,2}[、.．]\s*)?(?:作答要求|申论要求|试题要求|作答题目|问题及要求|试题与要求)\s*[:：]?\s*$/
const ANSWER_SHEET_HEADER_RE = /^(?:申论)?(?:答题纸|答题卡|作答区域|答题区域)\s*[:：]?\s*$/
const SOLUTION_HEADER_RE =
  /^(?:【\s*)?(?:参考答案及解析|参考答案与解析|答案及解析|答案与解析|参考答案|参考解析|答案解析|评分标准|评分细则)(?:\s*】)?\s*[:：]?\s*$/

const OBJECTIVE_OPTION_RE = /^[A-D]\s*[.、．]\s*\S/
const REQUIREMENT_PREFIX_RE = /^要求\s*[:：]\s*(.*)$/
const DASHED_DECORATION_RE = /\s*(?:[-－—–=]{3,}|(?:[-－—–一]\s*[·•.．]\s*){3,})[\s\S]*$/

// 三档题号：A 档「第一题 / 第1题 / 第一大题 / 题目一 / 问题一」，B 档「一、/（一）」，C 档「1./（1）」
const PROMPT_A_RE =
  /^【?\s*(?:第\s*([一二三四五六七八九十\d]{1,2})\s*大?题|(?:题目|问题)\s*([一二三四五六七八九十\d]{1,2}))\s*】?(?:\s*[:：.、．]\s*(.*)|\s+(.*)|([（(]\s*\d{1,2}\s*分\s*[)）].*))?$/
const PROMPT_B_RE =
  /^(?:([一二三四五六七八九十]{1,2})\s*[、.．]\s*(.*)|[（(]\s*([一二三四五六七八九十]{1,2})\s*[)）]\s*(.*))$/
const PROMPT_C_RE = /^(?:(\d{1,2})\s*[.、．]\s*(?!\d)(.*)|[（(]\s*(\d{1,2})\s*[)）]\s*(.*))$/

const FULL_MATERIAL_SCOPE_RE = /(?:全部|所有|整篇|各则|上述|以上)\s*(?:给定)?(?:资料|材料)/
const EXPLICIT_MATERIAL_REF_RE =
  /(?:给定资料|给定材料|资料|材料)\s*([一二三四五六七八九十\d]+(?:\s*[、,，和与及\-～~—–至]\s*[一二三四五六七八九十\d]+)*)/g
const FALLBACK_ESSAY_CUE_RE =
  /(要求\s*[:：]|[（(]\s*\d{1,2}\s*分\s*[)）]|写一篇文章|自拟题目|不少于\s*\d+\s*字|不超过\s*\d+\s*字)/
const C_TIER_NEW_PROMPT_CUE_RE =
  /(?:\d{1,2}\s*分|根据(?:给定)?(?:材料|资料)|结合(?:全部|给定)?(?:材料|资料)|请你|假[如设]你是|围绕[“"「]|以[“"「].+[”"」]为题)/
const SUB_REQUIREMENT_GUARD_RE =
  /(?:\d{1,2}\s*分[）)]|根据|结合|请|材料|资料|写一篇|简报|报告|发言稿|倡议书|对策|概括|简述|分析|谈谈|如何理解)/

const CN_NUM_MAP: Readonly<Record<string, number>> = {
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10
}

const CN_DIGITS = ['', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十'] as const

type PromptTier = 'A' | 'B' | 'C'

interface NormalizedLine {
  lineIndex: number
  text: string
  stripped: string
}

interface MaterialBlock {
  index: number
  title: string
  bodyLines: string[]
  startLine: number
  endLine: number
}

interface RawPromptEntry {
  seq: number
  headerLabel: string
  lineStart: number
  lines: string[]
  trailingScore?: string
}

function parseCnOrArabicNum(token: string | undefined): number | null {
  const trimmed = (token ?? '').trim()
  if (!trimmed) return null
  if (/^\d+$/.test(trimmed)) return Number(trimmed)
  if (trimmed.length === 1 && CN_NUM_MAP[trimmed]) return CN_NUM_MAP[trimmed] ?? null
  const c0 = trimmed[0]
  const c1 = trimmed[1]
  if (trimmed.startsWith('十') && trimmed.length === 2 && c1 && CN_NUM_MAP[c1]) {
    return 10 + CN_NUM_MAP[c1]!
  }
  if (trimmed.endsWith('十') && trimmed.length === 2 && c0 && CN_NUM_MAP[c0]) {
    return CN_NUM_MAP[c0]! * 10
  }
  return null
}

function toChineseSeqLabel(seq: number): string {
  if (seq >= 1 && seq <= 10) return `第${CN_DIGITS[seq]}题`
  return `第${seq}题`
}

function normalizePaperLine(value: string): string {
  return String(value ?? '')
    .replace(/\u3000/g, ' ')
    .replace(new RegExp(`(${WIDE_CHAR.source})[ \\t]+(?=${CJK_CHAR.source})`, 'g'), '$1')
    .replace(new RegExp(`(${CJK_CHAR.source})[ \\t]+(?=${WIDE_CHAR.source})`, 'g'), '$1')
    .replace(/[ \t]{2,}/g, ' ')
    .trim()
}

function stripHeadingDecorators(line: string): string {
  return line
    .replace(/^#{1,6}\s*/, '')
    .replace(/\*\*/g, '')
    .replace(/__/g, '')
    .trim()
}

function stripInlineNoise(line: string): string {
  let result = line
  for (const pattern of INLINE_PAPER_NOISE) result = result.replace(pattern, '')
  return result.replace(/[ \t]{2,}/g, ' ').trim()
}

function isStaticNoise(text: string, stripped: string): boolean {
  if (!text || !stripped) return true
  if (STANDALONE_IMAGE_RE.test(stripped)) return true
  if (PURE_PAGE_NUMBER_RE.test(stripped)) return true
  if (LEADER_LINE_RE.test(stripped)) return true
  if (FOOTER_PAGE_RE.test(text) || FOOTER_PAGE_RE.test(stripped)) return true
  if (FENBI_WATERMARK_RE.test(text) || FENBI_WATERMARK_RE.test(stripped)) return true
  if (GRID_COUNTER_RE.test(stripped)) return true
  return false
}

function normalizeHeaderKey(stripped: string): string {
  return stripped
    .replace(/\s*(?:Fb\s*)?粉笔\s*$/i, '')
    .replace(/\s+/g, '')
    .trim()
}

function matchMaterialStart(stripped: string): boolean {
  return (
    PAPER_MATERIALS_HEADER_RE.test(stripped) ||
    MATERIAL_BLOCK_STANDALONE_RE.test(stripped) ||
    MATERIAL_BLOCK_COLON_RE.test(stripped)
  )
}

function endsSentence(line: string): boolean {
  return /[。！？；…”"』」）)]$/.test(line.trim())
}

function startsProseParagraphBoundary(stripped: string): boolean {
  return (
    PAPER_MATERIALS_HEADER_RE.test(stripped) ||
    MATERIAL_BLOCK_STANDALONE_RE.test(stripped) ||
    MATERIAL_BLOCK_COLON_RE.test(stripped) ||
    PAPER_PROMPTS_HEADER_RE.test(stripped) ||
    REQUIREMENT_PREFIX_RE.test(stripped)
  )
}

function joinVisualParagraphs(rawLines: string[]): string[] {
  const paragraphs: string[] = []
  let buffer = ''
  const flush = (): void => {
    if (buffer.trim()) paragraphs.push(buffer.trim())
    buffer = ''
  }
  for (const raw of rawLines) {
    const line = normalizePaperLine(raw)
    if (!line) continue
    const stripped = stripHeadingDecorators(line)
    if (!buffer) {
      buffer = line
      continue
    }
    if (startsProseParagraphBoundary(stripped)) {
      flush()
      buffer = line
      continue
    }
    if (endsSentence(buffer)) {
      flush()
      buffer = line
      continue
    }
    buffer += line
  }
  flush()
  return paragraphs
}

function extractPaperTitle(
  prefixLines: NormalizedLine[],
  runningHeaders: Set<string>,
  sourceFile?: string
): string | undefined {
  const candidates = prefixLines.filter((entry) => {
    const len = entry.stripped.length
    return (
      len >= 4 &&
      len <= 60 &&
      PAPER_TITLE_KEYWORD_RE.test(entry.stripped) &&
      !REQUIREMENT_PREFIX_RE.test(entry.stripped) &&
      !ANSWER_SHEET_HEADER_RE.test(entry.stripped)
    )
  })
  const repeatedMatch = candidates.find((entry) =>
    runningHeaders.has(normalizeHeaderKey(entry.stripped))
  )
  const picked = repeatedMatch?.stripped ?? candidates[0]?.stripped
  if (picked) {
    return picked.replace(/\s*(?:Fb\s*)?粉笔\s*$/i, '').trim()
  }
  if (!sourceFile) return undefined
  const baseName = sourceFile
    .split(/[\\/]/)
    .pop()
    ?.replace(/\.[^.]+$/, '')
    .trim()
  return baseName || undefined
}

function matchPromptHeading(
  stripped: string,
  tier: PromptTier
): { num: number; rest: string; label: string } | undefined {
  if (tier === 'A') {
    const m = stripped.match(PROMPT_A_RE)
    if (!m) return undefined
    const rawNum = m[1] ?? m[2]
    const num = parseCnOrArabicNum(rawNum)
    if (!num || num < 1 || num > 10) return undefined
    const rest = (m[3] ?? m[4] ?? m[5] ?? '').trim()
    return { num, rest, label: toChineseSeqLabel(num) }
  }
  if (tier === 'B') {
    const m = stripped.match(PROMPT_B_RE)
    if (!m) return undefined
    const rawNum = m[1] ?? m[3]
    const num = parseCnOrArabicNum(rawNum)
    if (!num || num < 1 || num > 10) return undefined
    const rest = (m[2] ?? m[4] ?? '').trim()
    return { num, rest, label: toChineseSeqLabel(num) }
  }
  const m = stripped.match(PROMPT_C_RE)
  if (!m) return undefined
  const rawNum = m[1] ?? m[3]
  const num = parseCnOrArabicNum(rawNum)
  if (!num || num < 1 || num > 10) return undefined
  const rest = (m[2] ?? m[4] ?? '').trim()
  return { num, rest, label: toChineseSeqLabel(num) }
}

function detectPromptTier(entries: NormalizedLine[]): PromptTier | undefined {
  for (const tier of ['A', 'B', 'C'] as const) {
    for (const entry of entries) {
      const m = matchPromptHeading(entry.stripped, tier)
      if (m?.num === 1) return tier
    }
  }
  return undefined
}

function splitByPromptTier(
  entries: NormalizedLine[],
  tier: PromptTier,
  opts: { allowSubRequirementGuard: boolean }
): RawPromptEntry[] {
  const prompts: RawPromptEntry[] = []
  let current: RawPromptEntry | null = null
  let expected = 1
  let inRequirement = false

  for (const entry of entries) {
    const heading = matchPromptHeading(entry.stripped, tier)
    const canAdvance =
      heading !== undefined &&
      (heading.num === expected ||
        (tier === 'A' && heading.num === expected + 1 && heading.num <= 10))
    if (canAdvance && heading) {
      // C 档处于「要求：」子要求区内时严防误拆：短子要求不含大题线索时直接归并进当前要求
      if (opts.allowSubRequirementGuard && tier === 'C' && inRequirement) {
        const hasNewPromptCue = C_TIER_NEW_PROMPT_CUE_RE.test(entry.stripped)
        const isShortSubReq =
          entry.stripped.length < 60 && !SUB_REQUIREMENT_GUARD_RE.test(entry.stripped)
        if (!hasNewPromptCue || isShortSubReq) {
          if (current) current.lines.push(entry.text)
          continue
        }
      }
      if (current) prompts.push(current)
      const scoreMatch = heading.rest.match(/^([（(]\s*\d{1,2}\s*分\s*[)）])\s*[:：]?\s*(.*)$/)
      const initialBody = scoreMatch ? (scoreMatch[2]?.trim() ?? '') : heading.rest
      current = {
        seq: prompts.length + 1,
        headerLabel: heading.label,
        lineStart: entry.lineIndex,
        lines: initialBody ? [initialBody] : [],
        ...(scoreMatch?.[1] ? { trailingScore: scoreMatch[1] } : {})
      }
      expected = heading.num + 1
      inRequirement = false
      continue
    }
    if (current) {
      if (REQUIREMENT_PREFIX_RE.test(entry.stripped)) inRequirement = true
      current.lines.push(entry.text)
    }
  }
  if (current) prompts.push(current)
  return prompts
}

function assemblePromptStem(lines: string[], trailingScore?: string): string {
  let reqIdx = -1
  for (let i = 0; i < lines.length; i += 1) {
    if (REQUIREMENT_PREFIX_RE.test(stripHeadingDecorators(lines[i] ?? ''))) {
      reqIdx = i
      break
    }
  }
  const appendScore = (text: string): string =>
    trailingScore && !text.includes(trailingScore) ? `${text}${trailingScore}` : text
  if (reqIdx < 0) {
    const joined = joinVisualParagraphs(lines).join('\n')
    return joined ? appendScore(joined) : (trailingScore ?? '')
  }
  const rawStem = joinVisualParagraphs(lines.slice(0, reqIdx)).join('\n')
  const stemPart = rawStem ? appendScore(rawStem) : ''
  const firstReq = stripHeadingDecorators(lines[reqIdx] ?? '').match(REQUIREMENT_PREFIX_RE)
  const reqHead = (firstReq?.[1] ?? '').replace(DASHED_DECORATION_RE, '').trim()
  const reqTail = lines
    .slice(reqIdx + 1)
    .map((line) => line.replace(DASHED_DECORATION_RE, '').trim())
    .filter(Boolean)
  const requirement = joinVisualParagraphs([...(reqHead ? [reqHead] : []), ...reqTail]).join('\n')
  if (!requirement) return stemPart || (trailingScore ?? '')
  return stemPart ? `${stemPart}\n要求：${requirement}` : `要求：${requirement}`
}

function selectBlocksForPrompt(
  blocks: MaterialBlock[],
  stem: string,
  chapter: string
): MaterialBlock[] {
  if (blocks.length <= 1) return blocks
  if (chapter === '作文题' || FULL_MATERIAL_SCOPE_RE.test(stem)) return blocks

  const wanted = new Set<number>()
  for (const match of stem.matchAll(EXPLICIT_MATERIAL_REF_RE)) {
    const expr = match[1] ?? ''
    if (!expr) continue
    const range = expr.match(
      /^([一二三四五六七八九十\d]+)\s*[-～~—–至]\s*([一二三四五六七八九十\d]+)$/
    )
    if (range?.[1] && range[2]) {
      const start = parseCnOrArabicNum(range[1])
      const end = parseCnOrArabicNum(range[2])
      if (start && end && end >= start && end - start <= 12) {
        for (let n = start; n <= end; n += 1) wanted.add(n)
        continue
      }
    }
    for (const part of expr.split(/[、,，和与及\s]+/)) {
      const n = parseCnOrArabicNum(part)
      if (n) wanted.add(n)
    }
  }

  if (wanted.size === 0) return blocks
  const matched = blocks.filter((block) => wanted.has(block.index))
  return matched.length > 0 ? matched : blocks
}

function buildUnitTitle(headerLabel: string, stem: string): string {
  const firstLine = (stem.split('\n')[0] ?? stem)
    .replace(/[（(]\s*\d{1,2}\s*分\s*[)）][。.]?\s*$/, '')
    .trim()
  const prefix = `${headerLabel}：`
  const maxSummaryLen = 48 - prefix.length
  const summary =
    firstLine.length > maxSummaryLen ? `${firstLine.slice(0, maxSummaryLen - 1)}…` : firstLine
  return summary ? `${prefix}${summary}` : headerLabel
}

/**
 * 解析标准申论真题整卷（集中「给定材料/给定资料」 + 集中「作答要求」 + 可选「答题纸/参考解析」）。
 * 不识别任何教学单元时返回空列表；严格按输入 lines 下标产出 lineStart 与 materialLineRange。
 */
export function parseEssayPaper(
  lines: string[],
  options?: { sourceFile?: string }
): ParsedEssayBook {
  if (lines.length === 0) return { units: [], skipped: 0 }

  // 1) 保留与输入严格平行的行索引，仅做去噪规范化并统计跨页重复页眉
  const cleanedAt: Array<NormalizedLine | null> = []
  const freq = new Map<string, number>()

  for (let i = 0; i < lines.length; i += 1) {
    const normalized = stripInlineNoise(normalizePaperLine(lines[i] ?? ''))
    const stripped = stripHeadingDecorators(normalized)
    if (isStaticNoise(normalized, stripped)) {
      cleanedAt.push(null)
      continue
    }
    const entry: NormalizedLine = { lineIndex: i, text: normalized, stripped }
    cleanedAt.push(entry)
    if (
      stripped.length >= 6 &&
      stripped.length <= 60 &&
      !matchMaterialStart(stripped) &&
      !PAPER_PROMPTS_HEADER_RE.test(stripped) &&
      !ANSWER_SHEET_HEADER_RE.test(stripped) &&
      !SOLUTION_HEADER_RE.test(stripped) &&
      !PROMPT_A_RE.test(stripped) &&
      !/[，；]$/.test(stripped)
    ) {
      const key = normalizeHeaderKey(stripped)
      if (key) freq.set(key, (freq.get(key) ?? 0) + 1)
    }
  }

  const runningHeaders = new Set<string>()
  for (const [key, count] of freq) {
    if (count >= 3) runningHeaders.add(key)
  }

  // 2) 定位材料区起点
  let materialsStart = -1
  for (let i = 0; i < cleanedAt.length; i += 1) {
    const entry = cleanedAt[i]
    if (!entry) continue
    if (matchMaterialStart(entry.stripped)) {
      materialsStart = i
      break
    }
  }
  if (materialsStart < 0) return { units: [], skipped: 0 }

  const prefixLines = cleanedAt
    .slice(0, materialsStart)
    .filter((entry): entry is NormalizedLine => entry !== null)
  const paperTitle = extractPaperTitle(prefixLines, runningHeaders, options?.sourceFile)
  if (paperTitle) {
    const titleKey = normalizeHeaderKey(paperTitle)
    if (titleKey.length >= 4 && titleKey.length <= 80) runningHeaders.add(titleKey)
  }

  const isActiveContentLine = (
    entry: NormalizedLine | null | undefined
  ): entry is NormalizedLine => {
    if (!entry) return false
    return !runningHeaders.has(normalizeHeaderKey(entry.stripped))
  }

  // 3) 定位作答要求区起点（优先显式标题，其次 ≥200 材料字后首个独立 A 档题号回退）
  let promptsStart = -1
  let hasExplicitPromptsHeader = false
  let matCharAcc = 0
  for (let i = materialsStart; i < cleanedAt.length; i += 1) {
    const entry = cleanedAt[i]
    if (!isActiveContentLine(entry)) continue
    if (PAPER_PROMPTS_HEADER_RE.test(entry.stripped) && matCharAcc >= 150) {
      promptsStart = i
      hasExplicitPromptsHeader = true
      break
    }
    if (ANSWER_SHEET_HEADER_RE.test(entry.stripped) || SOLUTION_HEADER_RE.test(entry.stripped)) {
      break
    }
    if (!matchMaterialStart(entry.stripped)) {
      matCharAcc += entry.stripped.replace(/\s+/g, '').length
    }
  }

  if (promptsStart < 0) {
    let fallbackChars = 0
    for (let i = materialsStart; i < cleanedAt.length; i += 1) {
      const entry = cleanedAt[i]
      if (!isActiveContentLine(entry)) continue
      if (ANSWER_SHEET_HEADER_RE.test(entry.stripped) || SOLUTION_HEADER_RE.test(entry.stripped)) {
        break
      }
      if (fallbackChars >= 200) {
        const heading = matchPromptHeading(entry.stripped, 'A')
        if (heading?.num === 1) {
          promptsStart = i
          break
        }
      }
      if (!matchMaterialStart(entry.stripped)) {
        fallbackChars += entry.stripped.replace(/\s+/g, '').length
      }
    }
  }
  if (promptsStart < 0) return { units: [], skipped: 0 }

  // 4) 切分给定材料块
  const materialBlocks: MaterialBlock[] = []
  let currentBlock: MaterialBlock | null = null
  const flushBlock = (): void => {
    if (!currentBlock) return
    const body = joinVisualParagraphs(currentBlock.bodyLines).join('\n\n')
    if (body.replace(/\s+/g, '').length > 0) {
      materialBlocks.push({ ...currentBlock, bodyLines: [body] })
    }
    currentBlock = null
  }

  for (let i = materialsStart; i < promptsStart; i += 1) {
    const entry = cleanedAt[i]
    if (!isActiveContentLine(entry)) continue

    if (PAPER_MATERIALS_HEADER_RE.test(entry.stripped)) continue

    const standalone = entry.stripped.match(MATERIAL_BLOCK_STANDALONE_RE)
    if (standalone) {
      flushBlock()
      const idx = parseCnOrArabicNum(standalone[2]) ?? materialBlocks.length + 1
      const title = (standalone[1] ?? `材料${idx}`).replace(/\s+/g, '')
      currentBlock = {
        index: idx,
        title,
        bodyLines: [],
        startLine: entry.lineIndex,
        endLine: entry.lineIndex
      }
      continue
    }

    const withColon = entry.stripped.match(MATERIAL_BLOCK_COLON_RE)
    if (withColon) {
      flushBlock()
      const idx = parseCnOrArabicNum(withColon[2]) ?? materialBlocks.length + 1
      const title = (withColon[1] ?? `材料${idx}`).replace(/\s+/g, '')
      currentBlock = {
        index: idx,
        title,
        bodyLines: withColon[3] ? [withColon[3].trim()] : [],
        startLine: entry.lineIndex,
        endLine: entry.lineIndex
      }
      continue
    }

    if (!currentBlock) {
      currentBlock = {
        index: 1,
        title: '给定材料',
        bodyLines: [entry.text],
        startLine: entry.lineIndex,
        endLine: entry.lineIndex
      }
    } else {
      currentBlock.bodyLines.push(entry.text)
      currentBlock.endLine = entry.lineIndex
    }
  }
  flushBlock()

  const totalMaterialChars = materialBlocks.reduce(
    (sum, block) => sum + (block.bodyLines[0] ?? '').replace(/\s+/g, '').length,
    0
  )
  if (totalMaterialChars < 150) return { units: [], skipped: 0 }

  // 5) 界定作答要求区与可选参考解析区边界
  const promptScanStart = hasExplicitPromptsHeader ? promptsStart + 1 : promptsStart
  let promptsEnd = cleanedAt.length
  let solutionStart = -1
  for (let i = promptScanStart; i < cleanedAt.length; i += 1) {
    const entry = cleanedAt[i]
    if (!isActiveContentLine(entry)) continue
    if (ANSWER_SHEET_HEADER_RE.test(entry.stripped)) {
      promptsEnd = i
      break
    }
    if (SOLUTION_HEADER_RE.test(entry.stripped)) {
      promptsEnd = i
      solutionStart = i + 1
      break
    }
  }
  if (solutionStart < 0 && promptsEnd < cleanedAt.length) {
    for (let i = promptsEnd + 1; i < cleanedAt.length; i += 1) {
      const entry = cleanedAt[i]
      if (!isActiveContentLine(entry)) continue
      if (SOLUTION_HEADER_RE.test(entry.stripped)) {
        solutionStart = i + 1
        break
      }
    }
  }

  const promptLines: NormalizedLine[] = []
  for (let i = promptScanStart; i < promptsEnd; i += 1) {
    const entry = cleanedAt[i]
    if (isActiveContentLine(entry)) promptLines.push(entry)
  }
  if (promptLines.length === 0) return { units: [], skipped: 0 }

  // 客观题选项防御：出现 >= 2 行 A/B/C/D 选项一律不作为申论卷
  const objectiveOptionCount = promptLines.filter((entry) =>
    OBJECTIVE_OPTION_RE.test(entry.stripped)
  ).length
  if (objectiveOptionCount >= 2) return { units: [], skipped: 0 }

  // 6) 三档优先切分作答要求
  const promptTier = detectPromptTier(promptLines)
  let rawPrompts: RawPromptEntry[] = promptTier
    ? splitByPromptTier(promptLines, promptTier, { allowSubRequirementGuard: true })
    : []

  if (rawPrompts.length === 0 && hasExplicitPromptsHeader) {
    const mergedText = promptLines.map((entry) => entry.text).join('\n')
    if (mergedText.replace(/\s+/g, '').length >= 20 && FALLBACK_ESSAY_CUE_RE.test(mergedText)) {
      rawPrompts = [
        {
          seq: 1,
          headerLabel: '第一题',
          lineStart: promptLines[0]!.lineIndex,
          lines: promptLines.map((entry) => entry.text)
        }
      ]
    }
  }
  if (rawPrompts.length === 0) return { units: [], skipped: 0 }

  // 7) 可选参考解析区提取
  const answersMap = new Map<number, string>()
  if (solutionStart >= 0) {
    let solutionEnd = cleanedAt.length
    for (let i = solutionStart; i < cleanedAt.length; i += 1) {
      const entry = cleanedAt[i]
      if (isActiveContentLine(entry) && ANSWER_SHEET_HEADER_RE.test(entry.stripped)) {
        solutionEnd = i
        break
      }
    }
    const solutionLines: NormalizedLine[] = []
    for (let i = solutionStart; i < solutionEnd; i += 1) {
      const entry = cleanedAt[i]
      if (isActiveContentLine(entry)) solutionLines.push(entry)
    }
    const solutionTier = detectPromptTier(solutionLines) ?? promptTier
    if (solutionTier) {
      const parsedSolutions = splitByPromptTier(solutionLines, solutionTier, {
        allowSubRequirementGuard: false
      })
      for (const sol of parsedSolutions) {
        const text = joinVisualParagraphs(sol.lines).join('\n\n').trim()
        if (text) answersMap.set(sol.seq, text)
      }
    }
  }

  // 8) 组装题目并按引用绑定对应材料块
  const paperYearMatch =
    (paperTitle ?? '').match(YEAR_RE) ?? (options?.sourceFile ?? '').match(YEAR_RE)
  const paperYear = paperYearMatch?.[1] ? Number(paperYearMatch[1]) : undefined
  const paperRegion = extractRegionFromText(paperTitle, options?.sourceFile)

  const units: ParsedEssayUnit[] = []
  for (const rawPrompt of rawPrompts) {
    const stem = assemblePromptStem(rawPrompt.lines, rawPrompt.trailingScore).trim()
    if (stem.replace(/\s+/g, '').length < 10) continue
    const chapter = classifyShenlunType('', stem)
    const selectedBlocks = selectBlocksForPrompt(materialBlocks, stem, chapter)
    const material = selectedBlocks
      .map((block) => `### ${block.title}\n\n${block.bodyLines[0] ?? ''}`)
      .join('\n\n')
    const materialLineRange = selectedBlocks.length
      ? {
          start: Math.min(...selectedBlocks.map((block) => block.startLine)),
          end: Math.max(...selectedBlocks.map((block) => block.endLine))
        }
      : undefined
    units.push({
      seq: units.length + 1,
      chapter,
      title: buildUnitTitle(rawPrompt.headerLabel, stem),
      stem,
      material,
      ...(paperYear && Number.isFinite(paperYear) ? { year: paperYear } : {}),
      ...(paperRegion ? { region: paperRegion } : {}),
      ...(paperTitle ? { paper: paperTitle } : {}),
      explanation: answersMap.get(rawPrompt.seq) ?? '',
      lineStart: rawPrompt.lineStart,
      ...(materialLineRange ? { materialLineRange } : {})
    })
  }

  if (units.length === 0) return { units: [], skipped: 0 }
  if (
    !hasExplicitPromptsHeader &&
    !units.some((unit) => /(?:要求\s*[:：]|[（(]\s*\d{1,2}\s*分\s*[)）])/.test(unit.stem))
  ) {
    return { units: [], skipped: 0 }
  }

  return { units, skipped: 0 }
}
