import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { basename, dirname, extname, join, relative, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { QuestionOption } from '../shared/contracts'
import { runInTransaction } from '../main/services/db/mappers'
import { openDatabase } from '../main/services/db/migrations'
import { getAppMeta, setAppMeta } from '../main/services/db/system-repo'
import { DatabaseService } from '../main/services/database'
import { VaultService } from '../main/services/vault'
import { isWithin } from '../main/utils/common'
import {
  ASSET_MANIFEST_FILE,
  ASSETS_DIR_NAME,
  type AssetManifest,
  AssetPathError,
  CATALOG_FILE,
  MAX_ASSET_BYTES,
  extractImageReferences,
  imageMimeFor,
  resolveVaultAssetPath
} from '../main/services/bank/assets'
import {
  BANK_FORMAT_VERSION,
  BANK_META,
  CATALOG_TABLES,
  CATALOG_VAULT_PATH_PREFIX,
  computeBankFingerprint,
  toVaultRelativePath
} from '../main/services/bank/catalog'
import { DEFAULT_BANK_DIR } from './config'
import { isDirectExecution, CliUsageError, flagString, parseCliFlags } from './cli'

const BUILD_REPORT_FILE = 'build-report.json'

/** 原生 realpath 在 Windows 上只打开一次文件句柄，逐个附件调用时明显快于纯 JS 实现 */
const realpathNative: (path: string) => string = realpathSync.native ?? realpathSync

const BANK_ID_PATTERN = /^[a-z][a-z0-9-]{1,63}$/

export interface BuildBankOptions {
  /** 现有 Markdown 知识库根目录 */
  vaultPath: string
  /** 输出目录：catalog.sqlite、assets/、asset-manifest.json、build-report.json */
  outDir: string
  /** 显式指定题库发布 ID；缺省沿用上一次构建的 ID，再缺省由题库目录名派生 */
  bankId?: string
  log?: (line: string) => void
}

export interface BuildBankReport {
  bankId: string
  vaultName: string
  questions: number
  /** 跨题源精确去重后移除的重复题数（优先保留带分组/材料/详尽解析的版本，绝不拆分完整题组） */
  deduplicatedQuestions: number
  /** 同题干同选项但答案不一致、按安全策略保留未去重的冲突簇数 */
  answerConflictClusters: number
  /** 高置信度自动补回句首缺失填空横线的题数 */
  repairedLeadingBlanks: number
  documents: number
  /** 索引阶段被跳过或解析失败的 Markdown 文件数 */
  indexSkipped: number
  /** VaultService 给出的索引告警（重复 ID 等，最多 100 条） */
  indexWarnings: string[]
  /** 题干、选项、解析、文档里出现的图片地址总次数 */
  assetReferences: number
  /** 清单条目数：去重后的题库内附件 */
  assets: number
  /** 内容去重后实际落盘的文件数 */
  assetFiles: number
  assetBytes: number
  /** 本次新复制的文件数；其余内容未变，沿用上次产物 */
  copied: number
  /** 站外图片（http:、data: 等带协议地址）的引用次数，不复制 */
  externalReferences: number
  /** 越出题库或格式非法、被拒绝的引用次数 */
  rejectedReferences: number
  rejectedReferenceSamples: string[]
  /** 引用了但题库目录里找不到的附件数 */
  missingAssets: number
  missingAssetSamples: string[]
  /** 找到了但因类型、大小或符号链接原因未收录的附件数 */
  skippedAssets: number
  skippedAssetSamples: string[]
  /** 清理掉的、不再被引用的旧附件文件数 */
  prunedAssets: number
  fingerprint: string
  builtAt: string
  durationMs: number
  outDir: string
}

/** 计数器 + 截断的样例：报告只保留前 limit 条原文，避免上万条告警刷屏 */
class IssueLog {
  count = 0
  readonly samples: string[] = []

  constructor(private readonly limit: number) {}

  add(message: string): void {
    this.count += 1
    if (this.samples.length < this.limit) this.samples.push(message)
  }
}

function readPreviousBankId(outDir: string): string | undefined {
  const manifestPath = join(outDir, ASSET_MANIFEST_FILE)
  if (!existsSync(manifestPath)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as { bankId?: unknown }
    return typeof parsed.bankId === 'string' && BANK_ID_PATTERN.test(parsed.bankId)
      ? parsed.bankId
      : undefined
  } catch {
    // 上次的清单已损坏：当作没有，重新派生
    return undefined
  }
}

/**
 * 题库发布 ID 决定服务端全部题目 ID 的前缀（`<bankId>:<题目 ID>`），学习记录按题目 ID 关联。
 * 桌面端的题库 ID 是安装路径的哈希，换一台机器、换一个目录重新发布就会让所有旧记录对不上题；
 * 发布时统一改成与路径无关的稳定 ID：显式 --id > 上一次构建的 ID > 题库目录名的哈希。
 */
function resolveBankId(explicit: string | undefined, outDir: string, realRoot: string): string {
  if (explicit !== undefined) {
    if (!BANK_ID_PATTERN.test(explicit))
      throw new Error('--id 只能使用小写字母、数字与连字符，以字母开头，长度 2 到 64')
    return explicit
  }
  const previous = readPreviousBankId(outDir)
  if (previous) return previous
  return `bank-${createHash('sha256').update(basename(realRoot).toLowerCase()).digest('hex').slice(0, 20)}`
}

/** 把一张表里的绝对文件路径改写为题库内正斜杠相对路径（题库产物不能带出构建机目录） */
function rewriteFilePaths(
  db: DatabaseSync,
  table: 'questions' | 'documents',
  vaultRoot: string
): void {
  // 先取全再改：边遍历边更新同一张表会让未访问的行被跳过或重复访问
  const rows = db
    .prepare(`SELECT rowid AS row_id, file_path FROM ${table} WHERE file_path IS NOT NULL`)
    .all() as Array<{ row_id: number; file_path: string }>
  const update = db.prepare(`UPDATE ${table} SET file_path = ? WHERE rowid = ?`)
  for (const row of rows)
    update.run(toVaultRelativePath(vaultRoot, String(row.file_path)), row.row_id)
}

function listUserTables(db: DatabaseSync): string[] {
  return (
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
      )
      .all() as Array<{ name: string }>
  ).map((row) => row.name)
}

const ASKS_UNDERLINE_RE =
  /(?:划横线|画横线|划线部分|画线部分|横线处|横线上|填入横线|填入划线|依次填入|画横线处|划横线处)/
const HAS_VISIBLE_BLANK_RE =
  /_{2,}|<u[\s>]|——|（\s*）|\(\s*\)|【\s*】|!\[|[\u00A0\u3000]{3,}|[\u00A0\u3000] [\u00A0\u3000]/i
const LEADING_PUNCT_BLANK_RE = /^[，。、；：]/

interface CatalogCleanupRow {
  id: string
  subject: string
  source: string | null
  stem: string
  material: string | null
  options_json: string | null
  answer_json: string | null
  explanation: string | null
  group_id: string | null
}

function normalizeAnswerKey(answerJson: string | null): string {
  if (!answerJson) return ''
  try {
    const parsed: unknown = JSON.parse(answerJson)
    if (Array.isArray(parsed)) {
      return parsed
        .map((item) =>
          String(item ?? '')
            .replace(/\s+/g, '')
            .toUpperCase()
        )
        .filter(Boolean)
        .sort()
        .join('|')
    }
    if (typeof parsed === 'string') return parsed.replace(/\s+/g, '').toUpperCase()
    return ''
  } catch {
    return answerJson.replace(/\s+/g, '').toUpperCase()
  }
}

function sourceQualityRank(source: string | null): number {
  const s = source ?? ''
  if (s.startsWith('本地资料/OpenExam')) return 50
  if (s.startsWith('开源真题/xingcezhenti')) return 30
  if (s.startsWith('开源真题/kaogong-shuati')) return 20
  if (s.startsWith('本地资料/kaogong-bank')) return 10
  return 0
}

function normalizeQuestionSignature(row: CatalogCleanupRow): string {
  const stemNorm = row.stem.replace(/\s+/g, '')
  let optsNorm = ''
  if (row.options_json) {
    try {
      const parsed = JSON.parse(row.options_json) as Array<{ text?: string; content?: string }>
      if (Array.isArray(parsed)) {
        optsNorm = parsed
          .map((o) => String(o?.text ?? o?.content ?? '').replace(/\s+/g, ''))
          .join('|')
      }
    } catch {
      optsNorm = ''
    }
  }
  // 申论或无选项主观题：必须把给定材料纳入签名，避免不同材料下的相似设问被误合并
  if (row.subject === 'shenlun' || optsNorm === '') {
    const materialNorm = (row.material ?? '').replace(/\s+/g, '')
    return `${row.subject}|${materialNorm}|${stemNorm}|${optsNorm}`
  }
  return `${row.subject}|${stemNorm}|${optsNorm}`
}

function scoreCanonicalCandidate(row: CatalogCleanupRow): number {
  let score = 0
  if (row.group_id) score += 10000
  if (row.material && row.material.trim().length > 0) score += 1000
  if (/!\[/.test(`${row.stem}\n${row.options_json ?? ''}\n${row.explanation ?? ''}`)) score += 200
  score += sourceQualityRank(row.source)
  score += Math.min((row.explanation ?? '').length, 5000) / 1000
  return score
}

/**
 * 发布期题库清洗：
 * 1. 高置信度修补句首缺失横线（行测题干要求填入划线、整题无其他空白、且题干直接以 `，` / `。` 开头）；
 * 2. 题组安全的跨题源精确去重：同题优先保留带 group_id / 材料 / 详尽解析的版本，绝不拆分不完整的资料分析题组。
 */
function sanitizeAndDeduplicateCatalog(db: DatabaseSync): {
  repairedLeadingBlanks: number
  deduplicatedQuestions: number
  answerConflictClusters: number
} {
  const rows = db
    .prepare(
      'SELECT id, subject, source, stem, material, options_json, answer_json, explanation, group_id FROM questions ORDER BY id'
    )
    .all() as unknown as CatalogCleanupRow[]

  // 1. 高置信度句首缺空修补
  let repairedLeadingBlanks = 0
  const updateStem = db.prepare('UPDATE questions SET stem = ? WHERE id = ?')
  for (const row of rows) {
    if (row.subject === 'shenlun') continue
    const trimmed = row.stem.trimStart()
    if (!LEADING_PUNCT_BLANK_RE.test(trimmed)) continue
    if (!ASKS_UNDERLINE_RE.test(row.stem)) continue
    const combined = `${row.stem}\n${row.material ?? ''}`
    if (HAS_VISIBLE_BLANK_RE.test(combined)) continue
    const repaired = `________${trimmed}`
    updateStem.run(repaired, row.id)
    row.stem = repaired
    repairedLeadingBlanks += 1
  }

  // 2. 题组安全的跨题源精确去重
  const bySignature = new Map<string, CatalogCleanupRow[]>()
  const groupMembers = new Map<string, CatalogCleanupRow[]>()
  for (const row of rows) {
    if (row.group_id) {
      const members = groupMembers.get(row.group_id) ?? []
      members.push(row)
      groupMembers.set(row.group_id, members)
    }
    const sig = normalizeQuestionSignature(row)
    if (sig.length <= 20) continue
    const list = bySignature.get(sig) ?? []
    list.push(row)
    bySignature.set(sig, list)
  }

  const idsToDelete = new Set<string>()
  const conflictedSignatures = new Set<string>()
  let answerConflictClusters = 0
  // 2a. 先删除独立重复题（无 group_id）：答案冲突的簇一律保留不去重；其余优先保留高分版本
  for (const [sig, cluster] of bySignature.entries()) {
    if (cluster.length <= 1) continue
    const distinctAnswers = new Set(
      cluster.map((row) => normalizeAnswerKey(row.answer_json)).filter(Boolean)
    )
    if (distinctAnswers.size > 1) {
      conflictedSignatures.add(sig)
      answerConflictClusters += 1
      continue
    }
    const sorted = [...cluster].sort((a, b) => {
      const diff = scoreCanonicalCandidate(b) - scoreCanonicalCandidate(a)
      return diff !== 0 ? diff : a.id.localeCompare(b.id)
    })
    const keeper = sorted[0]!
    for (const candidate of sorted.slice(1)) {
      if (candidate.id === keeper.id) continue
      if (!candidate.group_id) {
        idsToDelete.add(candidate.id)
      }
    }
  }

  // 2b. 再做整组去重：只有当整个 group_id 的全部成员都能在另一个更高分的 group_id 中找到无答案冲突的完全重复题时，才整组移除
  const sigToGroups = new Map<string, Set<string>>()
  for (const [sig, cluster] of bySignature.entries()) {
    if (cluster.length <= 1 || conflictedSignatures.has(sig)) continue
    for (const row of cluster) {
      if (!row.group_id) continue
      const set = sigToGroups.get(sig) ?? new Set<string>()
      set.add(row.group_id)
      sigToGroups.set(sig, set)
    }
  }

  const groupRank = new Map<string, number>()
  for (const [gid, members] of groupMembers.entries()) {
    const totalScore =
      members.length * 100000 + members.reduce((acc, m) => acc + scoreCanonicalCandidate(m), 0)
    groupRank.set(gid, totalScore)
  }

  const deletedGroups = new Set<string>()
  const sortedGroupIds = [...groupMembers.keys()].sort((a, b) => {
    const diff = (groupRank.get(a) ?? 0) - (groupRank.get(b) ?? 0)
    return diff !== 0 ? diff : b.localeCompare(a)
  })
  for (const gid of sortedGroupIds) {
    const members = groupMembers.get(gid) ?? []
    if (members.length === 0) continue
    // 找同时覆盖本组所有成员题目的候选优胜组
    let coveringGroups: Set<string> | null = null
    for (const member of members) {
      const sig = normalizeQuestionSignature(member)
      const groupsWithSig = sigToGroups.get(sig)
      if (!groupsWithSig || groupsWithSig.size <= 1) {
        coveringGroups = null
        break
      }
      const next = new Set<string>()
      for (const other of groupsWithSig) {
        if (other === gid || deletedGroups.has(other)) continue
        const otherRank = groupRank.get(other) ?? 0
        const selfRank = groupRank.get(gid) ?? 0
        const isStrictlyBetter =
          otherRank > selfRank || (otherRank === selfRank && other.localeCompare(gid) < 0)
        if (isStrictlyBetter && (coveringGroups === null || coveringGroups.has(other))) {
          next.add(other)
        }
      }
      if (next.size === 0) {
        coveringGroups = null
        break
      }
      coveringGroups = next
    }
    if (coveringGroups && coveringGroups.size > 0) {
      deletedGroups.add(gid)
      for (const member of members) idsToDelete.add(member.id)
    }
  }

  if (idsToDelete.size > 0) {
    const del = db.prepare('DELETE FROM questions WHERE id = ?')
    for (const id of idsToDelete) del.run(id)
  }

  return {
    repairedLeadingBlanks,
    deduplicatedQuestions: idsToDelete.size,
    answerConflictClusters
  }
}

/**
 * 把 VaultService 的索引结果整理成可发布的只读题库：
 * 1. 文件路径与题库路径去掉构建机目录信息；2. 题库 ID 换成稳定的发布 ID；
 * 3. 裁掉全部用户表（作答、错题、凭据等），只保留 CATALOG_TABLES；4. 清洗缺空与跨源重复题；
 * 5. 写入内容指纹与发布信息。
 */
function publishCatalog(params: {
  buildPath: string
  realRoot: string
  bankId: string
  builtAt: string
}): {
  fingerprint: string
  questions: number
  documents: number
  deduplicatedQuestions: number
  answerConflictClusters: number
  repairedLeadingBlanks: number
} {
  const db = openDatabase(params.buildPath)
  try {
    // 改写题库 ID 要同时动主键与外键，先关外键，改完用 foreign_key_check 兜底
    db.exec('PRAGMA foreign_keys = OFF')
    const vaults = db.prepare('SELECT id FROM vault_registry').all() as Array<{ id: string }>
    const vault = vaults[0]
    if (vaults.length !== 1 || !vault)
      throw new Error(`索引结果应恰好包含一个知识库，实际为 ${vaults.length} 个`)
    const oldPrefix = `${vault.id}:`
    // 解析规则版本计入指纹：文件没变但规则升级时，服务端也要重新同步
    const parseVersion = getAppMeta(db, `question_parse_version:${vault.id}`) ?? ''

    runInTransaction(db, () => {
      rewriteFilePaths(db, 'questions', params.realRoot)
      rewriteFilePaths(db, 'documents', params.realRoot)
      const prefixLength = oldPrefix.length
      // 题目与文档的 ID 都带「<旧题库 ID>:」前缀（文档 ID 被摘录的 source_doc_id 引用），一并换成发布 ID
      db.prepare('UPDATE questions SET id = ? || substr(id, ?) WHERE substr(id, 1, ?) = ?').run(
        `${params.bankId}:`,
        prefixLength + 1,
        prefixLength,
        oldPrefix
      )
      db.prepare('UPDATE documents SET id = ? || substr(id, ?) WHERE substr(id, 1, ?) = ?').run(
        `${params.bankId}:`,
        prefixLength + 1,
        prefixLength,
        oldPrefix
      )
      db.prepare('UPDATE questions SET vault_id = ?').run(params.bankId)
      db.prepare('UPDATE documents SET vault_id = ?').run(params.bankId)
      db.prepare('UPDATE vault_registry SET id = ?, path = ?, active = 1 WHERE id = ?').run(
        params.bankId,
        `${CATALOG_VAULT_PATH_PREFIX}${params.bankId}`,
        vault.id
      )
      // 解析版本键绑定的是构建机路径派生的旧 ID；服务端从不重新解析，直接清掉
      db.exec("DELETE FROM app_meta WHERE key LIKE 'question_parse_version:%'")
      for (const table of listUserTables(db)) {
        if (!(CATALOG_TABLES as readonly string[]).includes(table)) db.exec(`DROP TABLE "${table}"`)
      }
    })

    let cleanupStats = {
      repairedLeadingBlanks: 0,
      deduplicatedQuestions: 0,
      answerConflictClusters: 0
    }
    runInTransaction(db, () => {
      cleanupStats = sanitizeAndDeduplicateCatalog(db)
      db.exec(
        'UPDATE vault_registry SET question_count = (SELECT COUNT(*) FROM questions), document_count = (SELECT COUNT(*) FROM documents)'
      )
    })

    if (db.prepare('PRAGMA foreign_key_check').all().length > 0)
      throw new Error('题库归一化后外键校验未通过，已中止发布')
    const fingerprint = computeBankFingerprint(db, parseVersion)
    runInTransaction(db, () => {
      setAppMeta(db, BANK_META.id, params.bankId)
      setAppMeta(db, BANK_META.fingerprint, fingerprint)
      setAppMeta(db, BANK_META.builtAt, params.builtAt)
      setAppMeta(db, BANK_META.format, BANK_FORMAT_VERSION)
    })
    const remaining = listUserTables(db)
    if (remaining.join(',') !== [...CATALOG_TABLES].sort().join(','))
      throw new Error(`题库产物仍包含非题库表：${remaining.join('、')}`)
    // 裁表后回收空间；切回滚动日志模式，服务端才能在只读挂载上直接打开（WAL 模式的只读连接要能创建 -shm）
    db.exec('VACUUM; PRAGMA journal_mode = DELETE;')
    const count = (table: 'questions' | 'documents'): number =>
      Number(
        (db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count
      )
    return {
      fingerprint,
      questions: count('questions'),
      documents: count('documents'),
      deduplicatedQuestions: cleanupStats.deduplicatedQuestions,
      answerConflictClusters: cleanupStats.answerConflictClusters,
      repairedLeadingBlanks: cleanupStats.repairedLeadingBlanks
    }
  } finally {
    db.close()
  }
}

interface AssetScan {
  /** 键为归一化后的题库内附件路径，值为被引用次数 */
  candidates: Map<string, number>
  references: number
  external: IssueLog
  rejected: IssueLog
}

/** 从已归一化的题库里扫出全部图片引用（题干、材料、解析、选项文字与选项配图、知识文档正文） */
function scanAssetReferences(db: DatabaseSync): AssetScan {
  const scan: AssetScan = {
    candidates: new Map(),
    references: 0,
    external: new IssueLog(10),
    rejected: new IssueLog(20)
  }
  const collect = (sourceFilePath: string | null, assetPath: string): void => {
    scan.references += 1
    if (!sourceFilePath) {
      scan.rejected.add(`${assetPath}：没有来源文件，无法定位附件`)
      return
    }
    try {
      const key = resolveVaultAssetPath(sourceFilePath, assetPath)
      scan.candidates.set(key, (scan.candidates.get(key) ?? 0) + 1)
    } catch (error) {
      if (!(error instanceof AssetPathError)) throw error
      // 站外图片不是题库附件，属正常现象；越界与非法引用才需要告警
      const target = error.reason === 'not-vault-asset' ? scan.external : scan.rejected
      target.add(`${sourceFilePath} → ${assetPath}（${error.message}）`)
    }
  }
  const collectText = (sourceFilePath: string | null, text: string | null): void => {
    if (!text) return
    for (const reference of extractImageReferences(text)) collect(sourceFilePath, reference)
  }

  for (const row of db
    .prepare('SELECT file_path, stem, material, explanation, options_json FROM questions')
    .iterate() as Iterable<{
    file_path: string | null
    stem: string
    material: string | null
    explanation: string
    options_json: string
  }>) {
    collectText(row.file_path, row.stem)
    collectText(row.file_path, row.material)
    collectText(row.file_path, row.explanation)
    let options: QuestionOption[] = []
    try {
      options = JSON.parse(row.options_json) as QuestionOption[]
    } catch {
      options = []
    }
    for (const option of options) {
      collectText(row.file_path, option.text)
      if (option.image) {
        // 渲染层把选项配图包成 Markdown 图片再解析，这里用同一套提取，保证取到的是同一个地址
        const [reference] = extractImageReferences(`![选项](${option.image})`)
        collect(row.file_path, reference ?? option.image)
      }
    }
  }
  for (const row of db.prepare('SELECT file_path, content FROM documents').iterate() as Iterable<{
    file_path: string | null
    content: string
  }>) {
    collectText(row.file_path, row.content)
  }
  return scan
}

interface AssetPublishResult {
  entries: AssetManifest['assets']
  /** 内容去重后的文件数 */
  files: number
  bytes: number
  copied: number
  missing: IssueLog
  skipped: IssueLog
}

/** 逐个校验并复制题库内附件：路径必须落在题库真实目录内、类型在白名单内、大小受限，产物按内容哈希命名 */
function publishAssets(params: {
  db: DatabaseSync
  realRoot: string
  assetsDir: string
  candidates: Map<string, number>
  log: (line: string) => void
}): AssetPublishResult {
  const result: AssetPublishResult = {
    entries: {},
    files: 0,
    bytes: 0,
    copied: 0,
    missing: new IssueLog(20),
    skipped: new IssueLog(20)
  }
  const publishedFiles = new Set<string>()
  // 按键排序让复制顺序与日志可复现
  const keys = [...params.candidates.keys()].sort()
  let processed = 0
  for (const key of keys) {
    processed += 1
    if (processed % 5000 === 0) params.log(`  已处理附件 ${processed}/${keys.length}`)
    const source = resolve(params.realRoot, ...key.split('/'))
    // resolveVaultAssetPath 已在词法层面拒绝越界，这里是落到磁盘前的第二道闸
    if (!isWithin(params.realRoot, source)) {
      result.skipped.add(`${key}：路径越出题库目录`)
      continue
    }
    const extension = extname(source).toLowerCase()
    const mime = imageMimeFor(extension)
    if (!mime) {
      result.skipped.add(`${key}：类型不在图片白名单`)
      continue
    }
    let realFile: string
    try {
      // 解析路径上的符号链接与目录联接后再比对真实目录，防止链接指向题库之外
      realFile = realpathNative(source)
    } catch {
      result.missing.add(key)
      continue
    }
    if (!isWithin(params.realRoot, realFile)) {
      result.skipped.add(`${key}：符号链接指向题库目录之外`)
      continue
    }
    const stat = statSync(realFile)
    if (!stat.isFile()) {
      result.skipped.add(`${key}：不是普通文件`)
      continue
    }
    if (stat.size === 0 || stat.size > MAX_ASSET_BYTES) {
      result.skipped.add(`${key}：文件为空或超过 15 MB`)
      continue
    }
    const hash = createHash('sha256').update(readFileSync(realFile)).digest('hex')
    const file = `${hash.slice(0, 2)}/${hash}${extension}`
    const target = join(params.assetsDir, file)
    // 产物名就是内容哈希：同名且同大小即同一内容，重建时跳过未变的附件
    if (!(existsSync(target) && statSync(target).size === stat.size)) {
      mkdirSync(dirname(target), { recursive: true })
      copyFileSync(realFile, target)
      result.copied += 1
    }
    if (!publishedFiles.has(file)) {
      publishedFiles.add(file)
      result.files += 1
      result.bytes += stat.size
    }
    result.entries[key] = { file, mime, size: stat.size }
  }
  return result
}

/** 清掉不再被引用的附件产物（上次构建留下、这次清单里没有的文件） */
function pruneStaleAssets(assetsDir: string, keep: ReadonlySet<string>): number {
  let removed = 0
  for (const entry of readdirSync(assetsDir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const fullPath = join(entry.parentPath, entry.name)
    if (keep.has(relative(assetsDir, fullPath).split('\\').join('/'))) continue
    unlinkSync(fullPath)
    removed += 1
  }
  return removed
}

/** 换库。Windows 上文件被占用时无法覆盖：运行中的服务端全程持有题库的只读句柄，
 *  这时给出明确的处理指引，而不是甩一个原始的 EPERM 重命名错误 */
function replaceCatalogFile(buildPath: string, catalogPath: string): void {
  try {
    renameSync(buildPath, catalogPath)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'EPERM' && code !== 'EBUSY') throw error
    throw new Error(
      `无法替换题库文件 ${catalogPath}：文件正被占用（通常是服务端还在运行）。请先停止服务端，再执行构建，然后重新启动`
    )
  }
}

/** 解析到磁盘上已存在的最深祖先目录并调用 realpathNative，消除 Windows 8.3 短文件名与大小写差异 */
function resolvePathWithRealAncestor(target: string): string {
  const abs = resolve(target)
  const missing: string[] = []
  let current = abs
  while (!existsSync(current)) {
    const parent = dirname(current)
    if (parent === current) return abs
    missing.unshift(basename(current))
    current = parent
  }
  return join(realpathNative(current), ...missing)
}

/** 构建题库发布产物。任何一步失败都会清掉半成品并抛错，上一次的完整产物保持可用 */
export function buildBank(options: BuildBankOptions): BuildBankReport {
  const startedAt = Date.now()
  const log = options.log ?? (() => {})
  // 与 publishAssets 的 realpathNative 保持同一底层实现，防止 Windows 8.3 短路径（RUNNER~1）被展开后误判为附件逃逸
  const realRoot = realpathNative(resolve(options.vaultPath))
  if (!statSync(realRoot).isDirectory()) throw new Error('--vault 必须是一个目录')
  const outDir = resolve(options.outDir)
  if (isWithin(realRoot, resolvePathWithRealAncestor(outDir)))
    throw new Error('输出目录不能位于题库目录内，否则每次构建都会被重新索引')
  const builtAt = new Date().toISOString()
  const buildDir = join(outDir, '.build')
  const buildPath = join(outDir, `${CATALOG_FILE}.build`)
  const manifestPath = join(outDir, ASSET_MANIFEST_FILE)
  const manifestTmpPath = `${manifestPath}.tmp`
  const assetsDir = join(outDir, ASSETS_DIR_NAME)

  const cleanup = (): void => {
    for (const suffix of ['', '-wal', '-shm']) rmSync(`${buildPath}${suffix}`, { force: true })
    rmSync(manifestTmpPath, { force: true })
    rmSync(buildDir, { recursive: true, force: true })
  }
  cleanup()
  try {
    mkdirSync(assetsDir, { recursive: true })

    // 1. 全量解析：与桌面端连接题库走同一个 VaultService（解析规则、地区推导、题型判定完全一致）
    log(`正在索引题库：${realRoot}`)
    const database = new DatabaseService(buildPath, buildDir, join(buildDir, 'backups'))
    let indexResult: ReturnType<VaultService['connect']>
    try {
      indexResult = new VaultService(database).connect(realRoot)
    } finally {
      database.close()
    }

    // 2. 发布 ID 与只读题库
    const bankId = resolveBankId(options.bankId, outDir, realRoot)
    const previousId = readPreviousBankId(outDir)
    if (previousId && previousId !== bankId)
      log(
        `提示：题库发布 ID 由 ${previousId} 变为 ${bankId}。服务端学习记录按题目 ID 关联，换 ID 后旧记录将对不上题。`
      )
    log('正在整理只读题库（归一化路径、裁剪用户表）')
    const published = publishCatalog({ buildPath, realRoot, bankId, builtAt })

    // 3. 扫描并复制题库附件
    log('正在扫描题目与文档引用的图片附件')
    // 只读打开且不经过 openDatabase：它会切回 WAL 模式，让产物重新依赖 -wal/-shm 边车文件
    const db = new DatabaseSync(buildPath, { readOnly: true })
    let scan: AssetScan
    let assetResult: AssetPublishResult
    try {
      scan = scanAssetReferences(db)
      log(`  图片引用 ${scan.references} 处，去重后题库内附件 ${scan.candidates.size} 个`)
      assetResult = publishAssets({ db, realRoot, assetsDir, candidates: scan.candidates, log })
    } finally {
      db.close()
    }

    // 4. 落盘顺序：附件 → 清单 → 换库 → 清理旧附件。中途崩溃时上一次的库与清单仍然配对可用；
    //    最坏情况是清单与库的指纹不一致，服务端启动时会直接报错要求重建，不会带着坏图静默运行
    const manifest: AssetManifest = {
      version: 1,
      bankId,
      fingerprint: published.fingerprint,
      builtAt,
      assets: assetResult.entries
    }
    writeFileSync(manifestTmpPath, JSON.stringify(manifest), 'utf8')
    for (const suffix of ['-wal', '-shm'])
      rmSync(`${join(outDir, CATALOG_FILE)}${suffix}`, { force: true })
    replaceCatalogFile(buildPath, join(outDir, CATALOG_FILE))
    renameSync(manifestTmpPath, manifestPath)
    const prunedAssets = pruneStaleAssets(
      assetsDir,
      new Set(Object.values(assetResult.entries).map((entry) => entry.file))
    )

    const report: BuildBankReport = {
      bankId,
      vaultName: basename(realRoot),
      questions: published.questions,
      deduplicatedQuestions: published.deduplicatedQuestions,
      answerConflictClusters: published.answerConflictClusters,
      repairedLeadingBlanks: published.repairedLeadingBlanks,
      documents: published.documents,
      indexSkipped: indexResult.skipped,
      indexWarnings: indexResult.warnings,
      assetReferences: scan.references,
      assets: Object.keys(assetResult.entries).length,
      assetFiles: assetResult.files,
      assetBytes: assetResult.bytes,
      copied: assetResult.copied,
      externalReferences: scan.external.count,
      rejectedReferences: scan.rejected.count,
      rejectedReferenceSamples: scan.rejected.samples,
      missingAssets: assetResult.missing.count,
      missingAssetSamples: assetResult.missing.samples,
      skippedAssets: assetResult.skipped.count,
      skippedAssetSamples: assetResult.skipped.samples,
      prunedAssets,
      fingerprint: published.fingerprint,
      builtAt,
      durationMs: Date.now() - startedAt,
      outDir
    }
    writeFileSync(join(outDir, BUILD_REPORT_FILE), JSON.stringify(report, null, 2), 'utf8')
    cleanup()
    return report
  } catch (error) {
    cleanup()
    throw error
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
}

const numberFormat = new Intl.NumberFormat('zh-CN')

/** 控制台汇总报告 */
export function formatBuildReport(report: BuildBankReport): string {
  const lines = [
    '题舟题库发布完成',
    `  发布 ID      ${report.bankId}`,
    `  题目         ${numberFormat.format(report.questions)}（去重移除 ${numberFormat.format(report.deduplicatedQuestions)}，答案冲突保留 ${numberFormat.format(report.answerConflictClusters)} 组，补回句首横线 ${numberFormat.format(report.repairedLeadingBlanks)}）`,
    `  文档         ${numberFormat.format(report.documents)}`,
    `  索引跳过     ${numberFormat.format(report.indexSkipped)} 个文件（告警 ${numberFormat.format(report.indexWarnings.length)} 条）`,
    `  图片引用     ${numberFormat.format(report.assetReferences)} 处`,
    `  题库附件     ${numberFormat.format(report.assets)} 个，去重后 ${numberFormat.format(report.assetFiles)} 个文件，${formatBytes(report.assetBytes)}`,
    `  本次复制     ${numberFormat.format(report.copied)} 个文件，清理旧附件 ${numberFormat.format(report.prunedAssets)} 个`,
    `  站外图片     ${numberFormat.format(report.externalReferences)} 处（不复制）`,
    `  被拒引用     ${numberFormat.format(report.rejectedReferences)} 处（越出题库或格式非法）`,
    `  缺失附件     ${numberFormat.format(report.missingAssets)} 个`,
    `  未收录附件   ${numberFormat.format(report.skippedAssets)} 个（类型、大小或符号链接原因）`,
    `  输出目录     ${report.outDir}`,
    `  耗时         ${(report.durationMs / 1000).toFixed(1)} 秒`
  ]
  const detail = [
    ...report.rejectedReferenceSamples,
    ...report.missingAssetSamples,
    ...report.skippedAssetSamples
  ]
  if (detail.length > 0) {
    lines.push('  附件问题样例（完整列表见 build-report.json）：')
    for (const item of detail.slice(0, 8)) lines.push(`    - ${item}`)
  }
  return lines.join('\n')
}

const USAGE = [
  '题舟题库发布：把现有 Markdown 知识库构建成服务端只读题库',
  '',
  '用法：npm run server:build-bank -- --vault <Markdown 题库目录> [--out <输出目录>] [--id <发布 ID>]',
  '',
  '  --vault <目录>   现有 Markdown 知识库根目录（必填）',
  `  --out <目录>     输出目录，默认 ${DEFAULT_BANK_DIR}`,
  '  --id <发布 ID>   题库发布 ID；默认沿用上一次构建的 ID（首次由题库目录名派生）',
  '  --help           显示本说明'
].join('\n')

/** 命令行入口：返回进程退出码（0 成功，1 失败） */
export async function runBuildBankCli(
  argv: readonly string[],
  io: {
    log: (line: string) => void
    error: (line: string) => void
  } = { log: (line) => console.log(line), error: (line) => console.error(line) }
): Promise<number> {
  try {
    const flags = parseCliFlags(argv, {
      vault: 'string',
      out: 'string',
      id: 'string',
      help: 'boolean'
    })
    if (flags.help) {
      io.log(USAGE)
      return 0
    }
    const vaultPath = flagString(flags, 'vault')
    if (!vaultPath) throw new CliUsageError(`缺少 --vault <Markdown 题库目录>\n\n${USAGE}`)
    const report = buildBank({
      vaultPath,
      outDir: flagString(flags, 'out') ?? DEFAULT_BANK_DIR,
      bankId: flagString(flags, 'id'),
      log: (line) => io.log(line)
    })
    io.log(formatBuildReport(report))
    return 0
  } catch (error) {
    io.error(
      `题库发布失败：${error instanceof Error ? error.message : String(error)}${
        process.env.TIZHOU_DEBUG && error instanceof Error && error.stack ? `\n${error.stack}` : ''
      }`
    )
    return 1
  }
}

// 仅当作为脚本直接执行时启动（打包后为 dist-server/build-bank.js）；被测试或服务端导入时不产生副作用
if (isDirectExecution(import.meta.url)) {
  void runBuildBankCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code
    },
    (error: unknown) => {
      console.error(error instanceof Error ? (error.stack ?? error.message) : String(error))
      process.exitCode = 1
    }
  )
}
