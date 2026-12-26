export interface DirectOption {
  key: string
  text: string
  /** 图形题选项图片（images/ 相对路径）；图片选项允许 text 为空 */
  image?: string
}

export interface ParsedQuestion {
  set: number
  num: number
  stem: string
  options: DirectOption[]
  /** 所属段/小节规范化标题（如「考点刷题1」「练习1增量」），用于与独立答案册精准按段配对 */
  sectionTitle?: string
  /** 段内连续题号（如四海「图推刷题1」下分「第一组/第二组」各自 1~10 题，段内连续号为 1~40），用于与独立答案册连续题号对齐 */
  sectionQuestionNum?: number
  /** 该题所属套的共享材料（统计表/文字资料），资料分析类书籍专用 */
  material?: string
  /** 题目在输入行数组中的起始行号（0-based，TOC 过滤后）：来源页证据用 */
  lineStart?: number
  /** 套内共享材料在输入行数组中的行区间（含端点）：材料页映射传递给组内题目用 */
  materialLineRange?: { start: number; end: number }
}

export interface ParsedSolution {
  set: number
  num: number
  answer: string
  qtype: string
  explanation: string
  /** 解析册在【参考答案】前重印的题干开头，用于配对一致性校验 */
  stemExcerpt?: string
  origin?: { year: number; region: string; rate: number }
  /** 答案标记内嵌的正确率（如【参考答案及正确率】C，89% → 0.89），无则缺省 */
  answerRate?: number
  /** 解析清洗阶段的可读性/水印警告（人工审核提示） */
  cleanupWarnings?: string[]
  /** 解析条目在解析册输入行数组中的起始行号（0-based）：解析册来源页证据用 */
  lineStart?: number
}

export interface DirectQuestion {
  id: string
  set: number
  num: number
  subject: string
  category: string
  tags: string[]
  sourceFile: string
  year?: number
  region?: string
  paper?: string
  questionType: string
  difficulty: number
  stem: string
  options: DirectOption[]
  answer: string[]
  explanation: string
  /** 主观题材料原文（申论直导）；客观题不产出该字段 */
  material?: string
  /** 组题标识：同源同套的小题共享，练习抽题时整组连续（资料分析一组材料带 N 题） */
  groupId?: string
  /** 组内小题序号 */
  groupOrder?: number
  /** 解析清洗警告（水印/断句/括号未闭），人工审核提示 */
  cleanupWarnings?: string[]
  /** 来源页证据透传：题本行号（与题本行页映射平行） */
  lineStart?: number
  /** 套内共享材料行区间（题本行号） */
  materialLineRange?: { start: number; end: number }
  /** 配对解析条目的行号（解析册行号）与解析册 sourceId */
  solutionLineStart?: number
  solutionSourceId?: string
}

/** TOC 过滤结果：lines 为过滤后数组，removedRows 为被删的输入行号（来源页证据行号修正用） */
export interface TocStrippedLines {
  lines: string[]
  removedRows: Set<number>
}

export interface ParsedAnswerGroupsDetail {
  /** 按「段序-题号」索引（如 "1-5" -> "A"），与 parseAnswerGroups 完全兼容 */
  bySet: Map<string, string>
  /** 按「规范化段标题-题号」索引（如 "考点刷题1-5" -> "A"），跨文件配对首选 */
  bySection: Map<string, string>
  /** 共提取的答案总条数 */
  count: number
}

export interface ParsedEssayUnit {
  /** 全书内被采纳单元的顺序号（1 起），配合源文件名生成稳定 id */
  seq: number
  /** 分类：所在章节标题（如 归纳概括），无章节信息时回退「申论综合」 */
  chapter: string
  title: string
  /** 提问句（含「要求：」行）；提问段无法单独辨识时以单元标题兜底拼接 */
  stem: string
  /** 资料正文 */
  material: string
  year?: number
  region?: string
  paper?: string
  /** 单元内的参考答案/要点段（现版教材通常没有） */
  explanation: string
  /** 单元起始行号（输入行数组 0-based）：来源页证据用 */
  lineStart?: number
  /** 提问段行号（材料结束后、提问句所在行区间） */
  promptLineStart?: number
  /** 绑定材料在输入行数组中的行区间（含端点）：整卷按引用绑定对应材料页用 */
  materialLineRange?: { start: number; end: number }
}

export interface ParsedEssayBook {
  units: ParsedEssayUnit[]
  skipped: number
}
