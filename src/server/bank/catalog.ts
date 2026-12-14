import { createHash } from 'node:crypto'
import { isAbsolute, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { migrateDatabase } from '../../main/services/db/migrations'
import { getAppMeta } from '../../main/services/db/system-repo'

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

function listTables(db: DatabaseSync): string[] {
  return (
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as Array<{ name: string }>
  ).map((row) => row.name)
}

/**
 * 题库里每张表应当具备的列：以当前程序的建表与迁移结果为准（含早期版本用 ALTER 追加的列）。
 * 题库由同一版本的 server:build-bank 产出，列集合理应完全一致
 */
function expectedCatalogColumns(): Map<string, string[]> {
  const reference = new DatabaseSync(':memory:')
  try {
    migrateDatabase(reference)
    const columns = new Map<string, string[]>()
    for (const table of CATALOG_TABLES) columns.set(table, tableColumns(reference, table))
    return columns
  } finally {
    reference.close()
  }
}

/**
 * 打开只读题库（全体用户共用的一条连接）并校验它与当前程序匹配：
 * 1. 发布信息齐全（readCatalogSummary）；2. 只含四张题库表，不夹带任何用户表；
 * 3. 题库表的列不少于当前程序需要的列。任何一条不满足都拒绝启动，而不是让用户库挂载后才在读题时出错
 */
export function openCatalog(catalogPath: string): { db: DatabaseSync; summary: CatalogSummary } {
  const summary = readCatalogSummary(catalogPath)
  const db = new DatabaseSync(catalogPath, { readOnly: true })
  try {
    db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;')
    const tables = listTables(db)
    const foreign = tables.filter((table) => !(CATALOG_TABLES as readonly string[]).includes(table))
    if (foreign.length > 0)
      throw new Error(
        `题库文件包含非题库表（${foreign.join('、')}）：${catalogPath}，请重新执行 server:build-bank`
      )
    for (const [table, expected] of expectedCatalogColumns()) {
      const available = new Set(tableColumns(db, table))
      const missing = expected.find((column) => !available.has(column))
      if (missing)
        throw new Error(
          `题库文件缺少 ${table}.${missing} 列，与当前程序版本不匹配，请重新执行 server:build-bank`
        )
    }
    return { db, summary }
  } catch (error) {
    db.close()
    throw error
  }
}
