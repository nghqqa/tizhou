// 直导题库解析器统一入口：把 OCR/转换后的题本与解析/答案文本确定性切分为题目，不调用模型。
// 具体实现按职责拆分至 ./question-import/ 子模块，此文件作为稳定门面保持向后兼容导出。
export type {
  DirectOption,
  DirectQuestion,
  ParsedAnswerGroupsDetail,
  ParsedEssayBook,
  ParsedEssayUnit,
  ParsedQuestion,
  ParsedSolution,
  TocStrippedLines
} from './question-import/types'
export {
  normalizeSectionTitle,
  repairDriftedQuestionNumbers,
  toLines,
  toLinesWithPageMap
} from './question-import/lines'
export {
  parseAnswerGroups,
  parseAnswerGroupsDetailed,
  parseQuestionBook,
  parseSolutionBook
} from './question-import/objective'
export { normalizeOcrText, parseEssayBook, parseEssayPaper } from './question-import/essay'
export {
  ALIGNMENT_ABORT_RATE,
  ALIGNMENT_MIN_VERIFIABLE,
  ALIGNMENT_THRESHOLD,
  alignmentScore,
  directQuestionMarkdown,
  directSignature,
  isUsableStem,
  mergeDirectQuestions
} from './question-import/merge'
