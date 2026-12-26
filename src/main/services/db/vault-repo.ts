import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { gunzipSync, gzipSync } from 'node:zlib'
import type {
  KnowledgeDocument,
  Question,
  VaultIndexResult,
  VaultInfo,
  VaultSnapshotInfo
} from '../../../shared/contracts'
import { extractRegionFromText, normalizeRegionName } from '../../../shared/region'
import { now } from '../../utils/common'
import { directSignature } from '../question-import'
import {
  type Row,
  type VaultQueryCaches,
  extractPaperNamesFromJson,
  mapDocument,
  mapQuestion,
  mapVault,
  numberValue,
  parseJson,
  relativeDirectoryInVault,
  runInTransaction
} from './mappers'
import { clearVaultQueryCaches } from './vault-caches'

const CATALOG_ATTACH_ALIAS = 'incoming_catalog'
const PUBLIC_BANK_VAULT_META_KEY = 'public_bank_vault_id'
const PUBLIC_BANK_STATE_META_KEY = 'public_bank_state'

export function upsertVault(db: DatabaseSync, vault: VaultInfo, active = true): void {
  if (active) db.prepare('UPDATE vault_registry SET active = 0').run()
  db.prepare(
    `INSERT INTO vault_registry(
      id, name, path, connected_at, last_indexed_at, question_count, document_count,
      warnings_json, is_builtin, active
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name, path = excluded.path, last_indexed_at = excluded.last_indexed_at,
      question_count = excluded.question_count, document_count = excluded.document_count,
      warnings_json = excluded.warnings_json, active = excluded.active`
  ).run(
    vault.id,
    vault.name,
    vault.path,
    vault.connectedAt,
    vault.lastIndexedAt,
    vault.questionCount,
    vault.documentCount,
    JSON.stringify(vault.warnings),
    vault.isBuiltin ? 1 : 0,
    active ? 1 : 0
  )
}

export function getActiveVault(db: DatabaseSync): VaultInfo | undefined {
  const row = db.prepare('SELECT * FROM vault_registry WHERE active = 1 LIMIT 1').get() as
    Row | undefined
  return row ? mapVault(row) : undefined
}

export function getVaultById(db: DatabaseSync, id: string): VaultInfo | undefined {
  const row = db.prepare('SELECT * FROM vault_registry WHERE id=?').get(id) as Row | undefined
  return row ? mapVault(row) : undefined
}

export function listVaults(db: DatabaseSync): VaultInfo[] {
  const rows = db
    .prepare('SELECT * FROM vault_registry ORDER BY active DESC, last_indexed_at DESC')
    .all() as Row[]
  return rows.map((row) => mapVault(row))
}

export function switchVault(db: DatabaseSync, id: string, caches: VaultQueryCaches): VaultInfo {
  const row = db.prepare('SELECT * FROM vault_registry WHERE id=?').get(id) as Row | undefined
  if (!row) throw new Error('知识库不存在')
  runInTransaction(db, () => {
    db.prepare('UPDATE vault_registry SET active=0').run()
    db.prepare('UPDATE vault_registry SET active=1 WHERE id=?').run(id)
  })
  clearVaultQueryCaches(caches, db)
  return mapVault(row)
}

export function clearActiveVaultWarnings(db: DatabaseSync): void {
  db.prepare("UPDATE vault_registry SET warnings_json='[]' WHERE active=1").run()
}

/**
 * 从已校验的 catalog.sqlite 批量导入公共题库并设为当前活动库（单事务原生 SQL 拷贝，
 * 对保留且未删的题目走 ON CONFLICT DO UPDATE，完整保留用户的错题、复习、收藏与笔记关联）。
 */
export function importCatalogVault(
  db: DatabaseSync,
  caches: VaultQueryCaches,
  params: {
    catalogPath: string
    vault: VaultInfo
    parseVersion: number
    publicBankStateJson: string
  }
): {
  added: number
  updated: number
  removed: number
  questionCount: number
  documentCount: number
} {
  const uri = `${pathToFileURL(resolve(params.catalogPath)).href}?mode=ro`
  db.exec(`ATTACH DATABASE '${uri.replace(/'/g, "''")}' AS ${CATALOG_ATTACH_ALIAS}`)
  try {
    const mismatchQuestions = Number(
      (
        db
          .prepare(
            `SELECT COUNT(*) AS count FROM ${CATALOG_ATTACH_ALIAS}.questions WHERE vault_id <> ?`
          )
          .get(params.vault.id) as Row
      ).count
    )
    const mismatchDocs = Number(
      (
        db
          .prepare(
            `SELECT COUNT(*) AS count FROM ${CATALOG_ATTACH_ALIAS}.documents WHERE vault_id <> ?`
          )
          .get(params.vault.id) as Row
      ).count
    )
    if (mismatchQuestions > 0 || mismatchDocs > 0) {
      throw new Error(`公共题库目录 ID 不一致，无法安全导入（${params.vault.id}）`)
    }

    let added = 0
    let updated = 0
    let removed = 0
    let questionCount = 0
    let documentCount = 0

    runInTransaction(db, () => {
      db.prepare('DELETE FROM vault_registry WHERE path = ? AND id <> ?').run(
        params.vault.path,
        params.vault.id
      )

      removed = Number(
        (
          db
            .prepare(
              `SELECT COUNT(*) AS count FROM main.questions m
               WHERE m.vault_id = ?
                 AND NOT EXISTS (SELECT 1 FROM ${CATALOG_ATTACH_ALIAS}.questions c WHERE c.id = m.id)`
            )
            .get(params.vault.id) as Row
        ).count
      )
      added = Number(
        (
          db
            .prepare(
              `SELECT COUNT(*) AS count FROM ${CATALOG_ATTACH_ALIAS}.questions c
               WHERE NOT EXISTS (SELECT 1 FROM main.questions m WHERE m.id = c.id)`
            )
            .get() as Row
        ).count
      )
      updated = Number(
        (
          db
            .prepare(
              `SELECT COUNT(*) AS count FROM ${CATALOG_ATTACH_ALIAS}.questions c
               JOIN main.questions m ON m.id = c.id
               WHERE m.content_hash <> c.content_hash OR IFNULL(m.region, '') <> IFNULL(c.region, '')`
            )
            .get() as Row
        ).count
      )

      upsertVault(db, { ...params.vault, warnings: [], isBuiltin: false }, true)

      db.prepare(
        `DELETE FROM main.questions
         WHERE vault_id = ?
           AND id NOT IN (SELECT id FROM ${CATALOG_ATTACH_ALIAS}.questions)`
      ).run(params.vault.id)

      db.exec(`INSERT INTO main.questions(
          id, vault_id, subject, category, type, stem, options_json, answer_json, explanation,
          difficulty, source, year, region, paper, material, content_version, tags_json, file_path,
          content_hash, indexed_at, papers_json, group_id, group_order, file_mtime_ms, file_size
        )
        SELECT
          id, vault_id, subject, category, type, stem, options_json, answer_json, explanation,
          difficulty, source, year, region, paper, material, content_version, tags_json, file_path,
          content_hash, indexed_at, papers_json, group_id, group_order, file_mtime_ms, file_size
        FROM ${CATALOG_ATTACH_ALIAS}.questions
        WHERE 1
        ON CONFLICT(id) DO UPDATE SET
          vault_id=excluded.vault_id, subject=excluded.subject, category=excluded.category,
          type=excluded.type, stem=excluded.stem, options_json=excluded.options_json,
          answer_json=excluded.answer_json, explanation=excluded.explanation,
          difficulty=excluded.difficulty, source=excluded.source, year=excluded.year,
          region=excluded.region, paper=excluded.paper, material=excluded.material,
          content_version=excluded.content_version, tags_json=excluded.tags_json,
          file_path=excluded.file_path, content_hash=excluded.content_hash,
          indexed_at=excluded.indexed_at, papers_json=excluded.papers_json,
          group_id=excluded.group_id, group_order=excluded.group_order,
          file_mtime_ms=excluded.file_mtime_ms, file_size=excluded.file_size`)

      db.prepare('DELETE FROM main.documents WHERE vault_id = ?').run(params.vault.id)
      db.exec(`INSERT INTO main.documents(
          id, vault_id, subject, kind, title, summary, content, tags_json, file_path, indexed_at
        )
        SELECT
          id, vault_id, subject, kind, title, summary, content, tags_json, file_path, indexed_at
        FROM ${CATALOG_ATTACH_ALIAS}.documents`)

      questionCount = Number(
        (
          db
            .prepare('SELECT COUNT(*) AS count FROM main.questions WHERE vault_id = ?')
            .get(params.vault.id) as Row
        ).count
      )
      documentCount = Number(
        (
          db
            .prepare('SELECT COUNT(*) AS count FROM main.documents WHERE vault_id = ?')
            .get(params.vault.id) as Row
        ).count
      )
      db.prepare(
        'UPDATE main.vault_registry SET question_count = ?, document_count = ? WHERE id = ?'
      ).run(questionCount, documentCount, params.vault.id)

      db.prepare('INSERT OR REPLACE INTO main.app_meta(key, value) VALUES (?, ?)').run(
        `question_parse_version:${params.vault.id}`,
        String(params.parseVersion)
      )
      db.prepare('INSERT OR REPLACE INTO main.app_meta(key, value) VALUES (?, ?)').run(
        PUBLIC_BANK_VAULT_META_KEY,
        params.vault.id
      )
      db.prepare('INSERT OR REPLACE INTO main.app_meta(key, value) VALUES (?, ?)').run(
        PUBLIC_BANK_STATE_META_KEY,
        params.publicBankStateJson
      )
    })

    clearVaultQueryCaches(caches, db)
    return { added, updated, removed, questionCount, documentCount }
  } finally {
    try {
      db.exec(`DETACH DATABASE ${CATALOG_ATTACH_ALIAS}`)
    } catch {
      /* 分离异常忽略（例如 ATTACH 本身未成功） */
    }
  }
}

export function listVaultQuestionIndexMeta(
  db: DatabaseSync,
  vaultId: string
): Array<{
  id: string
  filePath: string
  contentHash: string
  fileMtimeMs?: number
  fileSize?: number
}> {
  const rows = db
    .prepare(
      'SELECT id, file_path, content_hash, file_mtime_ms, file_size FROM questions WHERE vault_id = ?'
    )
    .all(vaultId) as Row[]
  return rows.map((row) => ({
    id: String(row.id),
    filePath: row.file_path == null ? '' : String(row.file_path),
    contentHash: String(row.content_hash),
    fileMtimeMs:
      row.file_mtime_ms === null || row.file_mtime_ms === undefined
        ? undefined
        : numberValue(row.file_mtime_ms),
    fileSize:
      row.file_size === null || row.file_size === undefined ? undefined : numberValue(row.file_size)
  }))
}

export function listVaultQuestions(db: DatabaseSync, vaultId: string): Question[] {
  const rows = db
    .prepare('SELECT * FROM questions WHERE vault_id = ? ORDER BY id')
    .all(vaultId) as Row[]
  return rows.map((row) => mapQuestion(row))
}

export function replaceVaultContent(
  db: DatabaseSync,
  caches: VaultQueryCaches,
  vault: VaultInfo,
  questions: Array<
    | Question
    | {
        id: string
        contentHash: string
        filePath?: string
        fileMtimeMs?: number
        fileSize?: number
        _reused: true
      }
  >,
  documents: KnowledgeDocument[],
  captureSnapshot = true
): { added: number; updated: number; removed: number } {
  const previousRows = db
    .prepare(
      'SELECT id, content_hash, file_path, file_mtime_ms, file_size, region FROM questions WHERE vault_id = ?'
    )
    .all(vault.id) as Row[]
  const previous = new Map(previousRows.map((row) => [String(row.id), String(row.content_hash)]))
  const previousPaths = new Map(
    previousRows.map((row) => [String(row.id), row.file_path == null ? '' : String(row.file_path)])
  )
  // 库中地区：解析规则升级后的强制重新解析只改地区（内容哈希不变），这些行同样要重写
  const previousRegions = new Map(
    previousRows.map((row) => [String(row.id), row.region == null ? '' : String(row.region)])
  )
  const previousStat = new Map(
    previousRows.map((row) => [
      String(row.id),
      {
        mtime: row.file_mtime_ms == null ? undefined : numberValue(row.file_mtime_ms),
        size: row.file_size == null ? undefined : numberValue(row.file_size)
      }
    ])
  )
  let added = 0
  let updated = 0
  for (const question of questions) {
    if (!previous.has(question.id)) added += 1
    else if ('_reused' in question) continue
    else if (
      previous.get(question.id) !== question.contentHash ||
      previousRegions.get(question.id) !== (question.region ?? '')
    )
      updated += 1
  }
  const incomingIds = new Set(questions.map((question) => question.id))
  const removed = previousRows.filter((row) => !incomingIds.has(String(row.id))).length

  const previousDocuments = db
    .prepare('SELECT * FROM documents WHERE vault_id=? ORDER BY id')
    .all(vault.id) as Row[]
  const previousVault = getVaultById(db, vault.id) ?? vault
  runInTransaction(db, () => {
    upsertVault(db, vault)
    if (
      captureSnapshot &&
      previousRows.length + previousDocuments.length > 0 &&
      added + updated + removed > 0
    ) {
      const snapshotId = randomUUID()
      const payload = gzipSync(
        JSON.stringify({
          vault: previousVault,
          // 整库一次查询取快照，逐题 getQuestion 在 2 万题级别会把重索引拖慢数十秒
          questions: listVaultQuestions(db, vault.id),
          documents: previousDocuments.map((row) => mapDocument(row))
        })
      )
      db.prepare(
        'INSERT INTO vault_snapshots(id,vault_id,created_at,question_count,document_count,payload) VALUES(?,?,?,?,?,?)'
      ).run(snapshotId, vault.id, now(), previousRows.length, previousDocuments.length, payload)
      db.prepare(
        `DELETE FROM vault_snapshots WHERE id IN (
          SELECT id FROM vault_snapshots WHERE vault_id=? ORDER BY created_at DESC LIMIT -1 OFFSET 5
        )`
      ).run(vault.id)
    }
    db.prepare('DELETE FROM documents WHERE vault_id = ?').run(vault.id)
    const upsertQuestion = db.prepare(`INSERT INTO questions(
      id, vault_id, subject, category, type, stem, options_json, answer_json, explanation,
      difficulty, source, year, region, paper, material, content_version, tags_json, file_path,
      content_hash, papers_json, group_id, group_order, file_mtime_ms, file_size, indexed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      vault_id=excluded.vault_id, subject=excluded.subject, category=excluded.category,
      type=excluded.type, stem=excluded.stem, options_json=excluded.options_json,
      answer_json=excluded.answer_json, explanation=excluded.explanation,
      difficulty=excluded.difficulty, source=excluded.source, year=excluded.year,
      region=excluded.region, paper=excluded.paper, material=excluded.material,
      content_version=excluded.content_version,
      tags_json=excluded.tags_json, file_path=excluded.file_path,
      content_hash=excluded.content_hash, papers_json=excluded.papers_json,
      group_id=excluded.group_id, group_order=excluded.group_order,
      file_mtime_ms=excluded.file_mtime_ms, file_size=excluded.file_size,
      indexed_at=excluded.indexed_at`)
    const updateFileStat = db.prepare(
      'UPDATE questions SET file_mtime_ms = ?, file_size = ? WHERE id = ?'
    )
    for (const question of questions) {
      // 内容哈希与路径都未变的题不重写：全量 upsert 在大库上是重索引的主要开销之一；
      // 路径也参与比较，文件被移动时哈希虽同仍需更新 file_path（题图按文件位置定位）。
      // 复用条目不带地区、只能跳过；完整解析的题还要求库中地区一致（解析规则升级后仅地区变化的行也要重写）
      if (
        previous.get(question.id) === question.contentHash &&
        previousPaths.get(question.id) === (question.filePath ?? '') &&
        ('_reused' in question || previousRegions.get(question.id) === (question.region ?? ''))
      ) {
        const prevStat = previousStat.get(question.id)
        if (
          question.fileMtimeMs !== undefined &&
          question.fileSize !== undefined &&
          (prevStat?.mtime !== question.fileMtimeMs || prevStat?.size !== question.fileSize)
        ) {
          updateFileStat.run(question.fileMtimeMs, question.fileSize, question.id)
        }
        continue
      }
      if ('_reused' in question) continue
      upsertQuestion.run(
        question.id,
        vault.id,
        question.subject,
        question.category,
        question.type,
        question.stem,
        JSON.stringify(question.options),
        JSON.stringify(question.answer),
        question.explanation,
        question.difficulty,
        question.source,
        question.year ?? null,
        question.region ?? null,
        question.paper ?? null,
        question.material ?? null,
        question.contentVersion ?? null,
        JSON.stringify(question.tags),
        question.filePath ?? null,
        question.contentHash,
        question.papers?.length ? JSON.stringify(question.papers) : null,
        question.groupId ?? null,
        question.groupOrder ?? null,
        question.fileMtimeMs ?? null,
        question.fileSize ?? null,
        now()
      )
    }
    const removeQuestion = db.prepare('DELETE FROM questions WHERE id = ? AND vault_id = ?')
    for (const row of previousRows) {
      const id = String(row.id)
      if (!incomingIds.has(id)) removeQuestion.run(id, vault.id)
    }
    const insertDocument = db.prepare(`INSERT INTO documents(
      id, vault_id, subject, kind, title, summary, content, tags_json, file_path, indexed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    for (const document of documents) {
      insertDocument.run(
        document.id,
        vault.id,
        document.subject,
        document.kind,
        document.title,
        document.summary,
        document.content,
        JSON.stringify(document.tags),
        document.filePath ?? null,
        now()
      )
    }
  })
  clearVaultQueryCaches(caches, db)
  return { added, updated, removed }
}

/** 单题就地勘误写库：增量更新单题行并同步未结束训练会话快照 */
export function upsertSingleQuestion(
  db: DatabaseSync,
  caches: VaultQueryCaches,
  vaultId: string,
  question: Question
): void {
  const updatedAt = now()
  runInTransaction(db, () => {
    const info = db
      .prepare(
        `UPDATE questions SET
          subject=?, category=?, type=?, stem=?, options_json=?, answer_json=?,
          explanation=?, difficulty=?, source=?, year=?, region=?, paper=?,
          material=?, content_version=?, tags_json=?, file_path=?, content_hash=?,
          papers_json=?, group_id=?, group_order=?, file_mtime_ms=?, file_size=?, indexed_at=?
        WHERE id=? AND vault_id=?`
      )
      .run(
        question.subject,
        question.category,
        question.type,
        question.stem,
        JSON.stringify(question.options),
        JSON.stringify(question.answer),
        question.explanation,
        question.difficulty,
        question.source,
        question.year ?? null,
        question.region ?? null,
        question.paper ?? null,
        question.material ?? null,
        question.contentVersion ?? null,
        JSON.stringify(question.tags),
        question.filePath ?? null,
        question.contentHash,
        question.papers?.length ? JSON.stringify(question.papers) : null,
        question.groupId ?? null,
        question.groupOrder ?? null,
        question.fileMtimeMs ?? null,
        question.fileSize ?? null,
        updatedAt,
        question.id,
        vaultId
      )
    if (!info.changes) throw new Error('题目在当前知识库中不存在或已被删除')
    db.prepare('UPDATE vault_registry SET last_indexed_at=? WHERE id=?').run(updatedAt, vaultId)
    const activeSessions = db
      .prepare('SELECT id, metadata_json FROM learning_sessions WHERE ended_at IS NULL')
      .all() as Row[]
    const updateSessionStmt = db.prepare('UPDATE learning_sessions SET metadata_json=? WHERE id=?')
    for (const row of activeSessions) {
      const metadata = parseJson<Record<string, unknown> | undefined>(row.metadata_json, undefined)
      const snapshots = metadata?.questionSnapshots as Record<string, Question> | undefined
      if (!snapshots || !snapshots[question.id]) continue
      snapshots[question.id] = question
      metadata!.updatedAt = updatedAt
      updateSessionStmt.run(JSON.stringify(metadata), String(row.id))
    }
  })
  clearVaultQueryCaches(caches, db)
}

export function listQuestionSignatures(db: DatabaseSync, vaultId: string): string[] {
  const rows = db
    .prepare('SELECT stem, material, options_json FROM questions WHERE vault_id = ?')
    .all(vaultId) as Row[]
  return rows.map((row) => {
    const options = parseJson(row.options_json, []) as Array<{ text?: string; image?: string }>
    return directSignature(
      String(row.stem ?? ''),
      row.material == null ? '' : String(row.material),
      options[0]?.text ?? '',
      options[0]?.image ?? ''
    )
  })
}

export function listVaultSnapshots(db: DatabaseSync, vaultId: string): VaultSnapshotInfo[] {
  const rows = db
    .prepare(
      'SELECT id,vault_id,created_at,question_count,document_count,length(payload) AS size FROM vault_snapshots WHERE vault_id=? ORDER BY created_at DESC'
    )
    .all(vaultId) as Row[]
  return rows.map((row) => ({
    id: String(row.id),
    vaultId: String(row.vault_id),
    createdAt: String(row.created_at),
    questionCount: numberValue(row.question_count),
    documentCount: numberValue(row.document_count),
    size: numberValue(row.size)
  }))
}

export function rollbackVaultSnapshot(
  db: DatabaseSync,
  caches: VaultQueryCaches,
  snapshotId: string
): VaultIndexResult {
  const row = db.prepare('SELECT * FROM vault_snapshots WHERE id=?').get(snapshotId) as
    Row | undefined
  if (!row || !(row.payload instanceof Uint8Array)) throw new Error('索引快照不存在或已经清理')
  let decoded: {
    vault: VaultInfo
    questions: Question[]
    documents: KnowledgeDocument[]
  }
  try {
    decoded = JSON.parse(gunzipSync(row.payload).toString('utf8')) as {
      vault: VaultInfo
      questions: Question[]
      documents: KnowledgeDocument[]
    }
  } catch {
    throw new Error('索引快照已损坏，无法回滚')
  }
  const vault: VaultInfo = {
    ...decoded.vault,
    lastIndexedAt: now(),
    questionCount: decoded.questions.length,
    documentCount: decoded.documents.length,
    warnings: ['当前使用历史索引快照。重新索引会再次读取源目录。']
  }
  const changes = replaceVaultContent(db, caches, vault, decoded.questions, decoded.documents, true)
  return { vault, ...changes, skipped: 0, warnings: vault.warnings }
}

export function normalizeActiveVaultRegions(
  db: DatabaseSync,
  caches: VaultQueryCaches
): { updated: number } {
  const active = getActiveVault(db)
  if (!active) return { updated: 0 }
  const rows = db
    .prepare(
      'SELECT id, region, paper, papers_json, source, file_path FROM questions WHERE vault_id = ?'
    )
    .all(active.id) as Row[]
  const updateStmt = db.prepare('UPDATE questions SET region = ? WHERE id = ?')
  let updated = 0
  runInTransaction(db, () => {
    for (const row of rows) {
      const current = row.region ? String(row.region).trim() : ''
      const normalized =
        (current ? normalizeRegionName(current) : '') ||
        extractRegionFromText(
          row.paper ? String(row.paper) : undefined,
          ...extractPaperNamesFromJson(row.papers_json),
          row.source ? String(row.source) : undefined,
          // 只看题库内目录段：绝对路径里的用户目录/安装目录名与题干文件名不可信
          relativeDirectoryInVault(
            active.path,
            row.file_path == null ? undefined : String(row.file_path)
          )
        ) ||
        ''
      if (normalized && normalized !== current) {
        updateStmt.run(normalized, String(row.id))
        updated += 1
      }
    }
  })
  clearVaultQueryCaches(caches, db)
  return { updated }
}
