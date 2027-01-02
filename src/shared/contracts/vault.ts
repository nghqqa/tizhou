export type Subject = 'xingce' | 'shenlun'
export type QuestionType = 'single' | 'multiple' | 'judge' | 'essay'
export type Difficulty = 1 | 2 | 3 | 4 | 5

export interface QuestionOption {
  key: string
  text: string
  /** 图形题选项图片（images/ 相对路径）；图片选项允许 text 为空 */
  image?: string
}

export interface QuestionPaperRef {
  paper: string
  order: number
}

export interface Question {
  id: string
  subject: Subject
  category: string
  type: QuestionType
  stem: string
  options: QuestionOption[]
  answer: string[]
  explanation: string
  difficulty: Difficulty
  source: string
  year?: number
  region?: string
  paper?: string
  material?: string
  /** 组题标识：同一大题材料下的连续小题共享（如资料分析一组材料带 5 题） */
  groupId?: string
  /** 组内小题序号，从小到大连续排列 */
  groupOrder?: number
  contentVersion?: string
  tags: string[]
  filePath?: string
  fileMtimeMs?: number
  fileSize?: number
  contentHash: string
  /** 同一题目在多套真题卷中的复现记录（联考共用卷），按卷重组模考时使用 */
  papers?: QuestionPaperRef[]
}

export interface QuestionUpdateInput {
  id: string
  category: string
  difficulty: Difficulty
  material?: string
  stem: string
  options: QuestionOption[]
  answer: string[]
  explanation: string
  tags: string[]
}

export interface PaperSummary {
  paper: string
  count: number
  year?: number
}

export interface ShenlunPaperSummary {
  paper: string
  count: number
  year?: number
  region?: string
}

export interface PaperProgressItem {
  paper: string
  subject: Subject
  year?: number
  region?: string
  questionCount: number
  examCount: number
  hasActiveExam: boolean
  latestExamId?: string
  latestScore?: number
  bestScore?: number
  latestDurationMinutes?: number
  latestFinishedAt?: string
  practicedQuestionCount: number
}

export interface StudySnippet {
  id: string
  kind: 'norm' | 'quote'
  title: string
  content: string
  sourceDocId?: string
  tags: string[]
  createdAt: string
}

export interface KnowledgeDocument {
  id: string
  subject: Subject | 'common'
  kind: 'knowledge' | 'pattern' | 'method'
  title: string
  summary: string
  content: string
  tags: string[]
  filePath?: string
}

export interface VaultInfo {
  id: string
  name: string
  path: string
  connectedAt: string
  lastIndexedAt: string
  questionCount: number
  documentCount: number
  /** 各知识路由分类的文档计数（由服务端只读题库按需填充，用于动态隐藏 0 文档入口及回退跳转） */
  documentBuckets?: Partial<
    Record<
      | '/knowledge/xingce'
      | '/thinking/xingce'
      | '/knowledge/shenlun'
      | '/thinking/shenlun'
      | '/patterns',
      number
    >
  >
  warnings: string[]
  isBuiltin: boolean
  /** 只读题库标记（内置示例或从线上导入的公共真题库，不支持就地编辑源文件） */
  readOnly?: boolean
}

export interface VaultIndexResult {
  vault: VaultInfo
  added: number
  updated: number
  removed: number
  skipped: number
  /** 内容未变、直接复用库中记录而未重新解析的文件数（增量索引） */
  reused?: number
  warnings: string[]
}

export interface VaultSnapshotInfo {
  id: string
  vaultId: string
  createdAt: string
  questionCount: number
  documentCount: number
  size: number
}
