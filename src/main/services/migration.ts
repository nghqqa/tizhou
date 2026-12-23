// 跨机迁移：导出 = 学习数据库(安全备份副本) + 全部用户知识库目录 + 清单；
// 导入 = 知识库拷贝到新位置、在数据库副本上重映射 vault 路径哈希，落盘 pending-import.db，
// 由应用下次启动时在打开数据库前完成换库（Windows 下运行中的 sqlite 文件不可覆盖）。
// 安全边界：清单来自外部文件，按不可信输入处理——名称必须是单一目录名（禁分隔符/
// 绝对路径/.. /空/重复/保留名）、数量有上限、数据库须通过完整性检查、任何失败
// 都不留下半成品 staged 文件、不触碰当前正在使用的数据库。
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { copyDirectorySafe, isWithin } from '../utils/common'
import type { DatabaseService } from './database'

export interface MigrationManifest {
  app: string
  version: number
  exportedAt: string
  vaults: Array<{ name: string; path: string }>
}

export const MIGRATION_APP_ID = 'tizhou'
/** 单个迁移包允许的知识库数量上限（防御异常/恶意清单） */
export const MAX_IMPORT_VAULTS = 64
/** Windows 保留设备名，禁止作为知识库目录名 */
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i

export function vaultIdForPath(path: string): string {
  return `vault-${createHash('sha256').update(String(path).toLowerCase()).digest('hex').slice(0, 20)}`
}

/** 知识库名称严格校验：必须是可安全拼进路径的单一目录名。返回去掉首尾空白的名称。 */
export function validateVaultName(rawName: unknown): string {
  if (typeof rawName !== 'string') throw new Error('清单中存在无效的知识库名称（非字符串）')
  const name = rawName.trim()
  if (name.length === 0) throw new Error('清单中存在空的知识库名称')
  if (name.length > 128) throw new Error(`知识库名称过长（超过 128 字符）：${name.slice(0, 32)}…`)
  if (name.includes('\0')) throw new Error('知识库名称包含非法字符')
  if (name === '.' || name === '..') throw new Error('知识库名称不能是「.」或「..」')
  if (/[/\\]/.test(name)) throw new Error(`知识库名称不能包含路径分隔符：${name}`)
  if (/^[a-zA-Z]:/.test(name) || name.startsWith('\\\\'))
    throw new Error(`知识库名称不能是绝对路径：${name}`)
  if (WINDOWS_RESERVED.test(name)) throw new Error(`知识库名称是 Windows 保留设备名：${name}`)
  return name
}

/** 被迁移知识库的题目引用重映射规则：题号 id 前缀与题库根目录路径 */
interface QuestionRefContext {
  /** 旧题库 id 候选（路径哈希与登记表里的实际 id），均已排除与新 id 相同者 */
  readonly oldIds: readonly string[]
  readonly newId: string
  /**
   * 与 questions / documents 表同一条规则：位于旧题库根目录下的路径改写为新题库下的同一相对位置；
   * 不在旧根目录下返回 undefined（保持原值）
   */
  readonly rewriteFilePath: (rawPath: string) => string | undefined
}

type JsonObject = Record<string, unknown>

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 迁移包数据库按不可信输入处理：不是合法 JSON 文本时返回 undefined，调用方保持原值 */
function parseJsonColumn(value: unknown): unknown {
  if (typeof value !== 'string') return undefined
  try {
    return JSON.parse(value) as unknown
  } catch {
    return undefined
  }
}

/** 题目与文档 id 形如 `<vaultId>:<suffix>`：仅当以旧题库 id 前缀开头才改写，返回 undefined 表示不属于被迁移题库 */
function remapQuestionId(value: unknown, context: QuestionRefContext): string | undefined {
  if (typeof value !== 'string') return undefined
  for (const oldId of context.oldIds) {
    const oldPrefix = `${oldId}:`
    if (value.startsWith(oldPrefix)) return `${context.newId}:${value.slice(oldPrefix.length)}`
  }
  return undefined
}

/** 以题目 id 为元素的数组：question_ids_json / uncertain_ids_json / questionIds / uncertainIds */
function remapQuestionIdList(parsed: unknown, context: QuestionRefContext): unknown[] | undefined {
  if (!Array.isArray(parsed)) return undefined
  let changed = false
  const result = parsed.map((item) => {
    const next = remapQuestionId(item, context)
    if (next === undefined) return item
    changed = true
    return next
  })
  return changed ? result : undefined
}

/**
 * 键为题目 id 的映射：question_snapshots_json / questionSnapshots / answers_json。
 * 键按旧前缀改写并保持原有顺序；值交给 remapValue 处理（返回 undefined 表示保持原值）。
 */
function remapQuestionIdMap(
  parsed: unknown,
  context: QuestionRefContext,
  remapValue: (value: unknown, keyRemapped: boolean) => unknown
): JsonObject | undefined {
  if (!isJsonObject(parsed)) return undefined
  let changed = false
  const entries = Object.entries(parsed).map(([key, value]): [string, unknown] => {
    const nextKey = remapQuestionId(key, context)
    const nextValue = remapValue(value, nextKey !== undefined)
    if (nextKey !== undefined || nextValue !== undefined) changed = true
    return [nextKey ?? key, nextValue ?? value]
  })
  return changed ? Object.fromEntries(entries) : undefined
}

/**
 * 单个题目快照（Question 形状）。keyRemapped 表示快照所在映射的键已按旧前缀改写。
 * 只有键、id 或 vaultId 命中旧题库，才能确认快照属于被迁移题库，这时才改写 filePath；返回 undefined 表示无需改动。
 */
function remapQuestionSnapshot(
  snapshot: JsonObject,
  keyRemapped: boolean,
  context: QuestionRefContext
): JsonObject | undefined {
  const nextId = remapQuestionId(snapshot.id, context)
  const nextVaultId =
    typeof snapshot.vaultId === 'string' && context.oldIds.includes(snapshot.vaultId)
      ? context.newId
      : undefined
  if (!keyRemapped && nextId === undefined && nextVaultId === undefined) return undefined
  const next: JsonObject = { ...snapshot }
  if (nextId !== undefined) next.id = nextId
  if (nextVaultId !== undefined) next.vaultId = nextVaultId
  if (typeof next.filePath === 'string') {
    const filePath = context.rewriteFilePath(next.filePath)
    if (filePath !== undefined) next.filePath = filePath
  }
  return next
}

const remapSnapshotMap = (parsed: unknown, context: QuestionRefContext): JsonObject | undefined =>
  remapQuestionIdMap(parsed, context, (value, keyRemapped) =>
    isJsonObject(value) ? remapQuestionSnapshot(value, keyRemapped, context) : undefined
  )

/** answers_json 的单条作答（ExamAnswer 形状）：只有 questionId 是题目引用 */
const remapAnswerMap = (parsed: unknown, context: QuestionRefContext): JsonObject | undefined =>
  remapQuestionIdMap(parsed, context, (value) => {
    if (!isJsonObject(value)) return undefined
    const nextQuestionId = remapQuestionId(value.questionId, context)
    return nextQuestionId === undefined ? undefined : { ...value, questionId: nextQuestionId }
  })

/** learning_sessions.metadata_json（PracticeSession 形状）：只改三个题目引用键，会话自身的 id 等字段不动 */
const remapSessionMetadata = (
  parsed: unknown,
  context: QuestionRefContext
): JsonObject | undefined => {
  if (!isJsonObject(parsed)) return undefined
  const questionIds = remapQuestionIdList(parsed.questionIds, context)
  const questionSnapshots = remapSnapshotMap(parsed.questionSnapshots, context)
  const uncertainIds = remapQuestionIdList(parsed.uncertainIds, context)
  if (questionIds === undefined && questionSnapshots === undefined && uncertainIds === undefined)
    return undefined
  return {
    ...parsed,
    ...(questionIds === undefined ? {} : { questionIds }),
    ...(questionSnapshots === undefined ? {} : { questionSnapshots }),
    ...(uncertainIds === undefined ? {} : { uncertainIds })
  }
}

/** attempts.question_snapshot_json：单个题目快照对象 */
const remapAttemptSnapshot = (
  parsed: unknown,
  context: QuestionRefContext
): JsonObject | undefined =>
  isJsonObject(parsed) ? remapQuestionSnapshot(parsed, false, context) : undefined

/** 以 JSON 内嵌方式保存题目引用的列 → 该列的改写函数（入参为已解析的 JSON，返回 undefined 表示保持原值） */
const EMBEDDED_QUESTION_REF_COLUMNS: ReadonlyArray<{
  readonly table: string
  readonly columns: ReadonlyArray<{
    readonly name: string
    readonly remap: (parsed: unknown, context: QuestionRefContext) => unknown
  }>
}> = [
  {
    table: 'exam_sessions',
    columns: [
      { name: 'question_ids_json', remap: remapQuestionIdList },
      { name: 'question_snapshots_json', remap: remapSnapshotMap },
      { name: 'answers_json', remap: remapAnswerMap },
      { name: 'uncertain_ids_json', remap: remapQuestionIdList }
    ]
  },
  { table: 'learning_sessions', columns: [{ name: 'metadata_json', remap: remapSessionMetadata }] },
  {
    table: 'attempts',
    columns: [{ name: 'question_snapshot_json', remap: remapAttemptSnapshot }]
  }
]

/** JSON 列按 rowid 分批读取的行数：模考与训练会话的快照体积大，不整表载入内存（导出仅供测试构造多批数据） */
export const EMBEDDED_REF_BATCH_ROWS = 200

/**
 * 重映射以 JSON 内嵌方式保存的题目引用（模考、训练会话、作答快照），与列重映射同事务、同新旧 id 映射。
 * 每列独立处理：解析失败、形状不符或未命中旧题库前缀的列保持原值，只有确实改写过的列才回写；
 * 表或列不存在（旧版本迁移包）时跳过。
 */
function remapEmbeddedQuestionReferences(
  db: DatabaseSync,
  columnsOf: (table: string) => Set<string>,
  contexts: ReadonlyArray<QuestionRefContext>
): void {
  if (contexts.length === 0) return
  const oldIdCandidates = contexts.flatMap(({ oldIds }) => oldIds)
  for (const { table, columns } of EMBEDDED_QUESTION_REF_COLUMNS) {
    const present = columns.filter(({ name }) => columnsOf(table).has(name))
    if (present.length === 0) continue
    const columnList = present.map(({ name }) => name).join(', ')
    const select = db.prepare(
      `SELECT rowid AS __rowid, ${columnList} FROM ${table}` +
        ` WHERE rowid > ? ORDER BY rowid LIMIT ${EMBEDDED_REF_BATCH_ROWS}`
    )
    // 只回写被改写的列，未改写的列（含 NULL 等非文本值）不重新写入
    const updates = new Map(
      present.map(({ name }) => [
        name,
        db.prepare(`UPDATE ${table} SET ${name} = ? WHERE rowid = ?`)
      ])
    )
    let lastRowId = 0
    let rows: Array<{ __rowid: number | bigint } & Record<string, unknown>>
    do {
      rows = select.all(lastRowId) as typeof rows
      for (const row of rows) {
        lastRowId = Number(row.__rowid)
        const rewritten = new Map<string, string>()
        for (const { name, remap } of present) {
          const original = row[name]
          // 快速跳过完全不含旧题库 id 的列，免去 JSON 解析
          if (typeof original !== 'string') continue
          if (!oldIdCandidates.some((oldId) => original.includes(oldId))) continue
          let parsed = parseJsonColumn(original)
          if (parsed === undefined) continue
          let changed = false
          for (const context of contexts) {
            const next = remap(parsed, context)
            if (next === undefined) continue
            parsed = next
            changed = true
          }
          if (changed) rewritten.set(name, JSON.stringify(parsed))
        }
        for (const [name, text] of rewritten) updates.get(name)?.run(text, lastRowId)
      }
    } while (rows.length === EMBEDDED_REF_BATCH_ROWS)
  }
}

export class MigrationService {
  constructor(
    private readonly database: DatabaseService,
    private readonly dataDirectory: string
  ) {}

  exportTo(targetPath: string): { message: string } {
    const vaults = this.database.listVaults().filter((vault) => !vault.isBuiltin && !vault.readOnly)
    const root = resolve(targetPath)
    if (!existsSync(root)) mkdirSync(root, { recursive: true })
    // 同名知识库（不同父目录下的同名目录）会在导出时互相覆盖——拒绝而不是丢数据
    const seen = new Set<string>()
    for (const vault of vaults) {
      const name = basename(vault.path)
      if (seen.has(name))
        throw new Error(`存在同名知识库「${name}」，无法导出（请先在库管理中改名）`)
      seen.add(name)
    }
    mkdirSync(join(root, 'vaults'), { recursive: true })
    // createBackup 先做 WAL 全量检查点再拷贝，保证副本完整
    const backup = this.database.createBackup('manual')
    copyFileSync(backup.path, join(root, 'workbench.sqlite'))
    for (const vault of vaults)
      copyDirectorySafe(vault.path, join(root, 'vaults', basename(vault.path)), {
        skipSymlinks: true
      })
    const manifest: MigrationManifest = {
      app: MIGRATION_APP_ID,
      version: 1,
      exportedAt: new Date().toISOString(),
      vaults: vaults.map((vault) => ({ name: basename(vault.path), path: vault.path }))
    }
    writeFileSync(join(root, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
    return {
      message: `迁移包已导出到 ${root}：${vaults.length} 个知识库与全部学习数据。API Key 经系统加密保存，需在新机器重新填写。`
    }
  }

  importFrom(
    sourcePath: string,
    vaultTargetPath: string
  ): { restartRequired: true; message: string } {
    // 阶段 1：清单解析与结构校验（全部在触碰任何数据之前完成）
    const root = resolve(sourcePath)
    const manifest = this.readAndValidateManifest(root)
    const vaultRoot = resolve(vaultTargetPath)

    // 阶段 2：路径安全校验（源目录真实存在、防符号链接逃逸、目标目录冲突）
    const realRoot = realpathSync(root)
    const stagedSource = join(root, 'workbench.sqlite')
    if (!existsSync(stagedSource) || lstatSync(stagedSource).isSymbolicLink())
      throw new Error('迁移包缺少有效数据库文件 workbench.sqlite')
    if (!isWithin(realRoot, realpathSync(stagedSource)))
      throw new Error('迁移包数据库存在符号链接逃逸，已拒绝导入')

    const packageVaultsDir = join(root, 'vaults')
    let realPackageVaultsDir = realRoot
    if (manifest.vaults.length > 0) {
      if (!existsSync(packageVaultsDir) || lstatSync(packageVaultsDir).isSymbolicLink())
        throw new Error('迁移包缺少有效的 vaults 目录')
      realPackageVaultsDir = realpathSync(packageVaultsDir)
      if (!isWithin(realRoot, realPackageVaultsDir))
        throw new Error('迁移包 vaults 目录存在符号链接逃逸，已拒绝导入')
    }

    for (const vault of manifest.vaults) {
      const source = join(packageVaultsDir, vault.name)
      const stat = existsSync(source) ? lstatSync(source) : undefined
      if (!stat || !stat.isDirectory()) {
        if (stat?.isSymbolicLink())
          throw new Error(`知识库目录「${vault.name}」存在符号链接逃逸，已拒绝导入`)
        throw new Error(`迁移包缺少知识库目录：${vault.name}`)
      }
      if (stat.isSymbolicLink())
        throw new Error(`知识库目录「${vault.name}」存在符号链接逃逸，已拒绝导入`)
      // 符号链接逃逸：目录真实位置必须在迁移包 vaults 目录下
      const realSource = realpathSync(source)
      if (!isWithin(realPackageVaultsDir, realSource))
        throw new Error(`知识库目录「${vault.name}」存在符号链接逃逸，已拒绝导入`)
      const target = join(vaultRoot, vault.name)
      if (existsSync(target))
        throw new Error(`目标目录已存在，无法导入：${target}（请选择空目录或先清理）`)
    }

    // 阶段 3：数据库完整性（复制后在副本上做 integrity_check，不触碰当前数据库）
    const staged = join(this.dataDirectory, 'pending-import.db')
    copyFileSync(stagedSource, staged)
    let db: DatabaseSync | undefined
    try {
      db = new DatabaseSync(staged)
      const integrity = db.prepare('PRAGMA integrity_check').get() as
        { integrity_check?: string } | undefined
      if (!integrity || integrity.integrity_check !== 'ok')
        throw new Error('迁移包中的数据库文件已损坏（完整性检查未通过）')

      // 阶段 4：校验核心表并探测可选表/列，安全重映射 vault_id、题/文档 ID 前缀与 file_path
      const existingTables = new Set(
        (
          db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{
            name: string
          }>
        ).map((row) => row.name)
      )
      for (const requiredTable of ['vault_registry', 'questions', 'documents', 'vault_snapshots']) {
        if (!existingTables.has(requiredTable)) {
          throw new Error(`迁移包数据库缺少核心表：${requiredTable}`)
        }
      }
      const columnsOf = (table: string): Set<string> => {
        if (!existingTables.has(table)) return new Set()
        const rows = db!.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
        return new Set(rows.map((row) => row.name))
      }

      db.exec('PRAGMA foreign_keys = OFF')
      db.exec('BEGIN')
      // 各被迁移知识库的题目引用重映射规则，库表重映射后在同一事务内套用到 JSON 内嵌引用
      const questionRefContexts: QuestionRefContext[] = []
      try {
        // 阶段 A：先将所有发生变更的旧 ID/前缀改为唯一临时前缀，彻底避免多库互换 ID 时互相覆盖串改
        const stagedRenames: Array<{
          vault: (typeof manifest.vaults)[number]
          newPath: string
          newId: string
          oldIds: Array<{ oldId: string; tempId: string }>
        }> = []
        let remapSeq = 0
        for (const vault of manifest.vaults) {
          const newPath = join(vaultRoot, vault.name)
          const oldId = vaultIdForPath(vault.path)
          const newId = vaultIdForPath(newPath)
          const oldIdSet = new Set<string>([oldId])
          const matchedRows = db
            .prepare('SELECT id FROM vault_registry WHERE id=? OR path=? OR lower(path)=lower(?)')
            .all(oldId, vault.path, vault.path) as Array<{ id: string }>
          for (const row of matchedRows) {
            if (row.id) oldIdSet.add(String(row.id))
          }
          const remapEntries: Array<{ oldId: string; tempId: string }> = []
          for (const candidateOldId of oldIdSet) {
            if (candidateOldId !== newId) {
              remapSeq += 1
              const tempId = `__mig_tmp_${remapSeq}_${newId}`
              remapEntries.push({ oldId: candidateOldId, tempId })
            }
          }
          stagedRenames.push({ vault, newPath, newId, oldIds: remapEntries })
        }

        const remapPrefixAcrossTables = (fromId: string, toId: string): void => {
          for (const table of ['questions', 'documents', 'vault_snapshots']) {
            db!.prepare(`UPDATE ${table} SET vault_id=? WHERE vault_id=?`).run(toId, fromId)
          }
          const fromPrefix = `${fromId}:`
          const toPrefix = `${toId}:`
          for (const [table, column] of [
            ['questions', 'id'],
            ['documents', 'id'],
            ['attempts', 'question_id'],
            ['wrong_questions', 'question_id'],
            ['review_tasks', 'question_id'],
            ['favorites', 'question_id'],
            ['user_notes', 'question_id'],
            ['constructed_drafts', 'prompt_id'],
            ['constructed_attempts', 'prompt_id'],
            ['ai_conversations', 'question_id'],
            ['study_snippets', 'source_doc_id'],
            ['ai_training_attempts', 'source_question_id']
          ] as const) {
            if (!columnsOf(table).has(column)) continue
            db!
              .prepare(
                `UPDATE ${table} SET ${column} = ? || substr(${column}, ?) WHERE substr(${column}, 1, ?) = ?`
              )
              .run(toPrefix, fromPrefix.length + 1, fromPrefix.length, fromPrefix)
          }
        }

        // 先把所有旧 ID 落到唯一临时 ID
        for (const item of stagedRenames) {
          for (const { oldId, tempId } of item.oldIds) {
            db.prepare('UPDATE vault_registry SET id=? WHERE id=?').run(tempId, oldId)
            remapPrefixAcrossTables(oldId, tempId)
          }
        }
        // 阶段 B：再将临时 ID 一次性映射为最终目标 ID 与新路径
        for (const item of stagedRenames) {
          const { vault, newPath, newId, oldIds } = item
          for (const { tempId } of oldIds) {
            db.prepare('UPDATE vault_registry SET id=?, path=? WHERE id=?').run(
              newId,
              newPath,
              tempId
            )
            remapPrefixAcrossTables(tempId, newId)
          }
          if (oldIds.length === 0) {
            db.prepare(
              'UPDATE vault_registry SET id=?, path=? WHERE id=? OR path=? OR lower(path)=lower(?)'
            ).run(newId, newPath, newId, vault.path, vault.path)
          }
          const oldIdsSet = new Set<string>([
            vaultIdForPath(vault.path),
            ...oldIds.map((entry) => entry.oldId)
          ])
          const oldBase = vault.path.replace(/[/\\]+$/, '')
          const oldBaseLower = oldBase.toLowerCase()
          // 题库根目录下的绝对路径改写为新题库下的同一相对位置（大小写与分隔符不敏感）；
          // 不在旧根目录下返回 undefined（保持原值）。questions / documents 表与 JSON 内嵌快照共用这条规则
          const rewriteFilePath = (rawPath: string): string | undefined => {
            const fpLower = rawPath.toLowerCase()
            if (
              fpLower === oldBaseLower ||
              fpLower.startsWith(`${oldBaseLower}/`) ||
              fpLower.startsWith(`${oldBaseLower}\\`)
            ) {
              const suffix = rawPath.slice(oldBase.length).replace(/^[/\\]+/, '')
              return suffix ? join(newPath, suffix) : newPath
            }
            return undefined
          }
          for (const table of ['questions', 'documents'] as const) {
            if (!columnsOf(table).has('file_path')) continue
            const rows = db
              .prepare(
                `SELECT id, file_path FROM ${table} WHERE vault_id = ? AND file_path IS NOT NULL`
              )
              .all(newId) as Array<{ id: string; file_path: string }>
            const updateFilePath = db.prepare(`UPDATE ${table} SET file_path = ? WHERE id = ?`)
            for (const row of rows) {
              const rewritten = rewriteFilePath(String(row.file_path))
              if (rewritten !== undefined) updateFilePath.run(rewritten, row.id)
            }
          }
          const oldIdsForCtx = oldIdsSet
          void oldIdsForCtx

          const staleOldIds = [...oldIdsSet].filter((candidate) => candidate !== newId)
          if (staleOldIds.length > 0)
            questionRefContexts.push({ oldIds: staleOldIds, newId, rewriteFilePath })
        }
        remapEmbeddedQuestionReferences(db, columnsOf, questionRefContexts)
        db.exec('COMMIT')
      } catch (transactionError) {
        try {
          db.exec('ROLLBACK')
        } catch {
          /* 忽略回滚失败 */
        }
        throw transactionError
      }
      db.close()
      db = undefined
    } catch (error) {
      try {
        db?.close()
      } catch {
        /* 关闭失败不阻碍清理 */
      }
      // 失败不留半成品 staged 文件；当前数据库从未被触碰
      try {
        rmSync(staged, { force: true })
      } catch {
        /* 清理失败仅记录，原库仍然安全 */
      }
      throw error instanceof Error ? error : new Error('迁移数据准备失败')
    }

    // 阶段 5：拷贝知识库目录；任一步骤失败均回滚已拷贝目录与 staged 数据库
    mkdirSync(vaultRoot, { recursive: true })
    const copiedTargets: string[] = []
    try {
      for (const vault of manifest.vaults) {
        const source = join(packageVaultsDir, vault.name)
        const target = join(vaultRoot, vault.name)
        copyDirectorySafe(source, target, { errorOnExist: true, skipSymlinks: false })
        copiedTargets.push(target)
      }
    } catch (error) {
      for (const target of copiedTargets) {
        try {
          rmSync(target, { recursive: true, force: true })
        } catch {
          /* ignore */
        }
      }
      try {
        rmSync(staged, { force: true })
      } catch {
        /* ignore */
      }
      throw error instanceof Error ? error : new Error('迁移知识库目录复制失败')
    }
    return {
      restartRequired: true,
      message: '迁移数据已就绪（知识库已拷贝、路径已重映射），应用将自动重启完成导入。'
    }
  }

  private readAndValidateManifest(root: string): {
    app: string
    version: number
    vaults: Array<{ name: string; path: string }>
  } {
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'))
    } catch {
      throw new Error('所选目录不是本应用的迁移包（manifest.json 缺失或损坏）')
    }
    if (!parsed || typeof parsed !== 'object')
      throw new Error('所选目录不是本应用的迁移包（缺少或无效的 manifest.json）')
    const manifest = parsed as Partial<MigrationManifest>
    if (manifest.app !== MIGRATION_APP_ID)
      throw new Error('所选目录不是本应用的迁移包（缺少或无效的 manifest.json）')
    if (manifest.version !== 1) throw new Error(`迁移包版本不受支持：${String(manifest.version)}`)
    if (!Array.isArray(manifest.vaults)) throw new Error('迁移包清单缺少知识库列表')
    if (manifest.vaults.length > MAX_IMPORT_VAULTS)
      throw new Error(`迁移包含有的知识库数量超过上限（${MAX_IMPORT_VAULTS}）`)
    const seen = new Set<string>()
    const vaults = manifest.vaults.map((vault) => {
      if (!vault || typeof vault !== 'object') throw new Error('迁移包清单含有无效的知识库条目')
      const name = validateVaultName(vault.name)
      if (seen.has(name)) throw new Error(`迁移包存在重复的知识库名称：${name}`)
      seen.add(name)
      if (typeof vault.path !== 'string' || vault.path.trim().length === 0)
        throw new Error(`迁移包清单缺少知识库「${name}」的原始路径`)
      return { name, path: vault.path }
    })
    return { app: MIGRATION_APP_ID, version: 1, vaults }
  }
}
