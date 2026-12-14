import { existsSync } from 'node:fs'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import type { Row } from '../../main/services/db/mappers'
import { openDatabase } from '../../main/services/db/migrations'
import type { DatabaseService } from '../../main/services/database'

/** 目标库 app_meta 里的并入登记键前缀：登记与并入在同一个事务里提交，同一个来源只会真正并入一次 */
const MERGE_LEDGER_PREFIX = 'merged_source:'

/** 按主键取并集的表：目标库已有的行保留，来源库多出来的行补进来 */
const UNION_TABLES = [
  'attempts',
  'exam_sessions',
  'constructed_attempts',
  'learning_plans',
  'plan_completions',
  'study_snippets',
  'ai_training_attempts',
  'ai_conversations',
  'sync_mutations'
] as const

/** 同一条记录两边都有时保留最近写入的那份：[表, 写入时间列] */
const LATEST_WINS_TABLES: ReadonlyArray<readonly [table: string, timestampColumn: string]> = [
  ['constructed_drafts', 'updated_at'],
  ['learner_memories', 'updated_at']
]

/** 设置与模型配置：目标库已有的行优先，缺的从来源补。
 *  新注册的账号因此沿用访客期间的使用习惯与模型配置；已有账号不会被别的设备上的配置覆盖 */
const UNION_CONFIG_TABLES = ['settings', 'ai_config', 'vlm_config', 'integrations'] as const

function columnsOf(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA main.table_info("${table}")`).all() as Array<{ name: string }>).map(
    (column) => column.name
  )
}

/** 目标库与来源库共有的列，按目标库的顺序。来源库里没有这张表时返回空数组 */
function sharedColumns(target: DatabaseSync, source: DatabaseSync, table: string): string[] {
  const available = new Set(columnsOf(source, table))
  return columnsOf(target, table).filter((column) => available.has(column))
}

function sourceRows(source: DatabaseSync, table: string, columns: readonly string[]): Row[] {
  return source
    .prepare(`SELECT ${columns.map((column) => `"${column}"`).join(', ')} FROM main."${table}"`)
    .all() as Row[]
}

function insertOrIgnore(
  target: DatabaseSync,
  table: string,
  columns: readonly string[]
): StatementSync {
  return target.prepare(
    `INSERT OR IGNORE INTO main."${table}" (${columns.map((column) => `"${column}"`).join(', ')})
     VALUES (${columns.map(() => '?').join(', ')})`
  )
}

/** 主键相同且来源的那份更新时整行覆盖 */
function insertIfNewer(
  target: DatabaseSync,
  table: string,
  columns: readonly string[],
  keyColumn: string,
  timestampColumn: string
): StatementSync {
  const assignments = columns
    .filter((column) => column !== keyColumn)
    .map((column) => `"${column}" = excluded."${column}"`)
  return target.prepare(
    `INSERT INTO main."${table}" (${columns.map((column) => `"${column}"`).join(', ')})
     VALUES (${columns.map(() => '?').join(', ')})
     ON CONFLICT("${keyColumn}") DO UPDATE SET ${assignments.join(', ')}
     WHERE excluded."${timestampColumn}" > "${table}"."${timestampColumn}"`
  )
}

/** 进练习会话：目标库已有同类型的未结束会话时，来源的未结束会话并进来后标记为放弃，避免两个「进行中」撞在一起 */
function abandonSession(metadataJson: unknown, timestamp: string): string {
  try {
    const metadata = JSON.parse(String(metadataJson)) as Record<string, unknown>
    return JSON.stringify({ ...metadata, status: 'abandoned', updatedAt: timestamp })
  } catch {
    return String(metadataJson)
  }
}

export interface MergeResult {
  /** 本次是否真的执行了并入（来源已登记过或没有学习库时为 false） */
  merged: boolean
  /** 各表并入的行数 */
  counts: Record<string, number>
}

/**
 * 把一份学习库的数据并入目标用户的学习库（访客注册、访客登录已有账号、恢复码认领）。
 * 全部写入与「已并入该来源」的登记在目标库的同一个事务里完成：中途失败整体回滚，
 * 重试时登记已存在就不再重复计入。目标库已有的记录一律保留，只做并集或「更新的那份胜出」
 */
export function mergeLearningData(params: {
  target: DatabaseService
  sourcePath: string
  sourceId: string
}): MergeResult {
  const { target } = params
  const ledgerKey = `${MERGE_LEDGER_PREFIX}${params.sourceId}`
  if (target.getMeta(ledgerKey) !== undefined) return { merged: false, counts: {} }
  if (!existsSync(params.sourcePath)) {
    // 来源还没有学习库（访客从没打开过）：没有数据可并，同样登记，免得之后每次登录都重新检查
    target.setMeta(ledgerKey, new Date().toISOString())
    return { merged: false, counts: {} }
  }

  const source = openDatabase(params.sourcePath)
  try {
    // 这条连接只读来源库：合并只往目标库写
    source.exec('PRAGMA query_only = ON')
    const counts: Record<string, number> = {}
    const count = (table: string, inserted: number): void => {
      counts[table] = (counts[table] ?? 0) + inserted
    }
    target.transaction(() => {
      const db = target.userDb
      const timestamp = new Date().toISOString()
      // 题库里已经下架的题目不带进目标库：它的错题、复习、收藏、笔记没有意义，目标库下次对齐题库时也会清掉
      const questionIndexed = db.prepare('SELECT 1 FROM catalog.questions WHERE id = ?')
      const isIndexed = (questionId: unknown): boolean =>
        questionIndexed.get(questionId as string) !== undefined

      for (const table of UNION_TABLES) {
        const columns = sharedColumns(db, source, table)
        if (columns.length === 0) continue
        const insert = insertOrIgnore(db, table, columns)
        for (const row of sourceRows(source, table, columns))
          count(table, Number(insert.run(...columns.map((column) => row[column] ?? null)).changes))
      }

      for (const [table, timestampColumn] of LATEST_WINS_TABLES) {
        const columns = sharedColumns(db, source, table)
        const keyColumn = 'id'
        if (!columns.includes(keyColumn) || !columns.includes(timestampColumn)) continue
        const insert = insertIfNewer(db, table, columns, keyColumn, timestampColumn)
        for (const row of sourceRows(source, table, columns))
          count(table, Number(insert.run(...columns.map((column) => row[column] ?? null)).changes))
      }

      // 收藏与笔记挂在题目上
      const favoriteColumns = sharedColumns(db, source, 'favorites')
      if (favoriteColumns.includes('question_id')) {
        const insert = insertOrIgnore(db, 'favorites', favoriteColumns)
        for (const row of sourceRows(source, 'favorites', favoriteColumns)) {
          if (!isIndexed(row.question_id)) continue
          count(
            'favorites',
            Number(insert.run(...favoriteColumns.map((column) => row[column] ?? null)).changes)
          )
        }
      }
      const noteColumns = sharedColumns(db, source, 'user_notes')
      if (noteColumns.includes('question_id') && noteColumns.includes('updated_at')) {
        const insert = insertIfNewer(db, 'user_notes', noteColumns, 'question_id', 'updated_at')
        for (const row of sourceRows(source, 'user_notes', noteColumns)) {
          if (!isIndexed(row.question_id)) continue
          count(
            'user_notes',
            Number(insert.run(...noteColumns.map((column) => row[column] ?? null)).changes)
          )
        }
      }

      // 错题状态：错题次数相加，连对与复习阶段跟随最近一次作答的那一边
      const wrongColumns = [
        'question_id',
        'wrong_count',
        'correct_streak',
        'review_stage',
        'mastered',
        'last_wrong_cause',
        'first_wrong_at',
        'last_attempt_at'
      ]
      if (wrongColumns.every((column) => columnsOf(db, 'wrong_questions').includes(column))) {
        const available = new Set(columnsOf(source, 'wrong_questions'))
        if (wrongColumns.every((column) => available.has(column))) {
          const upsert = db.prepare(
            `INSERT INTO main.wrong_questions (${wrongColumns.join(', ')})
             VALUES (${wrongColumns.map(() => '?').join(', ')})
             ON CONFLICT(question_id) DO UPDATE SET
               wrong_count = wrong_questions.wrong_count + excluded.wrong_count,
               correct_streak = CASE WHEN excluded.last_attempt_at >= wrong_questions.last_attempt_at
                 THEN excluded.correct_streak ELSE wrong_questions.correct_streak END,
               review_stage = CASE WHEN excluded.last_attempt_at >= wrong_questions.last_attempt_at
                 THEN excluded.review_stage ELSE wrong_questions.review_stage END,
               mastered = CASE WHEN excluded.last_attempt_at >= wrong_questions.last_attempt_at
                 THEN excluded.mastered ELSE wrong_questions.mastered END,
               last_wrong_cause = CASE WHEN excluded.last_attempt_at >= wrong_questions.last_attempt_at
                 THEN COALESCE(excluded.last_wrong_cause, wrong_questions.last_wrong_cause)
                 ELSE wrong_questions.last_wrong_cause END,
               first_wrong_at = MIN(wrong_questions.first_wrong_at, excluded.first_wrong_at),
               last_attempt_at = MAX(wrong_questions.last_attempt_at, excluded.last_attempt_at)`
          )
          for (const row of sourceRows(source, 'wrong_questions', wrongColumns)) {
            if (!isIndexed(row.question_id)) continue
            const changes = Number(
              upsert.run(...wrongColumns.map((column) => row[column] ?? null)).changes
            )
            count('wrong_questions', changes)
          }
        }
      }

      // 复习任务：目标库没有，或目标库那份已完成而来源那份还在排队时，用来源的
      const currentTask = db.prepare(
        'SELECT completed_at FROM main.review_tasks WHERE question_id = ?'
      )
      const upsertTask = db.prepare(
        `INSERT INTO main.review_tasks (question_id, due_at, completed_at) VALUES (?, ?, ?)
         ON CONFLICT(question_id) DO UPDATE SET due_at = excluded.due_at, completed_at = excluded.completed_at`
      )
      for (const row of sourceRows(source, 'review_tasks', [
        'question_id',
        'due_at',
        'completed_at'
      ])) {
        if (!isIndexed(row.question_id)) continue
        const current = currentTask.get(String(row.question_id)) as Row | undefined
        const sourcePending = row.completed_at === null
        const targetPending = current !== undefined && current.completed_at === null
        if (current && (targetPending || !sourcePending)) continue
        upsertTask.run(row.question_id ?? null, row.due_at ?? null, row.completed_at ?? null)
        count('review_tasks', 1)
      }

      const sessionColumns = sharedColumns(db, source, 'learning_sessions')
      if (
        ['id', 'kind', 'ended_at', 'metadata_json'].every((column) =>
          sessionColumns.includes(column)
        )
      ) {
        const activeKinds = new Set(
          (
            db
              .prepare('SELECT DISTINCT kind FROM main.learning_sessions WHERE ended_at IS NULL')
              .all() as Row[]
          ).map((row) => String(row.kind))
        )
        const insert = insertOrIgnore(db, 'learning_sessions', sessionColumns)
        for (const row of sourceRows(source, 'learning_sessions', sessionColumns)) {
          const shadowed = row.ended_at === null && activeKinds.has(String(row.kind))
          const values = sessionColumns.map((column) => {
            if (!shadowed) return row[column] ?? null
            if (column === 'ended_at') return timestamp
            if (column === 'metadata_json') return abandonSession(row[column], timestamp)
            return row[column] ?? null
          })
          count('learning_sessions', Number(insert.run(...values).changes))
        }
      }

      for (const table of UNION_CONFIG_TABLES) {
        const columns = sharedColumns(db, source, table)
        if (columns.length === 0) continue
        const insert = insertOrIgnore(db, table, columns)
        for (const row of sourceRows(source, table, columns))
          count(table, Number(insert.run(...columns.map((column) => row[column] ?? null)).changes))
      }

      target.setMeta(ledgerKey, timestamp)
    })
    return { merged: true, counts }
  } finally {
    source.close()
  }
}
