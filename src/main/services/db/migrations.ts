import { DatabaseSync } from 'node:sqlite'
import { extractRegionFromText, normalizeRegionName } from '../../../shared/region'
import {
  type Row,
  extractPaperNamesFromJson,
  relativeDirectoryInVault,
  runInTransaction
} from './mappers'

export function openDatabase(databasePath: string): DatabaseSync {
  const database = new DatabaseSync(databasePath)
  database.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;')
  return database
}

export function migrateDatabase(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS app_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS vault_registry (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      path TEXT NOT NULL UNIQUE,
      connected_at TEXT NOT NULL,
      last_indexed_at TEXT NOT NULL,
      question_count INTEGER NOT NULL DEFAULT 0,
      document_count INTEGER NOT NULL DEFAULT 0,
      warnings_json TEXT NOT NULL DEFAULT '[]',
      is_builtin INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS vault_snapshots (
      id TEXT PRIMARY KEY,
      vault_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      question_count INTEGER NOT NULL,
      document_count INTEGER NOT NULL,
      payload BLOB NOT NULL,
      FOREIGN KEY(vault_id) REFERENCES vault_registry(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_vault_snapshots_time ON vault_snapshots(vault_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS questions (
      id TEXT PRIMARY KEY,
      vault_id TEXT NOT NULL,
      subject TEXT NOT NULL,
      category TEXT NOT NULL,
      type TEXT NOT NULL,
      stem TEXT NOT NULL,
      options_json TEXT NOT NULL,
      answer_json TEXT NOT NULL,
      explanation TEXT NOT NULL,
      difficulty INTEGER NOT NULL,
      source TEXT NOT NULL,
      year INTEGER,
      region TEXT,
      paper TEXT,
      material TEXT,
      content_version TEXT,
      tags_json TEXT NOT NULL,
      file_path TEXT,
      content_hash TEXT NOT NULL,
      indexed_at TEXT NOT NULL,
      FOREIGN KEY(vault_id) REFERENCES vault_registry(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_questions_subject_category ON questions(subject, category);
    CREATE INDEX IF NOT EXISTS idx_questions_vault ON questions(vault_id);
    CREATE TABLE IF NOT EXISTS documents (
      id TEXT PRIMARY KEY,
      vault_id TEXT NOT NULL,
      subject TEXT NOT NULL,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      content TEXT NOT NULL,
      tags_json TEXT NOT NULL,
      file_path TEXT,
      indexed_at TEXT NOT NULL,
      FOREIGN KEY(vault_id) REFERENCES vault_registry(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_documents_kind_subject ON documents(kind, subject);
    CREATE TABLE IF NOT EXISTS attempts (
      id TEXT PRIMARY KEY,
      question_id TEXT NOT NULL,
      answer_json TEXT NOT NULL,
      correct INTEGER NOT NULL,
      duration_seconds INTEGER NOT NULL,
      mode TEXT NOT NULL,
      session_id TEXT,
      wrong_cause TEXT,
      question_snapshot_json TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_attempts_question_time ON attempts(question_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_attempts_created ON attempts(created_at DESC);
    CREATE TABLE IF NOT EXISTS wrong_questions (
      question_id TEXT PRIMARY KEY,
      wrong_count INTEGER NOT NULL DEFAULT 0,
      correct_streak INTEGER NOT NULL DEFAULT 0,
      mastered INTEGER NOT NULL DEFAULT 0,
      last_wrong_cause TEXT,
      first_wrong_at TEXT NOT NULL,
      last_attempt_at TEXT NOT NULL,
      FOREIGN KEY(question_id) REFERENCES questions(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS review_tasks (
      question_id TEXT PRIMARY KEY,
      due_at TEXT NOT NULL,
      completed_at TEXT,
      FOREIGN KEY(question_id) REFERENCES questions(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_review_due ON review_tasks(due_at, completed_at);
    CREATE TABLE IF NOT EXISTS favorites (
      question_id TEXT PRIMARY KEY,
      created_at TEXT NOT NULL,
      FOREIGN KEY(question_id) REFERENCES questions(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS user_notes (
      question_id TEXT PRIMARY KEY,
      content TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(question_id) REFERENCES questions(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS learning_sessions (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      started_at TEXT NOT NULL,
      ended_at TEXT,
      duration_seconds INTEGER NOT NULL DEFAULT 0,
      metadata_json TEXT NOT NULL DEFAULT '{}'
    );
    CREATE TABLE IF NOT EXISTS exam_sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      subject TEXT NOT NULL,
      started_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      finished_at TEXT,
      duration_minutes INTEGER NOT NULL,
      question_ids_json TEXT NOT NULL,
      question_snapshots_json TEXT NOT NULL DEFAULT '{}',
      answers_json TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL,
      score REAL,
      correct_count INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_exams_status_time ON exam_sessions(status, updated_at DESC);
    CREATE TABLE IF NOT EXISTS constructed_drafts (
      id TEXT PRIMARY KEY,
      prompt_id TEXT NOT NULL,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS constructed_attempts (
      id TEXT PRIMARY KEY,
      prompt_id TEXT NOT NULL,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      evaluation_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS learning_plans (
      id TEXT PRIMARY KEY,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS plan_completions (
      plan_id TEXT NOT NULL,
      item_id TEXT NOT NULL,
      completed INTEGER NOT NULL,
      completed_at TEXT NOT NULL,
      PRIMARY KEY(plan_id, item_id)
    );
    CREATE TABLE IF NOT EXISTS ai_config (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      payload_json TEXT NOT NULL,
      encrypted_key TEXT,
      verified INTEGER NOT NULL DEFAULT 0,
      last_checked_at TEXT,
      last_error TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS vlm_config (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      payload_json TEXT NOT NULL,
      encrypted_key TEXT,
      verified INTEGER NOT NULL DEFAULT 0,
      last_checked_at TEXT,
      last_error TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ai_training_attempts (
      id TEXT PRIMARY KEY,
      source_question_id TEXT NOT NULL,
      variant_json TEXT NOT NULL,
      user_answer_json TEXT NOT NULL,
      correct INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS integrations (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      payload_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ai_conversations (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      question_id TEXT,
      messages_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ai_conversations_updated ON ai_conversations(updated_at DESC);
    CREATE TABLE IF NOT EXISTS study_snippets (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      source_doc_id TEXT,
      tags_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_study_snippets_kind_time ON study_snippets(kind, created_at DESC);
    CREATE TABLE IF NOT EXISTS learner_memories (
      id TEXT PRIMARY KEY,
      category TEXT NOT NULL,
      content TEXT NOT NULL,
      evidence TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'agent',
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_learner_memories_updated ON learner_memories(updated_at DESC);
  `)
  const examColumns = db.prepare('PRAGMA table_info(exam_sessions)').all() as Row[]
  if (!examColumns.some((column) => String(column.name) === 'question_snapshots_json')) {
    db.exec(
      "ALTER TABLE exam_sessions ADD COLUMN question_snapshots_json TEXT NOT NULL DEFAULT '{}'"
    )
  }
  if (!examColumns.some((column) => String(column.name) === 'uncertain_ids_json')) {
    db.exec("ALTER TABLE exam_sessions ADD COLUMN uncertain_ids_json TEXT NOT NULL DEFAULT '[]'")
  }
  const wrongColumns = db.prepare('PRAGMA table_info(wrong_questions)').all() as Row[]
  if (!wrongColumns.some((column) => String(column.name) === 'review_stage')) {
    db.exec('ALTER TABLE wrong_questions ADD COLUMN review_stage INTEGER NOT NULL DEFAULT 0')
  }
  const questionColumns = db.prepare('PRAGMA table_info(questions)').all() as Row[]
  for (const [name, type] of [
    ['region', 'TEXT'],
    ['paper', 'TEXT'],
    ['material', 'TEXT'],
    ['content_version', 'TEXT'],
    ['papers_json', 'TEXT'],
    ['group_id', 'TEXT'],
    ['group_order', 'INTEGER'],
    ['file_mtime_ms', 'REAL'],
    ['file_size', 'INTEGER']
  ]) {
    if (!questionColumns.some((column) => String(column.name) === name))
      db.exec(`ALTER TABLE questions ADD COLUMN ${name} ${type}`)
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_questions_vault_subject_region_year ON questions(vault_id, subject, region, year);
    CREATE INDEX IF NOT EXISTS idx_questions_vault_subject_paper ON questions(vault_id, subject, paper);
    CREATE INDEX IF NOT EXISTS idx_questions_vault_subject_region_category ON questions(vault_id, subject, region, category);
  `)
  db.prepare('INSERT OR IGNORE INTO app_meta(key, value) VALUES (?, ?)').run('schema_version', '1')
  const backfilled = db
    .prepare("SELECT value FROM app_meta WHERE key = 'region_backfill_papers_v1'")
    .get() as Row | undefined
  if (!backfilled) {
    runInTransaction(db, () => {
      const rows = db
        .prepare(`${REGION_ROWS_SQL} WHERE q.region IS NULL OR trim(q.region) = ''`)
        .all() as Row[]
      const updateRegion = db.prepare('UPDATE questions SET region = ? WHERE id = ?')
      for (const row of rows) {
        const inferred = inferRegionFromRow(row)
        if (inferred) {
          updateRegion.run(inferred, String(row.id))
        }
      }
      db.prepare('INSERT OR REPLACE INTO app_meta(key, value) VALUES (?, ?)').run(
        'region_backfill_papers_v1',
        '1'
      )
    })
  }
  // 早期回填把绝对路径（用户目录、安装目录）与题干文件名也喂给了地区提取，存量地区可能被污染或仍是
  // 「国家公务员考试」「广西壮族自治区」这类非规范写法：一次性对全部题目重算。
  // 已有地区只做规整（来源无从判断，被污染的规范名交给解析版本触发的重新解析纠正），
  // 为空的才按卷名 / papers / 来源 / 题库内目录段回填。
  const repaired = db
    .prepare("SELECT value FROM app_meta WHERE key = 'region_repair_dirs_v2'")
    .get() as Row | undefined
  if (!repaired) {
    runInTransaction(db, () => {
      const rows = db.prepare(REGION_ROWS_SQL).all() as Row[]
      const updateRegion = db.prepare('UPDATE questions SET region = ? WHERE id = ?')
      for (const row of rows) {
        const current = row.region ? String(row.region).trim() : ''
        const next = current ? normalizeRegionName(current) : inferRegionFromRow(row)
        if (next && next !== current) {
          updateRegion.run(next, String(row.id))
        }
      }
      db.prepare('INSERT OR REPLACE INTO app_meta(key, value) VALUES (?, ?)').run(
        'region_repair_dirs_v2',
        '1'
      )
    })
  }
}

/** 地区回填/规整取数：JOIN vault_registry 拿到题库根目录，文件路径才能截成题库内目录段 */
const REGION_ROWS_SQL = `SELECT q.id, q.region, q.paper, q.papers_json, q.source, q.file_path,
    v.path AS vault_path
  FROM questions q LEFT JOIN vault_registry v ON v.id = q.vault_id`

function inferRegionFromRow(row: Row): string {
  return (
    extractRegionFromText(
      row.paper ? String(row.paper) : undefined,
      ...extractPaperNamesFromJson(row.papers_json),
      row.source ? String(row.source) : undefined,
      relativeDirectoryInVault(
        row.vault_path == null ? undefined : String(row.vault_path),
        row.file_path == null ? undefined : String(row.file_path)
      )
    ) ?? ''
  )
}
