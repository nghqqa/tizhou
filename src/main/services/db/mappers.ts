import type { DatabaseSync } from 'node:sqlite'
import { dirname, isAbsolute, relative } from 'node:path'
import type {
  ExamSession,
  KnowledgeDocument,
  Question,
  QuestionFacets,
  VaultInfo
} from '../../../shared/contracts'
import { UNLABELED_REGION_FILTER, expandRegionAliases } from '../../../shared/region'
import { escapeSqlLike, splitSearchTerms } from '../../../shared/search'
import type { ShenlunMaterialQualityLevel } from '../../../shared/shenlun'
import { localDateString, safeParseJson as parseJson } from '../../utils/common'

export type SqlValue = string | number | bigint | Uint8Array | null
export type Row = Record<string, SqlValue>

/** listQuestions 族共用过滤条件（渲染层 QuestionFilter 的主进程宽松版） */
export interface QuestionListFilter {
  subject?: string
  category?: string
  categories?: string[]
  type?: string
  difficulty?: number
  year?: number
  region?: string
  paper?: string
  query?: string
  onlyWrong?: boolean
  onlyFavorite?: boolean
  onlyUnattempted?: boolean
  wrongCause?: string
  minWrongCount?: number
  limit?: number
}

export interface ShenlunQualityEntry {
  materialQuality: ShenlunMaterialQualityLevel
  materialIssues: string[]
  hasReferenceAnswer: boolean
}

export interface PoolDerivedCache {
  materialHashes: Map<string, string>
  orphanReasoningIds: Set<string>
}

export interface QuestionPoolMeta {
  id: string
  subject: Question['subject']
  category: string
  paper?: string
  source: string
  papers?: Question['papers']
  groupId?: string
  groupOrder?: number
  tags: string[]
  hasMaterial: boolean
  materialHash: string
  isOrphanReasoning: boolean
}

export interface QuestionPoolRef {
  id: string
  groupId?: string
  groupOrder?: number
}

export interface VaultQueryCaches {
  facets: Map<string, QuestionFacets>
  shenlunQuality: Map<string, ShenlunQualityEntry> | null
  poolDerived: PoolDerivedCache | null
}

export const QUESTION_SEARCH_COLUMNS = [
  'q.stem',
  'q.explanation',
  'q.tags_json',
  "COALESCE(q.material, '')",
  "COALESCE(q.paper, '')",
  "COALESCE(q.region, '')",
  'q.source',
  'q.category',
  "COALESCE(CAST(q.year AS TEXT), '')"
] as const

export const LIBRARY_SEARCH_COLUMNS = [
  ...QUESTION_SEARCH_COLUMNS,
  "COALESCE(n.content, '')"
] as const

export const DOCUMENT_SEARCH_COLUMNS = ['d.title', 'd.summary', 'd.content', 'd.tags_json'] as const

/** attempts.created_at 存 UTC ISO：按天聚合/匹配必须转本地日期（date(x,'localtime')），
 *  否则北京时间 00:00~08:00 的作答会被记到前一天（UTC 日期仍是昨天） */
export const LOCAL_DATE = "date(created_at, 'localtime')"

export const dateKey = localDateString

export { parseJson }

const transactionDepths = new WeakMap<DatabaseSync, number>()

export function runInTransaction<T>(db: DatabaseSync, operation: () => T): T {
  const depth = transactionDepths.get(db) ?? 0
  if (depth > 0) {
    const savepoint = `sp_${depth}`
    db.exec(`SAVEPOINT ${savepoint}`)
    transactionDepths.set(db, depth + 1)
    try {
      const result = operation()
      db.exec(`RELEASE SAVEPOINT ${savepoint}`)
      return result
    } catch (error) {
      try {
        db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint}`)
      } catch {
        // 回滚失败不得掩盖原始异常
      }
      throw error
    } finally {
      transactionDepths.set(db, depth)
    }
  }
  db.exec('BEGIN IMMEDIATE')
  transactionDepths.set(db, 1)
  try {
    const result = operation()
    db.exec('COMMIT')
    return result
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // 回滚本身失败（连接已断开、事务已被 SQLite 自动回滚）时不得掩盖原始异常
    }
    throw error
  } finally {
    transactionDepths.delete(db)
  }
}

const CLIENT_MUTATION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/

/**
 * 带幂等键的写入：同一个 clientMutationId 只会真正执行一次，重复提交（离线补传重试、网络抖动下的重发）
 * 返回首次的结果而不重复落库。apply 只做同步的数据库写入，与幂等记录在同一个事务里提交
 */
export function applyClientMutation<T>(
  db: DatabaseSync,
  clientMutationId: string,
  method: string,
  apply: () => T
): { result: T; replayed: boolean } {
  if (!CLIENT_MUTATION_ID_PATTERN.test(clientMutationId))
    throw new Error('clientMutationId 只能使用字母、数字、点、下划线、冒号与连字符，长度 1 到 128')
  return runInTransaction(db, () => {
    const existing = db
      .prepare('SELECT result_json FROM sync_mutations WHERE client_mutation_id = ?')
      .get(clientMutationId) as Row | undefined
    if (existing) return { result: JSON.parse(String(existing.result_json)) as T, replayed: true }
    const result = apply()
    db.prepare(
      'INSERT INTO sync_mutations(client_mutation_id, method, result_json, created_at) VALUES (?, ?, ?, ?)'
    ).run(clientMutationId, method, JSON.stringify(result), new Date().toISOString())
    return { result, replayed: false }
  })
}

/** 幂等记录只需保留到离线补传可能重试的窗口之外，太久之前的清掉，免得随作答数无限增长 */
export function pruneClientMutations(db: DatabaseSync, retentionDays = 30): void {
  const hasRow = db.prepare('SELECT 1 FROM sync_mutations LIMIT 1').get()
  if (!hasRow) return
  const cutoff = new Date(Date.now() - Math.max(1, Math.round(retentionDays)) * 86_400_000)
  db.prepare('DELETE FROM sync_mutations WHERE created_at < ?').run(cutoff.toISOString())
}

/**
 * 题库内相对目录段（正斜杠、不含文件名），供地区回填从路径推断地区。
 * 绝对路径里的用户目录名、安装目录名与题干文件名都可能带省份字样，只有这一段是可信的结构信息；
 * 根目录下的文件、库外路径、以及内置库这类非磁盘题库（path 形如 builtin://starter）一律返回空串。
 */
export function relativeDirectoryInVault(
  vaultPath: string | undefined,
  filePath: string | undefined
): string {
  const root = vaultPath?.trim() ?? ''
  const file = filePath?.trim() ?? ''
  if (!root || !file || !isAbsolute(root) || !isAbsolute(file)) return ''
  const rel = relative(root, file)
  if (!rel || rel === '..' || rel.startsWith('..\\') || rel.startsWith('../') || isAbsolute(rel))
    return ''
  const directory = dirname(rel).replace(/\\/g, '/')
  return directory === '.' ? '' : directory
}

/** 严格校验证实存在的公历日期 `YYYY-MM-DD`（拦截 `2026-02-31`、`2026-13-45` 等伪日期） */
export function isValidCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const [y, m, d] = value.split('-').map(Number)
  if (!y || !m || !d) return false
  const date = new Date(y, m - 1, d)
  return date.getFullYear() === y && date.getMonth() === m - 1 && date.getDate() === d
}

export function appendKeywordFilter(
  where: string[],
  values: SqlValue[],
  query: string | undefined,
  columns: readonly string[]
): void {
  const terms = splitSearchTerms(query ?? '')
  for (const term of terms) {
    const pattern = `%${escapeSqlLike(term)}%`
    where.push(`(${columns.map((column) => `${column} LIKE ? ESCAPE '\\'`).join(' OR ')})`)
    for (let index = 0; index < columns.length; index += 1) {
      values.push(pattern)
    }
  }
}

export function addDays(days: number): string {
  const date = new Date()
  date.setDate(date.getDate() + days)
  return date.toISOString()
}

export function numberValue(value: unknown): number {
  return typeof value === 'bigint' ? Number(value) : Number(value ?? 0)
}

/** 从 papers_json 提取去空白后的卷名数组 */
export function extractPaperNamesFromJson(papersJson: SqlValue | undefined): string[] {
  const refs = parseJson<Array<{ paper?: string }>>(papersJson ?? null, [])
  if (!Array.isArray(refs)) return []
  return refs
    .map((entry) => (typeof entry?.paper === 'string' ? entry.paper.trim() : ''))
    .filter(Boolean)
}

export function buildQuestionFilter(filter: QuestionListFilter): {
  where: string[]
  values: SqlValue[]
} {
  const where = ['v.active = 1']
  const values: SqlValue[] = []
  if (filter.subject) {
    where.push('q.subject = ?')
    values.push(filter.subject)
  }
  if (filter.category) {
    where.push('q.category = ?')
    values.push(filter.category)
  }
  if (filter.categories?.length) {
    const clean = filter.categories.map((c) => c.trim()).filter(Boolean)
    if (clean.length) {
      where.push(`q.category IN (${clean.map(() => '?').join(', ')})`)
      values.push(...clean)
    }
  }
  if (filter.type) {
    where.push('q.type = ?')
    values.push(filter.type)
  }
  if (filter.difficulty) {
    where.push('q.difficulty = ?')
    values.push(filter.difficulty)
  }
  if (filter.year) {
    where.push('q.year = ?')
    values.push(filter.year)
  }
  if (filter.region?.trim()) {
    const regionValue = filter.region.trim()
    if (regionValue === UNLABELED_REGION_FILTER) {
      where.push("(q.region IS NULL OR q.region = '')")
    } else {
      const aliases = expandRegionAliases(regionValue)
      const placeholders = aliases.map(() => '?').join(', ')
      where.push(`q.region IN (${placeholders})`)
      values.push(...aliases)
    }
  }
  if (filter.paper?.trim()) {
    where.push('q.paper = ?')
    values.push(filter.paper.trim())
  }
  appendKeywordFilter(where, values, filter.query, QUESTION_SEARCH_COLUMNS)
  if (
    filter.onlyWrong ||
    filter.wrongCause?.trim() ||
    (filter.minWrongCount && filter.minWrongCount > 0)
  ) {
    const wrongClauses = ['w.question_id = q.id', 'w.mastered = 0']
    const cause = filter.wrongCause?.trim()
    if (cause) {
      if (cause === '未标注') {
        wrongClauses.push("(w.last_wrong_cause IS NULL OR trim(w.last_wrong_cause) = '')")
      } else {
        wrongClauses.push('w.last_wrong_cause = ?')
        values.push(cause)
      }
    }
    if (filter.minWrongCount && filter.minWrongCount > 0) {
      wrongClauses.push('w.wrong_count >= ?')
      values.push(Math.round(filter.minWrongCount))
    }
    where.push(`EXISTS (SELECT 1 FROM wrong_questions w WHERE ${wrongClauses.join(' AND ')})`)
  }
  if (filter.onlyFavorite)
    where.push('EXISTS (SELECT 1 FROM favorites f WHERE f.question_id = q.id)')
  if (filter.onlyUnattempted)
    where.push('NOT EXISTS (SELECT 1 FROM attempts a WHERE a.question_id = q.id)')
  return { where, values }
}

export function mapVault(row: Row): VaultInfo {
  return {
    id: String(row.id),
    name: String(row.name),
    path: String(row.path),
    connectedAt: String(row.connected_at),
    lastIndexedAt: String(row.last_indexed_at),
    questionCount: numberValue(row.question_count),
    documentCount: numberValue(row.document_count),
    warnings: parseJson<string[]>(row.warnings_json, []),
    isBuiltin: Boolean(row.is_builtin)
  }
}

export function mapQuestion(row: Row): Question {
  return {
    id: String(row.id),
    subject: String(row.subject) as Question['subject'],
    category: String(row.category),
    type: String(row.type) as Question['type'],
    stem: String(row.stem),
    options: parseJson(row.options_json, []),
    answer: parseJson(row.answer_json, []),
    explanation: String(row.explanation),
    difficulty: Math.max(1, Math.min(5, numberValue(row.difficulty))) as Question['difficulty'],
    source: String(row.source),
    year: row.year === null ? undefined : numberValue(row.year),
    region: row.region == null ? undefined : String(row.region),
    paper: row.paper == null ? undefined : String(row.paper),
    material: row.material == null ? undefined : String(row.material),
    contentVersion: row.content_version == null ? undefined : String(row.content_version),
    groupId: row.group_id == null ? undefined : String(row.group_id),
    groupOrder: row.group_order == null ? undefined : Number(row.group_order),
    tags: parseJson(row.tags_json, []),
    filePath: row.file_path === null ? undefined : String(row.file_path),
    contentHash: String(row.content_hash),
    papers: row.papers_json ? parseJson(row.papers_json, []) : undefined
  }
}

export function mapDocument(row: Row): KnowledgeDocument {
  return {
    id: String(row.id),
    subject: String(row.subject) as KnowledgeDocument['subject'],
    kind: String(row.kind) as KnowledgeDocument['kind'],
    title: String(row.title),
    summary: String(row.summary),
    content: String(row.content),
    tags: parseJson(row.tags_json, []),
    filePath: row.file_path === null ? undefined : String(row.file_path)
  }
}

export function mapExam(row: Row): ExamSession {
  return {
    id: String(row.id),
    title: String(row.title),
    subject: String(row.subject) as ExamSession['subject'],
    startedAt: String(row.started_at),
    updatedAt: String(row.updated_at),
    finishedAt: row.finished_at === null ? undefined : String(row.finished_at),
    durationMinutes: numberValue(row.duration_minutes),
    questionIds: parseJson(row.question_ids_json, []),
    questionSnapshots: parseJson(row.question_snapshots_json, {}),
    answers: parseJson(row.answers_json, {}),
    uncertainIds: row.uncertain_ids_json ? parseJson<string[]>(row.uncertain_ids_json, []) : [],
    status: String(row.status) as ExamSession['status'],
    score: row.score === null ? undefined : numberValue(row.score),
    correctCount: row.correct_count === null ? undefined : numberValue(row.correct_count)
  }
}
