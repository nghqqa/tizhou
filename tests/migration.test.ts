// 跨机迁移导入安全：清单校验、路径穿越/符号链接逃逸拒绝、损坏数据库拒绝、
// 失败不留半成品、合法包正常导入
import { DatabaseSync, type DatabaseSync as DatabaseSyncType } from 'node:sqlite'
import {
  mkdirSync,
  mkdtempSync,
  existsSync,
  rmdirSync,
  rmSync,
  writeFileSync,
  symlinkSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  EMBEDDED_REF_BATCH_ROWS,
  MigrationService,
  vaultIdForPath,
  type MigrationManifest
} from '../src/main/services/migration'
import type { DatabaseService } from '../src/main/services/database'

const directories: string[] = []
function temporaryDirectory(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  directories.push(dir)
  return dir
}

function createWorkbenchDb(path: string, vaults: Array<{ name: string; path: string }>): void {
  const db: DatabaseSyncType = new DatabaseSync(path)
  db.exec(`
    CREATE TABLE vault_registry (id TEXT PRIMARY KEY, path TEXT NOT NULL);
    CREATE TABLE questions (id TEXT PRIMARY KEY, vault_id TEXT NOT NULL);
    CREATE TABLE documents (id TEXT PRIMARY KEY, vault_id TEXT NOT NULL);
    CREATE TABLE vault_snapshots (id TEXT PRIMARY KEY, vault_id TEXT NOT NULL);
  `)
  const insert = db.prepare('INSERT INTO vault_registry (id, path) VALUES (?, ?)')
  for (const vault of vaults) insert.run(vaultIdForPath(vault.path), vault.path)
  db.close()
}

function writePackage(
  root: string,
  manifest: Partial<MigrationManifest> | undefined,
  options: { dbContent?: string; vaultDirs?: string[]; skipDb?: boolean } = {}
): void {
  mkdirSync(join(root, 'vaults'), { recursive: true })
  if (!options.skipDb)
    writeFileSync(
      join(root, 'workbench.sqlite'),
      options.dbContent ?? 'placeholder-replaced-by-test',
      'utf8'
    )
  if (manifest !== undefined)
    writeFileSync(join(root, 'manifest.json'), JSON.stringify(manifest, null, 1), 'utf8')
  for (const dir of options.vaultDirs ?? [])
    mkdirSync(join(root, 'vaults', dir), { recursive: true })
}

function validManifest(overrides?: { names?: string[]; version?: number }): MigrationManifest {
  const names = overrides?.names ?? ['甲库']
  return {
    app: 'tizhou',
    version: overrides?.version ?? 1,
    exportedAt: '2026-09-02T00:00:00.000Z',
    vaults: names.map((name) => ({ name, path: `C:/源库/${name}` }))
  }
}

const T0 = '2026-09-02T00:00:00.000Z'
const INSERT_EXAM = `INSERT INTO exam_sessions(
  id, title, subject, started_at, updated_at, finished_at, duration_minutes,
  question_ids_json, question_snapshots_json, answers_json, status, uncertain_ids_json
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
const INSERT_SESSION = `INSERT INTO learning_sessions(
  id, kind, started_at, ended_at, duration_seconds, metadata_json
) VALUES (?, ?, ?, ?, ?, ?)`
const INSERT_ATTEMPT =
  'INSERT INTO attempts(id, question_id, question_snapshot_json) VALUES (?, ?, ?)'

/** 内嵌题目引用重映射测试共用：甲库被迁移，乙库只在登记表与学习记录里被引用、不在迁移包清单中 */
interface StudyPackage {
  pkg: string
  targetRoot: string
  oldVaultPath: string
  /** 甲库在迁移包登记表里的 id（默认即路径哈希，可指定为与路径哈希不一致的历史 id） */
  registryId: string
  newVaultId: string
  newVaultPath: string
  otherVaultId: string
  otherVaultPath: string
}

/** 与 mapQuestion 落库形状一致的题目快照；vaultId 字段按规格一并覆盖 */
interface SnapshotFixture {
  id: string
  vaultId: string
  filePath: string
  [key: string]: unknown
}

function snapshot(vaultId: string, key: string, filePath: string): SnapshotFixture {
  return {
    id: `${vaultId}:${key}`,
    vaultId,
    subject: 'xingce',
    category: '资料分析',
    type: 'single',
    stem: `题干 ${key}`,
    options: [{ key: 'A', text: '1' }],
    answer: ['A'],
    explanation: `解析 ${key}`,
    difficulty: 3,
    source: '真题',
    tags: [],
    filePath,
    contentHash: `hash-${key}`
  }
}

/** 搭建带学习记录三张表（列定义与 migrations.ts 一致）的迁移包，返回各 id 与 populate 的返回值 */
function createStudyPackage<T>(
  workspace: string,
  populate: (db: DatabaseSyncType, ids: StudyPackage) => T,
  options: { registryId?: string } = {}
): StudyPackage & { fixtures: T } {
  const oldVaultPath = join(workspace, 'old-machine', '甲库')
  const otherVaultPath = join(workspace, 'old-machine', '乙库')
  const newVaultPath = join(workspace, 'target-study', '甲库')
  const ids: StudyPackage = {
    pkg: join(workspace, 'pkg-study'),
    targetRoot: join(workspace, 'target-study'),
    oldVaultPath,
    registryId: options.registryId ?? vaultIdForPath(oldVaultPath),
    newVaultId: vaultIdForPath(newVaultPath),
    newVaultPath,
    otherVaultId: vaultIdForPath(otherVaultPath),
    otherVaultPath
  }
  mkdirSync(join(ids.pkg, 'vaults', '甲库', '题库'), { recursive: true })
  writeFileSync(join(ids.pkg, 'vaults', '甲库', '题库', 'q1.md'), '# 测试题', 'utf8')
  writeFileSync(
    join(ids.pkg, 'manifest.json'),
    JSON.stringify({
      app: 'tizhou',
      version: 1,
      exportedAt: T0,
      vaults: [{ name: '甲库', path: oldVaultPath }]
    }),
    'utf8'
  )
  const db: DatabaseSyncType = new DatabaseSync(join(ids.pkg, 'workbench.sqlite'))
  db.exec(`
    CREATE TABLE vault_registry (id TEXT PRIMARY KEY, name TEXT, path TEXT NOT NULL);
    CREATE TABLE questions (id TEXT PRIMARY KEY, vault_id TEXT NOT NULL, file_path TEXT);
    CREATE TABLE documents (id TEXT PRIMARY KEY, vault_id TEXT NOT NULL, file_path TEXT);
    CREATE TABLE vault_snapshots (id TEXT PRIMARY KEY, vault_id TEXT NOT NULL);
    CREATE TABLE attempts (id TEXT PRIMARY KEY, question_id TEXT NOT NULL, question_snapshot_json TEXT NOT NULL);
    CREATE TABLE learning_sessions (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      started_at TEXT NOT NULL,
      ended_at TEXT,
      duration_seconds INTEGER NOT NULL DEFAULT 0,
      metadata_json TEXT NOT NULL DEFAULT '{}'
    );
    CREATE TABLE exam_sessions (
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
      correct_count INTEGER,
      uncertain_ids_json TEXT NOT NULL DEFAULT '[]'
    );
  `)
  const insertVault = db.prepare('INSERT INTO vault_registry(id, name, path) VALUES (?, ?, ?)')
  insertVault.run(ids.registryId, '甲库', oldVaultPath)
  insertVault.run(ids.otherVaultId, '乙库', otherVaultPath)
  const fixtures = populate(db, ids)
  db.close()
  return { ...ids, fixtures }
}

/** 读取导入落盘的 staged 数据库（副本，不触碰用户真实数据库） */
function readStaged(
  dataDirectory: string,
  sql: string,
  ...params: Array<string | number>
): Array<Record<string, unknown>> {
  const db: DatabaseSyncType = new DatabaseSync(join(dataDirectory, 'pending-import.db'))
  try {
    return db.prepare(sql).all(...params) as Array<Record<string, unknown>>
  } finally {
    db.close()
  }
}

/** 解构查询结果时的兜底：缺行直接判测试失败，同时满足 noUncheckedIndexedAccess */
function missing(label: string): never {
  throw new Error(`导入后的数据库缺少记录：${label}`)
}

function parseJsonColumn<T>(row: Record<string, unknown>, column: string): T {
  return JSON.parse(String(row[column])) as T
}

describe('跨机迁移导入安全', () => {
  let workspace: string
  let dataDirectory: string
  let service: MigrationService

  beforeEach(() => {
    workspace = temporaryDirectory('tizhou-migration-ws-')
    dataDirectory = temporaryDirectory('tizhou-migration-data-')
    service = new MigrationService({} as DatabaseService, dataDirectory)
  })

  afterEach(() => {
    // junction/符号链接在 Windows 上可能无法递归删除——清理失败不判测试失败
    for (const dir of directories.splice(0)) {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {
        /* 临时目录留给系统清理 */
      }
    }
  })

  it('合法迁移包：知识库拷贝 + 路径重映射，staged 文件就绪', () => {
    const pkg = join(workspace, 'pkg')
    const manifest = validManifest()
    writePackage(pkg, manifest, { skipDb: true, vaultDirs: ['甲库'] })
    createWorkbenchDb(join(pkg, 'workbench.sqlite'), manifest.vaults)

    const result = service.importFrom(pkg, join(workspace, 'target'))
    expect(result.restartRequired).toBe(true)
    const staged = join(dataDirectory, 'pending-import.db')
    expect(existsSync(staged)).toBe(true)
    const db = new DatabaseSync(staged)
    const row = db.prepare('SELECT id, path FROM vault_registry').get() as {
      id: string
      path: string
    }
    db.close()
    const expectedPath = join(join(workspace, 'target'), '甲库')
    expect(row.path).toBe(expectedPath)
    expect(row.id).toBe(vaultIdForPath(expectedPath))
  })

  it('「../outside」路径穿越被拒绝', () => {
    const pkg = join(workspace, 'pkg-traversal')
    writePackage(pkg, validManifest({ names: ['../outside'] }), {
      vaultDirs: ['../outside'].map(() => 'dummy')
    })
    expect(() => service.importFrom(pkg, join(workspace, 't1'))).toThrow(/路径分隔符/)
  })

  it('「C:\\outside」绝对路径被拒绝', () => {
    const pkg = join(workspace, 'pkg-absolute')
    writePackage(pkg, validManifest({ names: ['C:\\outside'] }), { vaultDirs: ['dummy'] })
    expect(() => service.importFrom(pkg, join(workspace, 't2'))).toThrow(/绝对路径|路径分隔符/)
  })

  it('「foo/bar」子目录名称被拒绝', () => {
    const pkg = join(workspace, 'pkg-sub')
    writePackage(pkg, validManifest({ names: ['foo/bar'] }), { vaultDirs: ['dummy'] })
    expect(() => service.importFrom(pkg, join(workspace, 't3'))).toThrow(/路径分隔符/)
  })

  it('重复知识库名称被拒绝', () => {
    const pkg = join(workspace, 'pkg-dup')
    writePackage(pkg, validManifest({ names: ['甲库', '甲库'] }), { vaultDirs: ['甲库'] })
    expect(() => service.importFrom(pkg, join(workspace, 't4'))).toThrow(/重复/)
  })

  it('符号链接逃逸被拒绝', () => {
    const outside = temporaryDirectory('tizhou-migration-outside-')
    const pkg = join(workspace, 'pkg-symlink')
    writePackage(pkg, validManifest({ names: ['逃逸'] }), { vaultDirs: ['dummy'] })
    rmSync(join(pkg, 'vaults', 'dummy'), { recursive: true, force: true })
    symlinkSync(outside, join(pkg, 'vaults', '逃逸'), 'junction')
    // junction 在 lstat 阶段即被判为非目录而拒绝（等效 fail-closed，不会跟随逃逸）
    expect(() => service.importFrom(pkg, join(workspace, 't5'))).toThrow(
      /符号链接逃逸|缺少知识库目录/
    )
    // 只删链接本身（rmSync 删 Windows junction 可能让 worker 硬崩溃）
    rmdirSync(join(pkg, 'vaults', '逃逸'))
  })

  it('损坏数据库被拒绝且不留半成品', () => {
    const pkg = join(workspace, 'pkg-bad-db')
    writePackage(pkg, validManifest(), {
      dbContent: 'this is definitely not a sqlite database file',
      vaultDirs: ['甲库']
    })
    expect(() => service.importFrom(pkg, join(workspace, 't6'))).toThrow()
    expect(existsSync(join(dataDirectory, 'pending-import.db'))).toBe(false)
  })

  it('重映射中途失败：staged 被清理，原始包与数据目录不被破坏', () => {
    const pkg = join(workspace, 'pkg-midfail')
    const manifest = validManifest()
    writePackage(pkg, manifest, { skipDb: true, vaultDirs: ['甲库'] })
    // 缺 questions 表 → vault_registry 重映射成功后 questions 重映射抛错（模拟中途失败）
    const db: DatabaseSyncType = new DatabaseSync(join(pkg, 'workbench.sqlite'))
    db.exec('CREATE TABLE vault_registry (id TEXT PRIMARY KEY, path TEXT NOT NULL)')
    db.close()

    expect(() => service.importFrom(pkg, join(workspace, 't7'))).toThrow()
    expect(existsSync(join(dataDirectory, 'pending-import.db'))).toBe(false)
    // 迁移包本体未被修改（仍可再次尝试）
    expect(existsSync(join(pkg, 'workbench.sqlite'))).toBe(true)
  })

  it('清单缺失/版本不受支持被拒绝', () => {
    const pkgNoManifest = join(workspace, 'pkg-nomanifest')
    writePackage(pkgNoManifest, undefined, { skipDb: true })
    expect(() => service.importFrom(pkgNoManifest, join(workspace, 't8'))).toThrow(/迁移包/)

    const pkgBadVersion = join(workspace, 'pkg-badversion')
    writePackage(pkgBadVersion, validManifest({ version: 99 }), { vaultDirs: ['甲库'] })
    expect(() => service.importFrom(pkgBadVersion, join(workspace, 't9'))).toThrow(/版本不受支持/)
  })

  it('知识库数量超过上限被拒绝', () => {
    const pkg = join(workspace, 'pkg-toomany')
    const names = Array.from({ length: 65 }, (_, index) => `库${index}`)
    writePackage(pkg, validManifest({ names }), { vaultDirs: names })
    expect(() => service.importFrom(pkg, join(workspace, 't10'))).toThrow(/上限/)
  })

  it('完整迁移导入：拷贝中文知识库目录并重映射题号前缀、路径与用户学习记录', () => {
    const pkg = join(workspace, 'pkg-full-copy')
    const targetRoot = join(workspace, 'target-vaults')
    const oldVaultPath = join(workspace, 'old-machine', '甲库')
    const oldVaultId = vaultIdForPath(oldVaultPath)
    const oldFilePath = join(oldVaultPath, '题库', 'q1.md')

    writePackage(
      pkg,
      {
        app: 'tizhou',
        version: 1,
        exportedAt: new Date().toISOString(),
        vaults: [{ name: '甲库', path: oldVaultPath }]
      },
      { skipDb: true, vaultDirs: ['甲库'] }
    )
    mkdirSync(join(pkg, 'vaults', '甲库', '题库'), { recursive: true })
    writeFileSync(join(pkg, 'vaults', '甲库', '题库', 'q1.md'), '# 测试题', 'utf8')

    const db: DatabaseSyncType = new DatabaseSync(join(pkg, 'workbench.sqlite'))
    db.exec(`
      CREATE TABLE vault_registry (id TEXT PRIMARY KEY, name TEXT, path TEXT NOT NULL);
      CREATE TABLE questions (id TEXT PRIMARY KEY, vault_id TEXT NOT NULL, file_path TEXT NOT NULL);
      CREATE TABLE documents (id TEXT PRIMARY KEY, vault_id TEXT NOT NULL, file_path TEXT NOT NULL);
      CREATE TABLE vault_snapshots (id TEXT PRIMARY KEY, vault_id TEXT NOT NULL);
      CREATE TABLE favorites (question_id TEXT PRIMARY KEY, created_at TEXT);
      CREATE TABLE user_notes (question_id TEXT PRIMARY KEY, content TEXT, updated_at TEXT);
    `)
    db.prepare('INSERT INTO vault_registry(id, name, path) VALUES (?, ?, ?)').run(
      oldVaultId,
      '甲库',
      oldVaultPath
    )
    db.prepare('INSERT INTO questions(id, vault_id, file_path) VALUES (?, ?, ?)').run(
      `${oldVaultId}:q1`,
      oldVaultId,
      oldFilePath
    )
    db.prepare('INSERT INTO favorites(question_id, created_at) VALUES (?, ?)').run(
      `${oldVaultId}:q1`,
      new Date().toISOString()
    )
    db.prepare('INSERT INTO user_notes(question_id, content, updated_at) VALUES (?, ?, ?)').run(
      `${oldVaultId}:q1`,
      '迁移保留笔记',
      new Date().toISOString()
    )
    db.close()

    const result = service.importFrom(pkg, targetRoot)
    expect(result.restartRequired).toBe(true)
    expect(existsSync(join(targetRoot, '甲库', '题库', 'q1.md'))).toBe(true)

    const importedDb: DatabaseSyncType = new DatabaseSync(join(dataDirectory, 'pending-import.db'))
    const vRow = importedDb.prepare('SELECT id, path FROM vault_registry LIMIT 1').get() as {
      id: string
      path: string
    }
    const qRow = importedDb
      .prepare('SELECT id, vault_id, file_path FROM questions LIMIT 1')
      .get() as {
      id: string
      vault_id: string
      file_path: string
    }
    const fRow = importedDb.prepare('SELECT question_id FROM favorites LIMIT 1').get() as {
      question_id: string
    }
    const nRow = importedDb
      .prepare('SELECT question_id, content FROM user_notes LIMIT 1')
      .get() as {
      question_id: string
      content: string
    }
    importedDb.close()

    expect(vRow.id).not.toBe(oldVaultId)
    expect(vRow.path).toBe(join(targetRoot, '甲库'))
    expect(qRow.vault_id).toBe(vRow.id)
    expect(qRow.id).toBe(`${vRow.id}:q1`)
    expect(qRow.file_path).toBe(join(targetRoot, '甲库', '题库', 'q1.md'))
    expect(fRow.question_id).toBe(qRow.id)
    expect(nRow.question_id).toBe(qRow.id)
    expect(nRow.content).toBe('迁移保留笔记')
  })

  it('迁移导入：进行中模考内嵌的题目引用（题号列表、快照、答案、不确定标记）一并重映射', () => {
    const { fixtures, ...ids } = createStudyPackage(workspace, (db, ids) => {
      const q1 = snapshot(ids.registryId, 'q1', join(ids.oldVaultPath, '题库', 'q1.md'))
      const q2 = snapshot(ids.registryId, 'q2', join(ids.oldVaultPath, '题库', 'q2.md'))
      const other = snapshot(ids.otherVaultId, 'q9', join(ids.otherVaultPath, '题库', 'q9.md'))
      const otherAnswer = { questionId: other.id, answer: ['B'], durationSeconds: 30 }
      const insertQuestion = db.prepare(
        'INSERT INTO questions(id, vault_id, file_path) VALUES (?, ?, ?)'
      )
      insertQuestion.run(q1.id, ids.registryId, q1.filePath)
      insertQuestion.run(q2.id, ids.registryId, q2.filePath)
      const insertExam = db.prepare(INSERT_EXAM)
      insertExam.run(
        'exam-active',
        '行测模考',
        'xingce',
        T0,
        T0,
        null,
        120,
        JSON.stringify([q1.id, q2.id, other.id]),
        JSON.stringify({ [q1.id]: q1, [q2.id]: q2, [other.id]: other }),
        JSON.stringify({
          [q1.id]: { questionId: q1.id, answer: ['A'], durationSeconds: 62 },
          [other.id]: otherAnswer
        }),
        'active',
        JSON.stringify([q2.id, other.id])
      )
      // 只引用未被迁移题库的已结束模考：四个 JSON 列原文必须逐字节保持不变
      const otherExam = {
        id: 'exam-other',
        question_ids_json: JSON.stringify([other.id]),
        question_snapshots_json: JSON.stringify({ [other.id]: other }),
        answers_json: JSON.stringify({ [other.id]: otherAnswer }),
        uncertain_ids_json: JSON.stringify([other.id])
      }
      insertExam.run(
        otherExam.id,
        '乙库模考',
        'xingce',
        T0,
        T0,
        T0,
        90,
        otherExam.question_ids_json,
        otherExam.question_snapshots_json,
        otherExam.answers_json,
        'finished',
        otherExam.uncertain_ids_json
      )
      return { q1, q2, other, otherAnswer, otherExam }
    })

    const result = service.importFrom(ids.pkg, ids.targetRoot)
    expect(result.restartRequired).toBe(true)

    const [active = missing('进行中模考'), other = missing('其它题库的已结束模考')] = readStaged(
      dataDirectory,
      `SELECT id, question_ids_json, question_snapshots_json, answers_json, uncertain_ids_json
       FROM exam_sessions ORDER BY id`
    )
    const newQ1 = `${ids.newVaultId}:q1`
    const newQ2 = `${ids.newVaultId}:q2`
    const otherQ9 = fixtures.other.id

    expect(active.id).toBe('exam-active')
    expect(parseJsonColumn(active, 'question_ids_json')).toEqual([newQ1, newQ2, otherQ9])

    const snapshots = parseJsonColumn<Record<string, SnapshotFixture>>(
      active,
      'question_snapshots_json'
    )
    expect(Object.keys(snapshots).sort()).toEqual([otherQ9, newQ1, newQ2].sort())
    const remapped = (key: string): Record<string, unknown> => ({
      ...snapshot(ids.registryId, key, ''),
      id: `${ids.newVaultId}:${key}`,
      vaultId: ids.newVaultId,
      filePath: join(ids.newVaultPath, '题库', `${key}.md`)
    })
    expect(snapshots[newQ1]).toEqual(remapped('q1'))
    expect(snapshots[newQ2]).toEqual(remapped('q2'))
    // 不属于被迁移题库的快照（id / vaultId / filePath）原样保留
    expect(snapshots[otherQ9]).toEqual(fixtures.other)

    const answers = parseJsonColumn<Record<string, unknown>>(active, 'answers_json')
    expect(answers).toEqual({
      [newQ1]: { questionId: newQ1, answer: ['A'], durationSeconds: 62 },
      [otherQ9]: fixtures.otherAnswer
    })
    expect(parseJsonColumn(active, 'uncertain_ids_json')).toEqual([newQ2, otherQ9])

    // 快照里的 filePath 与 questions 表走同一条重写规则，结果一致
    const questions = readStaged(dataDirectory, 'SELECT id, file_path FROM questions ORDER BY id')
    expect(questions).toEqual([
      { id: newQ1, file_path: join(ids.newVaultPath, '题库', 'q1.md') },
      { id: newQ2, file_path: join(ids.newVaultPath, '题库', 'q2.md') }
    ])
    expect(snapshots[newQ1]?.filePath).toBe(questions[0]?.file_path)
    expect(snapshots[newQ2]?.filePath).toBe(questions[1]?.file_path)

    expect(other).toEqual(fixtures.otherExam)
  })

  it('迁移导入：学习会话 metadata 里的 questionIds / questionSnapshots / uncertainIds 一并重映射', () => {
    const { fixtures, ...ids } = createStudyPackage(workspace, (db, ids) => {
      const q1 = snapshot(ids.registryId, 'q1', join(ids.oldVaultPath, '题库', 'q1.md'))
      const q3 = snapshot(ids.registryId, 'q3', join(ids.oldVaultPath, '题库', 'q3.md'))
      const other = snapshot(ids.otherVaultId, 'q9', join(ids.otherVaultPath, '题库', 'q9.md'))
      const session = {
        id: 'session-active',
        mode: 'practice',
        feedbackMode: 'immediate',
        createdAt: T0,
        updatedAt: T0,
        questionIds: [q1.id, q3.id, other.id],
        questionSnapshots: { [q1.id]: q1, [q3.id]: q3, [other.id]: other } as Record<
          string,
          SnapshotFixture
        >,
        currentIndex: 1,
        uncertainIds: [q1.id, other.id],
        status: 'active'
      }
      // 只引用未被迁移题库的已结束会话：metadata 原文必须逐字节保持不变
      const otherSession = {
        ...session,
        id: 'session-other',
        questionIds: [other.id],
        questionSnapshots: { [other.id]: other },
        currentIndex: 0,
        uncertainIds: [],
        status: 'completed'
      }
      const insertSession = db.prepare(INSERT_SESSION)
      insertSession.run('session-active', 'practice', T0, null, 0, JSON.stringify(session))
      insertSession.run('session-other', 'practice', T0, T0, 100, JSON.stringify(otherSession))
      return { session, other, otherMetadata: JSON.stringify(otherSession) }
    })

    service.importFrom(ids.pkg, ids.targetRoot)

    const [active = missing('进行中的训练会话'), other = missing('其它题库的已结束会话')] =
      readStaged(dataDirectory, 'SELECT id, metadata_json FROM learning_sessions ORDER BY id')
    const newQ1 = `${ids.newVaultId}:q1`
    const newQ3 = `${ids.newVaultId}:q3`
    const otherQ9 = fixtures.other.id
    const remapped = (key: string): Record<string, unknown> => ({
      ...snapshot(ids.registryId, key, ''),
      id: `${ids.newVaultId}:${key}`,
      vaultId: ids.newVaultId,
      filePath: join(ids.newVaultPath, '题库', `${key}.md`)
    })

    expect(active.id).toBe('session-active')
    expect(parseJsonColumn(active, 'metadata_json')).toEqual({
      ...fixtures.session,
      // 会话自身的 id / 模式 / 进度 / 状态不动，只有题目引用被改写
      questionIds: [newQ1, newQ3, otherQ9],
      questionSnapshots: {
        [newQ1]: remapped('q1'),
        [newQ3]: remapped('q3'),
        [otherQ9]: fixtures.other
      },
      uncertainIds: [newQ1, otherQ9]
    })
    expect(other.id).toBe('session-other')
    expect(other.metadata_json).toBe(fixtures.otherMetadata)
  })

  it('迁移导入：作答快照 question_snapshot_json 的 id / vaultId / filePath 随 question_id 一并重映射', () => {
    const { fixtures, ...ids } = createStudyPackage(workspace, (db, ids) => {
      const q1 = snapshot(ids.registryId, 'q1', join(ids.oldVaultPath, '题库', 'q1.md'))
      // 旧根目录后以正斜杠分隔：走与 questions 表相同的大小写 / 分隔符不敏感前缀规则
      const q5 = snapshot(ids.registryId, 'q5', `${ids.oldVaultPath}/题库/q5.md`)
      // 不在旧题库根目录下的路径：题目 id 照常改写，filePath 保持原值
      const q7 = snapshot(ids.registryId, 'q7', 'images/q7.png')
      const other = snapshot(ids.otherVaultId, 'q9', join(ids.otherVaultPath, '题库', 'q9.md'))
      const insertQuestion = db.prepare(
        'INSERT INTO questions(id, vault_id, file_path) VALUES (?, ?, ?)'
      )
      const insertAttempt = db.prepare(INSERT_ATTEMPT)
      for (const [attemptId, item] of [
        ['attempt-1', q1],
        ['attempt-5', q5],
        ['attempt-7', q7]
      ] as const) {
        insertQuestion.run(item.id, ids.registryId, item.filePath)
        insertAttempt.run(attemptId, item.id, JSON.stringify(item))
      }
      insertAttempt.run('attempt-other', other.id, JSON.stringify(other))
      return { q1, q5, q7, other }
    })

    service.importFrom(ids.pkg, ids.targetRoot)

    const newIdOf = (key: string): string => `${ids.newVaultId}:${key}`
    const remapped = (key: string, filePath: string): Record<string, unknown> => ({
      ...snapshot(ids.registryId, key, ''),
      id: newIdOf(key),
      vaultId: ids.newVaultId,
      filePath
    })
    const attempts = readStaged(
      dataDirectory,
      'SELECT id, question_id, question_snapshot_json FROM attempts ORDER BY id'
    )
    expect(attempts).toEqual([
      {
        id: 'attempt-1',
        question_id: newIdOf('q1'),
        question_snapshot_json: JSON.stringify(
          remapped('q1', join(ids.newVaultPath, '题库', 'q1.md'))
        )
      },
      {
        id: 'attempt-5',
        question_id: newIdOf('q5'),
        question_snapshot_json: JSON.stringify(
          remapped('q5', join(ids.newVaultPath, '题库', 'q5.md'))
        )
      },
      {
        id: 'attempt-7',
        question_id: newIdOf('q7'),
        question_snapshot_json: JSON.stringify(remapped('q7', 'images/q7.png'))
      },
      // 不属于被迁移题库的作答快照整行原样保留
      {
        id: 'attempt-other',
        question_id: fixtures.other.id,
        question_snapshot_json: JSON.stringify(fixtures.other)
      }
    ])
    // 同一批路径写进 questions 表的结果逐条相同：快照 filePath 与表用的是同一条重写规则
    expect(readStaged(dataDirectory, 'SELECT id, file_path FROM questions ORDER BY id')).toEqual([
      { id: newIdOf('q1'), file_path: join(ids.newVaultPath, '题库', 'q1.md') },
      { id: newIdOf('q5'), file_path: join(ids.newVaultPath, '题库', 'q5.md') },
      { id: newIdOf('q7'), file_path: 'images/q7.png' }
    ])
  })

  it('迁移导入：JSON 列解析失败或形状不符时保持原值，其余记录照常重映射', () => {
    const { fixtures, ...ids } = createStudyPackage(workspace, (db, ids) => {
      const oldQ1 = `${ids.registryId}:q1`
      const valid = snapshot(ids.registryId, 'q1', join(ids.oldVaultPath, '题库', 'q1.md'))
      const insertExam = db.prepare(INSERT_EXAM)
      // 四列依次为：非法 JSON / 数组而非对象 / 键是题目 id 但值不是对象 / 对象而非数组
      insertExam.run(
        'exam-bad',
        '坏数据模考',
        'xingce',
        T0,
        T0,
        T0,
        120,
        'not json',
        '[]',
        JSON.stringify({ [oldQ1]: 'broken' }),
        'finished',
        '{}'
      )
      const insertSession = db.prepare(INSERT_SESSION)
      const wrongTypes = JSON.stringify({
        id: 'session-wrong-types',
        questionIds: oldQ1,
        questionSnapshots: [],
        uncertainIds: null,
        status: 'active'
      })
      const partial = {
        id: 'session-partial',
        questionIds: [oldQ1, 123, null],
        questionSnapshots: { [oldQ1]: 'broken', other: 'x' },
        uncertainIds: 'nope',
        currentIndex: 0
      }
      insertSession.run('session-wrong-types', 'practice', T0, null, 0, wrongTypes)
      insertSession.run('session-corrupt', 'practice', T0, null, 0, '{oops')
      insertSession.run('session-partial', 'practice', T0, null, 0, JSON.stringify(partial))
      const insertAttempt = db.prepare(INSERT_ATTEMPT)
      insertAttempt.run('attempt-string', oldQ1, '"just a string"')
      insertAttempt.run('attempt-array', oldQ1, '[1,2]')
      insertAttempt.run('attempt-corrupt', oldQ1, '{oops')
      insertAttempt.run('attempt-valid', oldQ1, JSON.stringify(valid))
      return { valid, wrongTypes, partial }
    })

    expect(() => service.importFrom(ids.pkg, ids.targetRoot)).not.toThrow()
    expect(existsSync(join(dataDirectory, 'pending-import.db'))).toBe(true)

    const newQ1 = `${ids.newVaultId}:q1`
    const [exam = missing('坏数据模考')] = readStaged(
      dataDirectory,
      `SELECT question_ids_json, question_snapshots_json, answers_json, uncertain_ids_json
       FROM exam_sessions WHERE id = 'exam-bad'`
    )
    expect(exam).toEqual({
      question_ids_json: 'not json',
      question_snapshots_json: '[]',
      // 键是题目 id，照常按前缀改写；值不是对象，保持原值
      answers_json: JSON.stringify({ [newQ1]: 'broken' }),
      uncertain_ids_json: '{}'
    })

    const sessions = readStaged(
      dataDirectory,
      "SELECT id, metadata_json FROM learning_sessions WHERE id LIKE 'session-%' ORDER BY id"
    )
    const [
      corrupt = missing('非法 JSON 的会话'),
      partial = missing('部分键类型不符的会话'),
      wrongTypes = missing('全部键类型不符的会话')
    ] = sessions
    expect(wrongTypes).toEqual({ id: 'session-wrong-types', metadata_json: fixtures.wrongTypes })
    expect(corrupt).toEqual({ id: 'session-corrupt', metadata_json: '{oops' })
    // 类型正确的键照常改写，类型不符的键保持原值
    expect(parseJsonColumn(partial, 'metadata_json')).toEqual({
      ...fixtures.partial,
      questionIds: [newQ1, 123, null],
      questionSnapshots: { [newQ1]: 'broken', other: 'x' }
    })

    const attempts = readStaged(
      dataDirectory,
      'SELECT id, question_snapshot_json FROM attempts ORDER BY id'
    )
    // 同一张表里形状正确的记录不受坏行影响
    expect(attempts).toEqual([
      { id: 'attempt-array', question_snapshot_json: '[1,2]' },
      { id: 'attempt-corrupt', question_snapshot_json: '{oops' },
      {
        id: 'attempt-string',
        question_snapshot_json: '"just a string"'
      },
      {
        id: 'attempt-valid',
        question_snapshot_json: JSON.stringify({
          ...fixtures.valid,
          id: newQ1,
          vaultId: ids.newVaultId,
          filePath: join(ids.newVaultPath, '题库', 'q1.md')
        })
      }
    ])
  })

  it('迁移导入：登记表 id 与路径哈希不一致时，JSON 内嵌引用按登记表旧 id 前缀一并重映射', () => {
    const { fixtures, ...ids } = createStudyPackage(
      workspace,
      (db, ids) => {
        const legacyQ1 = `${ids.registryId}:q1`
        db.prepare(INSERT_EXAM).run(
          'exam-legacy',
          '历史题库模考',
          'xingce',
          T0,
          T0,
          null,
          120,
          JSON.stringify([legacyQ1]),
          JSON.stringify({ [legacyQ1]: { id: legacyQ1, stem: '历史题' } }),
          '{}',
          'active',
          '[]'
        )
        db.prepare(INSERT_ATTEMPT).run('attempt-legacy', legacyQ1, JSON.stringify({ id: legacyQ1 }))
        return { legacyQ1 }
      },
      { registryId: 'legacy-vault-id' }
    )
    expect(ids.registryId).not.toBe(vaultIdForPath(ids.oldVaultPath))

    service.importFrom(ids.pkg, ids.targetRoot)

    const [exam = missing('历史题库模考')] = readStaged(
      dataDirectory,
      'SELECT question_ids_json, question_snapshots_json FROM exam_sessions'
    )
    const [attempt = missing('历史题库作答')] = readStaged(
      dataDirectory,
      'SELECT question_id, question_snapshot_json FROM attempts'
    )
    const newQ1 = `${ids.newVaultId}:q1`
    expect(newQ1).not.toBe(fixtures.legacyQ1)
    expect(parseJsonColumn(exam, 'question_ids_json')).toEqual([newQ1])
    expect(parseJsonColumn(exam, 'question_snapshots_json')).toEqual({
      [newQ1]: { id: newQ1, stem: '历史题' }
    })
    expect(attempt.question_id).toBe(newQ1)
    expect(parseJsonColumn(attempt, 'question_snapshot_json')).toEqual({ id: newQ1 })
  })

  it('迁移导入：学习记录行数超过单批读取上限时逐批重映射，不漏行、不改行数', () => {
    const { fixtures, ...ids } = createStudyPackage(workspace, (db, ids) => {
      const migrated = snapshot(ids.registryId, 'q1', join(ids.oldVaultPath, '题库', 'q1.md'))
      const other = snapshot(ids.otherVaultId, 'q9', join(ids.otherVaultPath, '题库', 'q9.md'))
      const count = EMBEDDED_REF_BATCH_ROWS * 2 + 5
      const insertExam = db.prepare(INSERT_EXAM)
      const insertSession = db.prepare(INSERT_SESSION)
      const insertAttempt = db.prepare(INSERT_ATTEMPT)
      db.exec('BEGIN')
      for (let index = 0; index < count; index += 1) {
        // 被迁移题库与其它题库交替出现，让分批边界落在两种行之间
        const item = index % 2 === 0 ? migrated : other
        const suffix = String(index).padStart(4, '0')
        insertAttempt.run(`attempt-${suffix}`, item.id, JSON.stringify(item))
        insertExam.run(
          `exam-${suffix}`,
          '批量模考',
          'xingce',
          T0,
          T0,
          null,
          120,
          JSON.stringify([item.id]),
          JSON.stringify({ [item.id]: item }),
          '{}',
          'active',
          JSON.stringify([item.id])
        )
        insertSession.run(
          `session-${suffix}`,
          'practice',
          T0,
          null,
          0,
          JSON.stringify({
            id: `session-${suffix}`,
            questionIds: [item.id],
            questionSnapshots: { [item.id]: item },
            uncertainIds: [item.id],
            currentIndex: 0,
            status: 'active'
          })
        )
      }
      db.exec('COMMIT')
      return { count, migrated, other }
    })

    service.importFrom(ids.pkg, ids.targetRoot)

    const migratedId = `${ids.newVaultId}:q1`
    const otherId = fixtures.other.id
    const migratedPath = join(ids.newVaultPath, '题库', 'q1.md')
    const count = (sql: string, ...params: Array<string | number>): number =>
      Number(readStaged(dataDirectory, sql, ...params)[0]?.n)
    const migratedRows = Math.ceil(fixtures.count / 2)
    const otherRows = fixtures.count - migratedRows
    // SQLite JSON 路径：模考的快照列本身就是「题目 id → 快照」映射，训练会话的则嵌在 $.questionSnapshots 下
    const snapshotPath = (root: string, owner: string, field: string): string =>
      `'${root}."${owner}".${field}'`
    const examSnapshot = (owner: string, field: string): string => snapshotPath('$', owner, field)
    const sessionSnapshot = (owner: string, field: string): string =>
      snapshotPath('$.questionSnapshots', owner, field)

    for (const table of ['attempts', 'exam_sessions', 'learning_sessions'])
      expect(count(`SELECT COUNT(*) AS n FROM ${table}`)).toBe(fixtures.count)

    expect(
      count(
        `SELECT COUNT(*) AS n FROM attempts
         WHERE question_id = ? AND json_valid(question_snapshot_json)
           AND json_extract(question_snapshot_json, '$.id') = ?
           AND json_extract(question_snapshot_json, '$.vaultId') = ?
           AND json_extract(question_snapshot_json, '$.filePath') = ?`,
        migratedId,
        migratedId,
        ids.newVaultId,
        migratedPath
      )
    ).toBe(migratedRows)
    expect(
      count(
        `SELECT COUNT(*) AS n FROM attempts
         WHERE question_id = ? AND json_extract(question_snapshot_json, '$.filePath') = ?`,
        otherId,
        fixtures.other.filePath
      )
    ).toBe(otherRows)

    expect(
      count(
        `SELECT COUNT(*) AS n FROM exam_sessions
         WHERE question_ids_json = ? AND uncertain_ids_json = ?
           AND json_extract(question_snapshots_json, ${examSnapshot(migratedId, 'id')}) = ?
           AND json_extract(question_snapshots_json, ${examSnapshot(migratedId, 'vaultId')}) = ?
           AND json_extract(question_snapshots_json, ${examSnapshot(migratedId, 'filePath')}) = ?`,
        JSON.stringify([migratedId]),
        JSON.stringify([migratedId]),
        migratedId,
        ids.newVaultId,
        migratedPath
      )
    ).toBe(migratedRows)
    expect(
      count(
        `SELECT COUNT(*) AS n FROM exam_sessions
         WHERE question_ids_json = ? AND uncertain_ids_json = ?
           AND json_extract(question_snapshots_json, ${examSnapshot(otherId, 'filePath')}) = ?`,
        JSON.stringify([otherId]),
        JSON.stringify([otherId]),
        fixtures.other.filePath
      )
    ).toBe(otherRows)

    expect(
      count(
        `SELECT COUNT(*) AS n FROM learning_sessions
         WHERE json_extract(metadata_json, '$.questionIds[0]') = ?
           AND json_extract(metadata_json, '$.uncertainIds[0]') = ?
           AND json_extract(metadata_json, ${sessionSnapshot(migratedId, 'id')}) = ?
           AND json_extract(metadata_json, ${sessionSnapshot(migratedId, 'vaultId')}) = ?
           AND json_extract(metadata_json, ${sessionSnapshot(migratedId, 'filePath')}) = ?`,
        migratedId,
        migratedId,
        migratedId,
        ids.newVaultId,
        migratedPath
      )
    ).toBe(migratedRows)
    expect(
      count(
        `SELECT COUNT(*) AS n FROM learning_sessions
         WHERE json_extract(metadata_json, '$.questionIds[0]') = ?
           AND json_extract(metadata_json, '$.uncertainIds[0]') = ?
           AND json_extract(metadata_json, ${sessionSnapshot(otherId, 'filePath')}) = ?`,
        otherId,
        otherId,
        fixtures.other.filePath
      )
    ).toBe(otherRows)

    // 三张表里不再残留任何旧题库 id 前缀
    const oldPrefix = `${ids.registryId}:`
    expect(
      count(
        `SELECT
           (SELECT COUNT(*) FROM attempts WHERE instr(question_snapshot_json, ?) > 0) +
           (SELECT COUNT(*) FROM exam_sessions WHERE instr(question_ids_json, ?) > 0
              OR instr(question_snapshots_json, ?) > 0
              OR instr(uncertain_ids_json, ?) > 0) +
           (SELECT COUNT(*) FROM learning_sessions WHERE instr(metadata_json, ?) > 0) AS n`,
        oldPrefix,
        oldPrefix,
        oldPrefix,
        oldPrefix,
        oldPrefix
      )
    ).toBe(0)
  })
})
