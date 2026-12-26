import { STRUCTURAL_NOISE_LINE, WATERMARK_PATTERNS } from '../import-quality'
import type { PageManifest } from '../source-evidence'
import type { TocStrippedLines } from './types'

export const SET_TITLE = /^#{0,4}\s*练习题\s*0*(\d{1,3})\s*套?\s*#*\s*$/
export const CHAPTER_TITLE = /^#{0,4}\s*第[一二三四五六七八九十百0-9]{1,4}[篇章套]/
// 具名段内分组标题（如四海「图推刷题1」下的「第一组」「第二组」）：重置印制题号但延续段名与段内连续题号
export const SUBGROUP_TITLE = /^#{0,4}\s*第[一二三四五六七八九十0-9]{1,2}组\s*$/
// 资料分析 / 篇章阅读同套内多篇共享材料分隔头（如「# 二、根据所给材料，回答6～10题。」「阅读下文，回答26~30题。」「材料二」）；
// 分组 1 捕获起始题号，供状态机在跳号/篇章阅读（如 26~30 题、111~115 题）场景同步 expected；
// 分组 2 捕获结束题号，供状态机在题号越出该范围后清空本组材料（越界的题不属于这一组）
export const MATERIAL_GROUP_HEADER =
  /^#{0,4}\s*(?:[一二三四五六七八九十0-9]{1,3}\s*[、.．]\s*)?(?:(?:请?根据(?:所给|以下|下列|下面|上述)?(?:文字|统计|图表)?(?:材料|资料)|阅读(?:下文|下面文章|以下文章|下列文章|材料))[，,]?\s*(?:回答|完成)\s*第?\s*(\d{1,3})\s*[～~—-]\s*(\d{1,3})\s*题[。.:：]?|(?:文字|图表|表格|综合)?(?:材料|资料)\s*[一二三四五六七八九十0-9]{1,2}\s*[:：]?)\s*$/
// 目录页头与练习册结构性板块提示（不并入共享材料）
export const TOC_HEADER = /^#{0,4}\s*目\s*录\s*$/
export const BOILERPLATE_HEADING =
  /^#{0,4}\s*(?:复盘心得|用时|正确率|引言|前言|课程设置|第[一二三四五六七八九十百0-9]{1,3}[章节]\s*[^\n]{0,24}|（[一二三四五六七八九十]+）[^\n]{2,18}|[一二三四五六七八九十]+、[^\n]{2,18})\s*[:：]?[^\n]{0,16}$/
// 答案区内的中文序号小节（如夸夸刷「一、部分数、个数」「二、对称轴」）
export const ANSWER_SUBSECTION_TITLE = /^#{0,4}\s*[一二三四五六七八九十]{1,3}、\s*[^\n]{1,28}\s*$/
// 四海系（考点刷题 1 / 套题训练 1 / 图推刷题 1）、酷酷刷系（专项刷题一 / 练习1 增量 / 第一练：①和差倍比）与夸夸刷系（实战演练一）段标题
export const NAMED_SECTION_TITLE =
  /^#{0,4}\s*(?:(?:考点|综合|专项|套题|实战|图推|类比|定义|逻辑|判断|言语|数量|资料|选词|片段)(?:刷题|套题|训练|演练)\s*0*[一二三四五六七八九十百0-9]{1,3}\s*[:：]?|练习\s*0*\d{1,3}\s*[\u4e00-\u9fff][^\n]{0,30}|第[一二三四五六七八九十百0-9]{1,3}练\s*[:：]\s*[^\n]{1,36})\s*$/
// 目录引导行（如「考点刷题1…… 1」「练习1 增量.... ...1」），避免误认作正文段标题
export const TOC_LEADER_TAIL = /(?:[.。…·•]{2,}\s*\d{0,4}|[.。…·•]\s+\d{1,4})\s*$/
// 夸夸刷小节分隔（如「（二）渐入佳境（20题）」）与随节内嵌答案行（如「答案：1-5：ABADD 6-7：CA」）
export const INLINE_ANSWER_LINE =
  /^#{0,4}\s*(?:参考)?答案\s*[:：]\s*\d{1,3}\s*(?:[-—~～]\s*\d{1,3})?/
// 题号匹配：允许 RapidDoc 产出的 Markdown 标题前缀（如「# 32.」），
// 仍拦截小数（如「1.5亿元」「2.5」），但放行点后紧跟四位年份的资料分析题干（如「2.2022年…」「16.2020年，…」）
export const QUESTION_NO =
  /^#{0,4}\s*(\d{1,3})\s*[.、．](?:(?!\d)\s*(.*)|(?=(?:19|20)\d{2}(?:[^\d.]|$))(.*)$)/
// 夸夸刷 / 酷酷刷例题与速算练习题号（如「【例1】（2020联考）…」「# 【例题11】…」「练习1：现期=…」）
export const EXAMPLE_QUESTION_NO =
  /^#{0,4}\s*(?:【\s*例题?\s*0*(\d{1,3})\s*】\s*(.*)|练习\s*0*(\d{1,3})\s*[:：]\s*(.+))$/

export function matchQuestionNo(line: string): { num: number; rest: string } | undefined {
  const example = line.match(EXAMPLE_QUESTION_NO)
  if (example) {
    return {
      num: Number(example[1] ?? example[3] ?? '0'),
      rest: example[2] ?? example[4] ?? ''
    }
  }
  const match = line.match(QUESTION_NO)
  if (!match) return undefined
  return { num: Number(match[1] ?? '0'), rest: match[2] ?? match[3] ?? '' }
}

/** 规范化段标题（去 #、空白、标点差异），用于题本与独立答案册精准按段名对齐 */
export function normalizeSectionTitle(line: string): string {
  return line
    .replace(/^#{0,4}\s*/, '')
    .replace(/[\s:：、，,（）()]+/g, '')
    .trim()
}

export function isNamedSectionTitle(line: string): boolean {
  if (TOC_LEADER_TAIL.test(line)) return false
  return NAMED_SECTION_TITLE.test(line)
}

// 严格要求标点或空白后有实质内容，防止图片题孤立标签行「A.」「B.」把句点当成选项正文
export const OPTION_NO = /^([A-D])(?:\s*[.、．]\s*(.+)|\s+(.+))$/
export const ANSWER_MARK = /【参考答案】\s*([A-D]+)/
export const ANSWER_RATE_MARK = /【参考答案及正确率】\s*([A-D]+)(?:[，,]\s*(\d{1,3})\s*%)?/
// 花生十三系解析册的加长变体：【参考答案及正确率】C，89%（正确率喂难度映射）
export const META_MARK = /【题型(?:与文段类型|分类)】\s*(.+)/
export const EXPLAIN_MARK = /【实战解析】/
export const ORIGIN_MARK = /^[（(]\s*(\d{4})\s*年?\s*([^)）]*?)\s+(\d{1,3})\s*%\s*[)）]/
// 题号同行起始的真题出处括号（含四位年份，如「（2020联考）」「【2023国考】」）：
// 解析体内的「1.」带此结构时是新套首题而非正文分点
export const ORIGIN_BRACKET_LEAD = /^[（(【[]\s*(?:19|20)\d{2}\s*年?/
// 解析体内疑似新套首题向后查找题块标记的最大行数（重印题干、选项、表格/图片之后的【参考答案】）
export const ANSWER_LEAD_LOOKAHEAD = 80
// 解析册题块的结构标记：答案 / 题型 / 解析
export function isSolutionBlockMark(text: string): boolean {
  return (
    ANSWER_MARK.test(text) ||
    ANSWER_RATE_MARK.test(text) ||
    META_MARK.test(text) ||
    EXPLAIN_MARK.test(text)
  )
}
export const ANSWER_SECTION =
  /^#{0,4}\s*(?:参考答案|(?:参考)?答案(?:速查|对照表|一览表)|(?:【[^】]{1,12}】)?[^\n]{0,28}题本(?:[（(]?参考)?答案[）)]?)\s*$/
// 支持冒号缺省（四海「1-5 CADAD 6-10 BABBD」）与冒号形式（花生/酷酷刷「1-5:BBDBC」），全局匹配同行多段
export const ANSWER_RANGE_GLOBAL =
  /(\d{1,3})\s*[-—~～]\s*(\d{1,3})\s*(?:[:：]\s*|\s+)([A-Da-d]{1,30})/g
// 酷酷刷单题答案格（如「6：B」「26：B」，兼容 RapidDoc <td>6：B</td> 表格形态）
export const SINGLE_ANSWER_GLOBAL = /(?:^|[\s>])(\d{1,3})\s*[:：]\s*([A-Da-d]{1,4})(?=[\s<]|$)/g
export const NOISE = /^(四海公考|SIHAIGONGKAO|花生十三|花生[+＋十]三?|超格学员专用|公众号[：:].*)$/i
export const OPTION_LINE = /^[A-D]\s*[.、．]/
export const STANDALONE_IMAGE_LINE = /^!\[[^\]]*\]\([^)]+\)$/

/**
 * 题号漂移修复。粉笔系试卷 PDF 用悬挂缩进排版（题号独立成一列），其文字流把题号写在
 * 题干换行文本之后，版面引擎按流合并后题号会拼进题干中间（"坚持以人民为中1.心"）或
 * 挂在上一段末尾（"…云服务、114."）。按"下一个期望题号"在段落中/行尾找到它并归位：
 * 行中漂移提到行首，行尾漂移移交给下一行开头。只改行内容、不增删行，
 * 来源页证据依赖的行号映射不受影响；容忍一个题号缺失（接受期望值 +1）。
 */
export function repairDriftedQuestionNumbers(lines: string[]): string[] {
  const out: string[] = []
  let expected = 1
  let carried: number | undefined
  // 题干以数字开头（"2024年…"）时题号后补空格，否则会被 QUESTION_NO 的防小数规则拒收
  const prefix = (num: number, rest: string): string =>
    `${num}.${/^\d/.test(rest) ? ' ' : ''}${rest}`
  for (const rawLine of lines) {
    let line = rawLine
    if (carried !== undefined && line.trim()) {
      // carried 只拼给普通正文行：套标题/答案区/噪声/选项/图片表格行是结构边界，
      // 拼接会破坏结构识别（如"12.练习题02套"不再是合法套标题）。此时丢弃 carried——
      // 该题号本就来自行尾漂移，宁缺不串。材料组标题行与题号行（如「# 3. …」「【例题3】…」）
      // 同理：拼上去会把整行吞成上一题的题干，或让「回答3～4题」的分隔头失效
      const structural =
        SET_TITLE.test(line) ||
        CHAPTER_TITLE.test(line) ||
        SUBGROUP_TITLE.test(line) ||
        isNamedSectionTitle(line) ||
        INLINE_ANSWER_LINE.test(line) ||
        ANSWER_SECTION.test(line) ||
        NOISE.test(line) ||
        OPTION_LINE.test(line) ||
        MATERIAL_GROUP_HEADER.test(line) ||
        matchQuestionNo(line) !== undefined ||
        /^(!\[|\||<table\b)/i.test(line)
      if (!structural) {
        line = prefix(carried, line)
        carried = undefined
      } else carried = undefined
    }
    if (
      SET_TITLE.test(line) ||
      SUBGROUP_TITLE.test(line) ||
      isNamedSectionTitle(line) ||
      INLINE_ANSWER_LINE.test(line)
    ) {
      expected = 1
      out.push(line)
      continue
    }
    // 材料组分隔头先于题号识别：「2、根据所给材料，回答6～10题。」的阿拉伯序号不是题号，
    // 期望题号应同步到分组起始号而不是序号 +1
    const matGroup = line.match(MATERIAL_GROUP_HEADER)
    if (matGroup) {
      const rangeStart = Number(matGroup[1] ?? '0')
      if (rangeStart >= 1 && rangeStart <= 200) expected = rangeStart
      out.push(line)
      continue
    }
    const head = matchQuestionNo(line)
    if (head) {
      const num = head.num
      // 行首出现的合理题号即重同步：引擎整个丢掉几道题的题号时（73/74/75 全无），
      // 后续真题号不能被死等的期望值卡住
      if (num === 1) expected = 2
      else if (num >= expected && num - expected <= 10) expected = num + 1
      out.push(line)
      continue
    }
    if (
      OPTION_LINE.test(line) ||
      ANSWER_SECTION.test(line) ||
      CHAPTER_TITLE.test(line) ||
      TOC_HEADER.test(line) ||
      TOC_LEADER_TAIL.test(line) ||
      /^(!\[|\||<table\b)/i.test(line)
    ) {
      // 选项行、答案区与图片/Markdown 表格/HTML 表格不修题号漂移（防止「<td>5.外商企业</td>」被误判为漂移题号）
      out.push(line)
      continue
    }
    let repaired: string | undefined
    for (const candidate of [expected, expected + 1]) {
      // 行尾漂移：题号前一字符不得是数字（"2025."），且紧邻顿号时顿号前不得是数字——
      // "…云服务、114." 是真漂移（顿号前是文字），"…10、11、" 是顿号枚举（顿号前是数字）
      const tail = line.match(
        new RegExp(`^(.*\\S)\\s*(?<!\\d)(?<![0-9][.、．,，;；])(${candidate})[.、．]\\s*$`)
      )
      if (tail) {
        carried = candidate
        repaired = tail[1]!
        expected = candidate + 1
        break
      }
      // 行中漂移：题号后不得紧跟数字或小写字母（排除小数 "2.5" 与文件后缀 "a77.png"），
      // 也不得处于"数字+顿号"枚举中段（"10、11、12" 的 11：前是顿号且顿号前是数字）
      const mid = line.match(
        new RegExp(
          `^(.{4,}?)\\s*(?<!\\d)(?<![0-9][.、．,，;；])(${candidate})[.、．](?![\\da-z])(?![.、．,，;；][0-9])(.*)$`
        )
      )
      if (mid) {
        repaired = prefix(candidate, `${mid[1]}${mid[3]}`)
        expected = candidate + 1
        break
      }
    }
    out.push(repaired ?? line)
  }
  return out
}

export function toLines(raw: string): string[] {
  return toLinesWithPageMap(raw).lines
}

/** toLines 的带页版本：过滤链逐行判定与 toLines 完全一致（trim/波浪线/全篇答案/
 *  水印片段/结构噪声都是行级操作），页标签与输出行严格平行。
 *  页标签来自页清单（worker _pages.json 的行序 = markdown 非空行序）；
 *  解析状态机消费这些行（LocatedLine）时的页标签即 exact 依据；无清单时全 undefined。 */
export function toLinesWithPageMap(
  raw: string,
  manifest?: PageManifest
): { lines: string[]; pageMap: Array<number | undefined> } {
  const rawPageOf: Array<number | undefined> = []
  if (manifest)
    for (const page of manifest.pages) for (const _ of page.lines) rawPageOf.push(page.pageNumber)
  let manifestCursor = 0
  const lines: string[] = []
  const pageMap: Array<number | undefined> = []
  for (const rawLine of raw.split(/\r?\n/)) {
    let line = rawLine.trim()
    const isBlank = !line
    // markdown 非空行序与页清单行序一致（同一 worker 生成）：非空行依序消费标签
    const label = manifest && !isBlank ? (rawPageOf[manifestCursor++] ?? undefined) : undefined
    if (isBlank) continue
    line = line.replace(/\\?~+/g, '～')
    line = line.replace(/【全篇答案】[A-D]{2,}/g, '').trim()
    if (!line) continue
    // 行内水印剥离（与 stripWatermarkFragments 同一模式表：只删片段、保留其余内容）
    for (const pattern of WATERMARK_PATTERNS) line = line.replace(pattern, '')
    line = line.replace(/\s{2,}/g, ' ').trim()
    if (!line) continue
    if (STRUCTURAL_NOISE_LINE.test(line)) continue
    lines.push(line)
    pageMap.push(label)
  }
  return { lines, pageMap }
}

// 书首目录过滤（双通道规则）：
// 题本/解析册常在开头整页印「练习题01套…练习题30套」目录，使按序递增的套号状态机在
// 正文开始前就被推到最大套号（实测解析册 392 页全程错位，只识别出最后一套）。
// 判定：把所有套标题按相邻间距聚簇；只有当某簇的套号集合在后文【再次】成簇出现时，
// 该簇才是目录副本并删除——真实正文锚点不会原样重现。无重复证据的小夹具/普通书不受影响。
export function stripTocSetTitleRuns(lines: string[]): TocStrippedLines {
  const titleRows: Array<{ row: number; set: number }> = []
  lines.forEach((line, row) => {
    const match = line.match(SET_TITLE)
    if (!match) return
    titleRows.push({ row, set: Number(match[1] ?? '0') })
  })
  if (titleRows.length < 2) return { lines, removedRows: new Set<number>() }

  // 相邻标题行间距 <= TOC_GAP 且套号单调递增才视为同一目录簇；
  // 一旦套号回落（如目录到 30 套结束、紧接着正文从 16 套或 1 套开始），必须切开为新簇，
  // 防止把紧邻目录尾行的正文首套标题一并吞进目录簇删除。
  const TOC_GAP = 3
  interface TitleCluster {
    rows: Array<{ row: number; set: number }>
  }
  const clusters: TitleCluster[] = []
  let clusterBuf: TitleCluster | undefined
  let lastRow = -10
  for (const entry of titleRows) {
    const prevSet = clusterBuf?.rows[clusterBuf.rows.length - 1]?.set ?? -1
    if (!clusterBuf || entry.row - lastRow > TOC_GAP || entry.set <= prevSet) {
      clusterBuf = { rows: [entry] }
      clusters.push(clusterBuf)
    } else {
      clusterBuf.rows.push(entry)
    }
    lastRow = entry.row
  }

  // 簇 A（至少 2 个紧凑标题）是目录副本当且仅当：其后所有簇合计重现了至少一半的本簇套号，
  // 或覆盖了后文全部套号的至少一半（应对合订总目录套数远超当前分册正文套数的场景），且至少 2 套重现。
  // 正文套标题彼此相隔上百行、各自形成长度 1 的孤立簇，若只与单个后文簇比较会永远漏判目录。
  const poisonedClusters = new Set<number>()
  for (let a = 0; a < clusters.length - 1; a += 1) {
    if (clusters[a]!.rows.length < 2) continue
    const laterSets = new Set<number>()
    for (let b = a + 1; b < clusters.length; b += 1) {
      for (const item of clusters[b]!.rows) laterSets.add(item.set)
    }
    const shared = clusters[a]!.rows.filter((item) => laterSets.has(item.set)).length
    const threshold = Math.max(
      2,
      Math.min(Math.floor(clusters[a]!.rows.length / 2), Math.ceil(laterSets.size / 2))
    )
    // 整书总目录（≥5 条连续套标题）出现在单套分册/单套切片头部时，后文仅重现 1 套也必为目录
    const denseSingleSetToc = clusters[a]!.rows.length >= 5 && laterSets.size === 1 && shared >= 1
    if (shared >= threshold || denseSingleSetToc) {
      poisonedClusters.add(a)
    }
  }
  if (!poisonedClusters.size) return { lines, removedRows: new Set<number>() }

  const removeRows = new Set<number>()
  for (const clusterIndex of poisonedClusters)
    for (const item of clusters[clusterIndex]!.rows) removeRows.add(item.row)
  const kept = lines.filter((_, index) => !removeRows.has(index))
  return { lines: kept, removedRows: removeRows }
}

// 套内共享材料行拼合为材料文本（过滤纯页码行与混入的套标题行——结构解析 md 的标题常带 # 前缀）
export function materialText(materialLines: string[]): string | undefined {
  const cleaned = materialLines
    .filter((line) => !/^\d{1,3}$/.test(line))
    .filter((line) => !/^#{0,6}\s*练习题\s*\d+\s*套?\s*#*\s*$/.test(line))
    .join('\n\n')
    .trim()
  return cleaned.length >= 30 ? cleaned : undefined
}

// D 选项完整后的新材料边界判定（夸夸刷「材料在前、题号在后」单题资料分析 & 表格/图表题）：
// 防止将下一题的前置统计表、图表或资料段落错并进上一题的 D 选项。
const TABLE_OR_CHART_CAPTION =
  /^#{0,4}\s*(?:(?:表|图)\s*\d*\s+\S.{3,}|(?:19|20)\d{2}(?:年)?\s*[～~—-]\s*(?:19|20)\d{2}年?[^\n]{4,}(?:表|图|情况|统计|构成)|(?:19|20)\d{2}年[^\n]{4,}(?:成本|增速|产量|收入|授权量|情况|统计|构成|销售|出口|进口)(?:[^\n]{0,12}$))/
const DATA_PARAGRAPH_START =
  /^(?:截至\s*)?(?:(?:19|20)\d{2}\s*年|《[^》]{4,30}》|据[^\n]{2,18}统计|全国\d+%人口)/
const STAT_METRIC_GLOBAL =
  /\d+(?:\.\d+)?\s*(?:%|％|亿元|万元|元|万吨|万件|万人|万户|亿户|亿个|亿千瓦时|万千瓦|千公顷|万亩|个百分点|倍)/g

export function isNewMaterialAfterOptions(line: string, lastOptionText: string): boolean {
  if (/^<table\b/i.test(line)) return true
  if (STANDALONE_IMAGE_LINE.test(line) && lastOptionText.trim().length > 0) return true
  const optTrim = lastOptionText.trim()
  const optLooksComplete =
    optTrim.length <= 28 ||
    /[。！？）)]$/.test(optTrim) ||
    /\d\s*(?:万|亿|%|％|元|件|人|个|倍)?$/.test(optTrim)
  if (!optLooksComplete) return false
  if (TABLE_OR_CHART_CAPTION.test(line)) return true
  if (line.length >= 38 && DATA_PARAGRAPH_START.test(line)) {
    const metrics = line.match(STAT_METRIC_GLOBAL) ?? []
    if (metrics.length >= 2) return true
  }
  return false
}

// RapidDoc 版面还原偶将上一题末选项与下一题真题头粘连到同一行（如 `D. xxx2.【2023事业联考】互联网时代…`）；
// 严格锚定「期望题号 + 年份考期括号头」拆分，既抢救失踪题目又绝不误切选项中的小数/序号
export function splitGluedQuestionInOption(
  text: string,
  expectedNum: number
): { optionTail: string; num: number; rest: string } | null {
  for (const candidate of [expectedNum, expectedNum + 1]) {
    if (candidate < 1 || candidate > 200) continue
    const pattern = new RegExp(
      `^(.+?)(?<!\\d)(${candidate})\\s*[.、．]\\s*([【（(]\\s*(?:19|20)\\d{2}[\\s\\S]+)$`
    )
    const hit = text.match(pattern)
    if (hit && (hit[1]?.trim().length ?? 0) >= 2 && (hit[3]?.trim().length ?? 0) >= 6) {
      return {
        optionTail: hit[1]!.trim(),
        num: candidate,
        rest: hit[3]!.trim()
      }
    }
  }
  return null
}
