import { extractRegionFromText } from '../../../shared/region'
import { classifyShenlunType } from '../../../shared/shenlun'
import { parseEssayPaper } from '../shenlun-paper-import'
import { NOISE, STANDALONE_IMAGE_LINE } from './lines'
import type { ParsedEssayBook, ParsedEssayUnit } from './types'

// ---- 申论主观题教材（直导）：单元式「训练 + 资料 + 提问 + 要求」结构 ----
// 两种实测版式：【训练一】标题（夸夸刷系） / 训练一：标题（酷酷刷系）；兼容 --structured 产出的 Markdown # 标题前缀
const ESSAY_UNIT_MARK =
  /^#{0,4}\s*【?训练\s*[一二三四五六七八九十百0-9]{1,4}\s*】?\s*[:：]?\s*(.+)$/
const ESSAY_CHAPTER_MARK = /^#{0,4}\s*第[一二三四五六七八九十百0-9]{1,4}章\s*(.*)$/
const ESSAY_MATERIAL_HEADER =
  /^#{0,4}\s*(?:给定)?(?:资料|材料)\s*[0-9一二三四五六七八九十]{0,3}\s*[:：]?$/
const ESSAY_REQUIREMENT_MARK = /^#{0,4}\s*要求[:：]\s*(.+)$/
const ESSAY_ORIGIN_MARK = /^[（(]\s*(\d{4})\s*年?\s*([^)）]{1,24}?)\s*[)）]\s*$/
// 题干段尾内联真题出处（如「……(2023 年山东 B 卷)」「……(2026年国考市地卷）」）
const ESSAY_INLINE_ORIGIN =
  /[（(]\s*((?:19|20)\d{2})\s*年\s*([^)）]{1,28}?)\s*[)）](?:\s*[（(]\s*\d{1,2}\s*分\s*[)）])?[。.]?\s*$/
// 剔除 RapidDoc 将「要求：」与下方虚线名言框粘连的装饰尾段（如 `---一·一·一…► 唯物辩证法…`）
const ESSAY_DASHED_DECORATION = /\s*(?:[-－—–=]{3,}|(?:[-－—–一]\s*[·•.．]\s*){3,})[\s\S]*$/
const ESSAY_ANSWER_HEADER = /^#{0,4}\s*(?:【)?(?:参考答案|答案要点)(?:】)?\s*[:：]?$/
// 目录页点线引导符与孤立页码（OCR 常产出「.2」「…38」「100」这类残渣行）
const ESSAY_LEADER_LINE = /^[.。…·•]{2,}\s*\d{0,4}$/
const ESSAY_PAGE_NUMBER = /^\d{1,4}$/
const ESSAY_FOOTER_PAGE_RE =
  /^#{0,4}\s*[·•.]?\s*第\s*\d{1,4}\s*页(?:\s*[,，/]\s*共\s*\d{1,4}\s*页)?\s*$/
const ESSAY_FENBI_WATERMARK_RE = /^#{0,4}\s*(?:Fb\s*)?粉笔(?:公考|模考|APP)?\s*$/i

function isEssayNoiseLine(line: string): boolean {
  return (
    NOISE.test(line) ||
    ESSAY_LEADER_LINE.test(line) ||
    ESSAY_PAGE_NUMBER.test(line) ||
    ESSAY_FOOTER_PAGE_RE.test(line) ||
    ESSAY_FENBI_WATERMARK_RE.test(line)
  )
}

function cleanEssayTitle(value: string): string {
  let title = value.replace(/\s+/g, ' ').trim()
  // 目录行尾巴是「点线 + 可选页码」的循环结构（如「……….38」「做法.」），循环剥离直到稳定
  let previous = ''
  while (title !== previous) {
    previous = title
    title = title
      .replace(/[.。…·•]{1,}\s*(?:\d{1,4})?\s*$/, '')
      .replace(/(?:\d{1,4}\s*)?[.。…·•]{2,}\s*$/, '')
      .replace(/\s+\d{1,4}$/, '')
      .trim()
  }
  // 书尾推广水印（OCR 混入标题行尾部）
  return title
    .replace(/公考资料免费更新.*$/i, '')
    .replace(/加微[a-z0-9_]{2,}.*$/i, '')
    .trim()
}

const CJK_CHAR = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/
// 全角区（CJK 标点、全角字母数字），空格同样视为断字噪声
const WIDE_CHAR = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/
// OCR 断字噪声清理：影印件换行/分栏常在词中间留空格（如「F银 行」「需求一提 出」「求 ：」）。
// 删除全角字符之间及全角与汉字之间的空白；中英混排的正常空格（AI 批改、rapidocr 快速）原样保留。
export function normalizeOcrText(value: string): string {
  return String(value ?? '')
    .replace(/\u3000/g, ' ')
    .replace(new RegExp(`(${WIDE_CHAR.source})[ \\t]+(?=${CJK_CHAR.source})`, 'g'), '$1')
    .replace(new RegExp(`(${CJK_CHAR.source})[ \\t]+(?=${WIDE_CHAR.source})`, 'g'), '$1')
    .replace(/[ \t]{2,}/g, ' ')
    .trim()
}

const ESSAY_REQUIREMENT_PREFIX = /^#{0,4}\s*要求[:：]/
// 「要求：」单独成行（内容在后续行）：OCR/结构解析把冒号行与要求正文拆开时的形态
const ESSAY_STANDALONE_REQUIREMENT = /^#{0,4}\s*要求\s*[:：]\s*$/

function startsEssayStructuralLine(line: string): boolean {
  return (
    ESSAY_MATERIAL_HEADER.test(line) ||
    ESSAY_UNIT_MARK.test(line) ||
    ESSAY_CHAPTER_MARK.test(line) ||
    ESSAY_REQUIREMENT_PREFIX.test(line) ||
    ESSAY_ANSWER_HEADER.test(line) ||
    ESSAY_ORIGIN_MARK.test(line)
  )
}

// 段落级设问语式：命中且长度受限的段落判定为题干段候选。
// 关键词覆盖动宾式与口语式；位置约束（紧邻要求的连续带）由调用方保证。
const ESSAY_QUESTION_PARAGRAPH =
  /(请你|请您|^请[根结]|根据[“"「]?给定资料|谈谈|如何理解|如何看待|怎么看|归纳|概括|概述|简要说明|分析|梳理|提出了?哪些|有哪些|什么问题|原因是什么|启示|撰写|起草|写一篇|宣讲提纲|公开信|新闻稿|短评|汇报)/

// OCR 输出是逐视觉行的：行尾没有句末标点的都是被版面折断的半句话，
// 与下一行无缝拼接；遇到结构标记（资料头/新训练/要求/答案头/出处）或句子收束才真正分段。
function joinProseParagraphs(lines: string[]): string[] {
  const paragraphs: string[] = []
  let buffer = ''
  const flush = (): void => {
    if (buffer.trim()) paragraphs.push(buffer.trim())
    buffer = ''
  }
  for (const raw of lines) {
    const line = normalizeOcrText(raw)
    if (!line) continue
    if (!buffer) {
      buffer = line
      continue
    }
    if (startsEssayStructuralLine(line)) {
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

function endsSentence(line: string): boolean {
  return /[。！？；…”"』」）)]$/.test(line.trim())
}

function joinProse(lines: string[]): string {
  return joinProseParagraphs(lines).join('\n\n')
}

interface EssayUnitEntry {
  chapter: string
  title: string
  body: string[]
  /** 单元起始行（输入行数组 0-based）与最近正文行（提问段近似位置） */
  startLine: number
  promptLine: number
}

function buildEssayUnit(entry: EssayUnitEntry, seq: number): ParsedEssayUnit | undefined {
  const body = entry.body
  const lineStart = entry.startLine
  const promptLineStart = entry.promptLine
  let requirement = ''
  let requirementIndex = -1
  let originYear: number | undefined
  let originPaper: string | undefined
  let answerIndex = -1
  for (let index = 0; index < body.length; index += 1) {
    const line = body[index] ?? ''
    const requirementMatch = line.match(ESSAY_REQUIREMENT_MARK)
    if (requirementMatch) {
      requirement = (requirementMatch[1] ?? '').replace(ESSAY_DASHED_DECORATION, '').trim()
      requirementIndex = index
    } else if (ESSAY_STANDALONE_REQUIREMENT.test(line)) {
      // 「要求：」单独成行：要求正文取自后续行，直到答案头、下一个结构行（资料头/出处/新要求）或单元结束
      const content: string[] = []
      for (let next = index + 1; next < body.length; next += 1) {
        const following = body[next] ?? ''
        if (ESSAY_ANSWER_HEADER.test(following) || startsEssayStructuralLine(following)) break
        content.push(following)
      }
      requirement = content.join('').replace(ESSAY_DASHED_DECORATION, '').trim()
      requirementIndex = index
    }
    const originMatch = line.match(ESSAY_ORIGIN_MARK)
    if (originMatch) {
      originYear = Number(originMatch[1])
      originPaper = cleanEssayTitle(originMatch[2] ?? '')
    }
    if (requirementIndex >= 0 && answerIndex < 0 && ESSAY_ANSWER_HEADER.test(line))
      answerIndex = index
  }
  const absoluteEnd = requirementIndex >= 0 ? requirementIndex : body.length

  // 提问段识别在「段落」粒度进行：先按折行拼段（处理 OCR 的逐视觉行输出），
  // 再用设问语式挑出题干段，其余段落归还材料。
  // 行级线索词不可靠——叙事文常含「措施」「问题」「建议」等名词（如『质量发展若干措施》』
  // 会被误判为设问句导致题干截断）。
  let materialHeaderIndex = -1
  for (let index = 0; index < absoluteEnd; index += 1) {
    if (ESSAY_MATERIAL_HEADER.test(body[index] ?? '')) {
      materialHeaderIndex = index
      break
    }
  }
  const zoneRows = body.slice(materialHeaderIndex + 1, absoluteEnd)
  const paragraphs = joinProseParagraphs(zoneRows).filter(
    // 结构残行（资料头/孤行出处/装饰配图）不参与题干与材料
    (paragraph) =>
      !STANDALONE_IMAGE_LINE.test(paragraph) &&
      !(paragraph.length <= 16 && startsEssayStructuralLine(paragraph))
  )
  const questionParas: string[] = []
  // 超长粘连段拆出设问后留给材料的头部（原段 → 去掉设问尾部的剩余部分）
  const splitHeads = new Map<string, string>()
  // 题干段只从「要求」上方取连续的一段带：典型版式里设问句紧邻出处行与要求，
  // 叙述性段落即使含弱动词也隔在其上，不应倒灌进题干。
  for (let index = paragraphs.length - 1; index >= 0; index -= 1) {
    const original = paragraphs[index]!
    let paragraph = original
    if (paragraph.length > 320) {
      // 材料尾段与设问句粘连成超长段时，从最后一个「请」起头截取设问部分
      const lastRequest = paragraph.lastIndexOf('请')
      const tail = lastRequest >= 0 ? paragraph.slice(lastRequest) : ''
      if (tail.length >= 12 && tail.length <= 320 && ESSAY_QUESTION_PARAGRAPH.test(tail))
        paragraph = tail
    }
    if (paragraph.length > 400 || !ESSAY_QUESTION_PARAGRAPH.test(paragraph)) break
    // 拆出的设问归题干，材料只留拆分点之前的头部（否则设问句会同时留在材料里）
    if (paragraph !== original)
      splitHeads.set(original, original.slice(0, original.length - paragraph.length))
    questionParas.unshift(paragraph)
  }
  const questionFound = questionParas.length > 0
  if (!originYear) {
    for (let index = questionParas.length - 1; index >= 0; index -= 1) {
      const inlineMatch = questionParas[index]?.match(ESSAY_INLINE_ORIGIN)
      if (inlineMatch) {
        originYear = Number(inlineMatch[1])
        originPaper = cleanEssayTitle(inlineMatch[2] ?? '')
        break
      }
    }
  }

  const material = joinProseParagraphs(
    paragraphs
      .filter((paragraph) => !questionParas.includes(paragraph))
      .map((paragraph) => splitHeads.get(paragraph) ?? paragraph)
  ).join('\n\n')
  const requirementText = requirement ? `要求：${requirement}` : ''
  let stem = joinProseParagraphs(questionParas).join('\n')
  if (!questionFound || stem.replace(/\s+/g, '').length < 10)
    stem = `${entry.title}${requirement ? ` 要求：${requirement}` : ''}`
  if (questionFound && requirementText) stem = `${stem}\n${requirementText}`

  // 完整性门槛：材料是申论练习的必要条件——没有材料的题目（纯目录残片、题干兜底单元）一律跳过。
  // 仅凭长标题放行会让目录幽灵以「标题=题干、零材料」形态污染审核列表。
  if (material.replace(/\s+/g, '').length < 40) return undefined

  const originRegion = extractRegionFromText(originPaper, entry.title, entry.chapter)

  return {
    seq,
    chapter: entry.chapter || classifyShenlunType('', stem),
    title: entry.title,
    stem,
    material,
    ...(originYear && Number.isFinite(originYear) ? { year: originYear } : {}),
    ...(originRegion ? { region: originRegion } : {}),
    ...(originPaper ? { paper: originPaper } : {}),
    explanation: answerIndex >= 0 ? joinProse(body.slice(answerIndex + 1)).trim() : '',
    lineStart,
    promptLineStart
  }
}

export { parseEssayPaper }

export function parseEssayBook(
  lines: string[],
  options?: { sourceFile?: string }
): ParsedEssayBook {
  const entries: EssayUnitEntry[] = []
  let chapter = ''
  let promptLine = 0
  for (const [lineIndex, rawLine] of lines.entries()) {
    // OCR 断字噪声在收集入口统一清洗：后续所有标记匹配、题干、材料、解析都继承干净文本
    const line = normalizeOcrText(rawLine)
    if (!line || isEssayNoiseLine(line)) continue
    promptLine = lineIndex
    const chapterMatch = line.match(ESSAY_CHAPTER_MARK)
    if (chapterMatch) {
      chapter = cleanEssayTitle(chapterMatch[1] ?? '')
      continue
    }
    const unitMatch = line.match(ESSAY_UNIT_MARK)
    if (unitMatch) {
      // 目录页会先印一遍单元标题（无正文）；同名单元取最后一次出现（带正文的那个）。
      // OCR 损坏真实单元头时按「标题互相包含」认亲，防止目录残条目以空材料存活。
      const title = cleanEssayTitle(unitMatch[1] ?? '')
      let twinIndex = entries.findIndex(
        (candidate) => candidate.chapter === chapter && candidate.title === title
      )
      if (twinIndex < 0 && title.length >= 8) {
        twinIndex = entries.findIndex(
          (candidate) =>
            candidate.chapter === chapter &&
            (title.includes(candidate.title) || candidate.title.includes(title)) &&
            Math.min(candidate.title.length, title.length) >= 6
        )
      }
      if (twinIndex >= 0) entries.splice(twinIndex, 1)
      entries.push({ chapter, title, body: [], startLine: lineIndex, promptLine })
      continue
    }
    const last = entries[entries.length - 1]
    if (last) {
      last.body.push(line)
      last.promptLine = lineIndex
    }
  }

  const units: ParsedEssayUnit[] = []
  let skipped = 0
  for (const entry of entries) {
    const unit = buildEssayUnit(entry, units.length + 1)
    if (unit) units.push(unit)
    else skipped += 1
  }
  if (units.length === 0 && entries.length === 0) {
    return parseEssayPaper(lines, options)
  }
  return { units, skipped }
}
