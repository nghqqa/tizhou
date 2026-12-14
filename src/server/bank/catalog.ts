import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname, isAbsolute, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { runInTransaction } from '../../main/services/db/mappers'
import { migrateDatabase, openDatabase } from '../../main/services/db/migrations'
import { getAppMeta, setAppMeta } from '../../main/services/db/system-repo'

/** 只读题库 catalog 仅保留的四张表：题库注册、题目、知识文档、内部元数据。
 *  其余（作答、错题、模型凭据等用户表）在发布时全部裁掉，保证题库产物不含任何学习者数据与密钥 */
export const CATALOG_TABLES = ['app_meta', 'documents', 'questions', 'vault_registry'] as const

/** 写在 catalog 的 app_meta 里、标识题库发布信息的键 */
export const BANK_META = {
  id: 'server_bank_id',
  fingerprint: 'server_bank_fingerprint',
  builtAt: 'server_bank_built_at',
  format: 'server_bank_format'
} as const

/** 题库产物格式版本：归一化规则或指纹算法变更时递增，服务端据此拒绝旧格式产物 */
export const BANK_FORMAT_VERSION = '1'

/** 发布后 vault_registry.path 的统一占位前缀：网页端会看到这个值，绝不能是构建机上的真实目录 */
export const CATALOG_VAULT_PATH_PREFIX = 'catalog://'

/** 构建机绝对路径 → 题库内正斜杠相对路径；越出题库根目录直接抛错 */
export function toVaultRelativePath(vaultRoot: string, absolutePath: string): string {
  const rel = relative(vaultRoot, absolutePath)
  if (
    rel === '' ||
    rel === '..' ||
    rel.startsWith('..\\') ||
    rel.startsWith('../') ||
    isAbsolute(rel)
  )
    throw new Error(`文件不在题库目录内：${absolutePath}`)
  return rel.split('\\').join('/')
}

function feedRow(
  hash: ReturnType<typeof createHash>,
  row: Record<string, unknown>,
  columns: string[]
): void {
  for (const column of columns) hash.update(`${row[column] ?? ''}\u0000`)
  hash.update('\u0001')
}

/** 题库内容指纹：对注册信息与全部题目、文档的稳定字段逐行求哈希。
 *  seed 传入解析版本等「文件没变但解析结果可能变」的因素，规则升级后指纹随之变化，服务端才会重新同步 */
export function computeBankFingerprint(db: DatabaseSync, seed: string): string {
  const hash = createHash('sha256')
  hash.update(`tizhou-bank-fingerprint-v1\n${seed}\n`)
  for (const row of db
    .prepare(
      'SELECT id, name, question_count, document_count, warnings_json FROM vault_registry ORDER BY id'
    )
    .all())
    feedRow(hash, row, ['id', 'name', 'question_count', 'document_count', 'warnings_json'])
  for (const row of db
    .prepare(
      'SELECT id, subject, category, type, content_hash, file_path, content_version FROM questions ORDER BY id'
    )
    .iterate())
    feedRow(hash, row, [
      'id',
      'subject',
      'category',
      'type',
      'content_hash',
      'file_path',
      'content_version'
    ])
  for (const row of db
    .prepare('SELECT id, subject, kind, title, file_path, content FROM documents ORDER BY id')
    .iterate())
    feedRow(hash, row, ['id', 'subject', 'kind', 'title', 'file_path', 'content'])
  return hash.digest('hex')
}

export interface CatalogSummary {
  bankId: string
  fingerprint: string
  builtAt: string
  vault: { id: string; name: string; path: string; warnings: number }
  questionCount: number
  documentCount: number
}

/** 只读打开题库并读出发布信息；产物不是 server:build-bank 生成的，或格式版本不匹配时抛错 */
export function readCatalogSummary(catalogPath: string): CatalogSummary {
  let catalog: DatabaseSync
  try {
    catalog = new DatabaseSync(catalogPath, { readOnly: true })
  } catch (error) {
    throw new Error(
      `无法打开题库文件 ${catalogPath}：${error instanceof Error ? error.message : String(error)}`
    )
  }
  try {
    const meta = (key: string): string | undefined => getAppMeta(catalog, key)
    const format = meta(BANK_META.format)
    if (format === undefined)
      throw new Error(`题库文件不是由 server:build-bank 生成的：${catalogPath}`)
    if (format !== BANK_FORMAT_VERSION)
      throw new Error(
        `题库文件格式版本为 ${format}，当前服务端需要 ${BANK_FORMAT_VERSION}，请重新执行 server:build-bank`
      )
    const vault = catalog
      .prepare(
        'SELECT id, name, path, warnings_json FROM vault_registry ORDER BY active DESC, id LIMIT 1'
      )
      .get() as Record<string, unknown> | undefined
    if (!vault) throw new Error(`题库文件里没有已注册的知识库：${catalogPath}`)
    const count = (table: 'questions' | 'documents'): number =>
      Number(
        (catalog.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count
      )
    let warnings = 0
    try {
      warnings = JSON.parse(String(vault.warnings_json ?? '[]')).length
    } catch {
      warnings = 0
    }
    return {
      bankId: meta(BANK_META.id) ?? String(vault.id),
      fingerprint: meta(BANK_META.fingerprint) ?? '',
      builtAt: meta(BANK_META.builtAt) ?? '',
      vault: { id: String(vault.id), name: String(vault.name), path: String(vault.path), warnings },
      questionCount: count('questions'),
      documentCount: count('documents')
    }
  } finally {
    catalog.close()
  }
}

function tableColumns(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>).map(
    (column) => column.name
  )
}

/** 用户库与题库共有的列：以（迁移后的）用户库为准。题库缺了用户库需要的列，说明产物与程序版本不匹配 */
function sharedColumns(catalog: DatabaseSync, user: DatabaseSync, table: string): string[] {
  const available = new Set(tableColumns(catalog, table))
  const columns = tableColumns(user, table)
  const missing = columns.find((column) => !available.has(column))
  if (missing)
    throw new Error(
      `题库文件缺少 ${table}.${missing} 列，与当前程序版本不匹配，请重新执行 server:build-bank`
    )
  return columns
}

/**
 * 把题库的一张表按主键 upsert 进用户库并返回题库侧的主键集合。
 * 必须用 ON CONFLICT … DO UPDATE 而不是 INSERT OR REPLACE：REPLACE 在冲突时是「先删后插」，
 * 会触发外键级联，把这道题的错题、复习、收藏、笔记全部带走。
 */
function upsertCatalogTable(
  catalog: DatabaseSync,
  user: DatabaseSync,
  table: 'vault_registry' | 'questions' | 'documents'
): Set<string> {
  const columns = sharedColumns(catalog, user, table)
  const select = catalog.prepare(`SELECT ${columns.join(', ')} FROM "${table}"`)
  const upsert = user.prepare(
    `INSERT INTO main."${table}" (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})
     ON CONFLICT("id") DO UPDATE SET ${columns
       .filter((column) => column !== 'id')
       .map((column) => `"${column}" = excluded."${column}"`)
       .join(', ')}`
  )
  const ids = new Set<string>()
  for (const row of select.iterate()) {
    upsert.run(...columns.map((column) => row[column] ?? null))
    ids.add(String(row.id))
  }
  return ids
}

/** 删除用户库里题库中已经不存在的主键行。外键保持开启，被删题目的错题、复习、收藏、笔记随之级联清理 */
function deleteRowsMissingFromCatalog(
  user: DatabaseSync,
  table: 'vault_registry' | 'questions' | 'documents',
  catalogIds: ReadonlySet<string>
): void {
  const stale: string[] = []
  for (const row of user.prepare(`SELECT id FROM main."${table}"`).iterate() as Iterable<{
    id: string
  }>) {
    if (!catalogIds.has(String(row.id))) stale.push(String(row.id))
  }
  if (stale.length === 0) return
  const remove = user.prepare(`DELETE FROM main."${table}" WHERE id = ?`)
  for (const id of stale) remove.run(id)
}

export interface CatalogSyncResult {
  fingerprint: string
  /** 本次启动是否真的改写了题库表（首次启动或题库内容变化后为 true） */
  synced: boolean
  questionCount: number
  documentCount: number
}

/**
 * 让用户库里的题库表与只读 catalog 保持一致（本阶段服务端只有一个用户库，题库表随库带入）。
 * 用户库里记录的指纹与 catalog 一致时什么都不做；否则在一个事务内按主键 upsert，
 * 并只删除题库里已经不存在的题目与文档，与桌面端重新索引后的结果完全一致：
 * 被移除题目的错题、复习、收藏、笔记随外键级联清理，其余题目的用户数据原样保留，
 * 作答记录（attempts，无外键）全部保留。随后由 DatabaseService 正常打开这个用户库。
 */
export function syncCatalogIntoUserDatabase(params: {
  userDatabasePath: string
  catalogPath: string
}): CatalogSyncResult {
  const summary = readCatalogSummary(params.catalogPath)
  mkdirSync(dirname(params.userDatabasePath), { recursive: true })
  const catalog = new DatabaseSync(params.catalogPath, { readOnly: true })
  // openDatabase 开启 WAL 与外键；迁移负责建齐全部用户表（首次启动时用户库还不存在）
  const user = openDatabase(params.userDatabasePath)
  try {
    migrateDatabase(user)
    const count = (table: 'questions' | 'documents'): number =>
      Number(
        (user.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count
      )
    if (getAppMeta(user, BANK_META.fingerprint) === summary.fingerprint) {
      return {
        fingerprint: summary.fingerprint,
        synced: false,
        questionCount: count('questions'),
        documentCount: count('documents')
      }
    }
    runInTransaction(user, () => {
      // 先父表后子表：questions.vault_id 外键指向 vault_registry
      const vaultIds = upsertCatalogTable(catalog, user, 'vault_registry')
      const questionIds = upsertCatalogTable(catalog, user, 'questions')
      deleteRowsMissingFromCatalog(user, 'questions', questionIds)
      const documentIds = upsertCatalogTable(catalog, user, 'documents')
      deleteRowsMissingFromCatalog(user, 'documents', documentIds)
      deleteRowsMissingFromCatalog(user, 'vault_registry', vaultIds)
      const metaRows = catalog
        .prepare(
          "SELECT key, value FROM app_meta WHERE key LIKE 'server_bank_%' OR key LIKE 'question_parse_version:%'"
        )
        .all() as Array<{ key: string; value: string }>
      for (const row of metaRows) setAppMeta(user, row.key, row.value)
    })
    const violations = user.prepare('PRAGMA foreign_key_check').all()
    if (violations.length > 0) throw new Error('题库同步后外键校验未通过，用户库可能已损坏')
    return {
      fingerprint: summary.fingerprint,
      synced: true,
      questionCount: count('questions'),
      documentCount: count('documents')
    }
  } finally {
    catalog.close()
    user.close()
  }
}
