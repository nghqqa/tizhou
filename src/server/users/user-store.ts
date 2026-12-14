import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { AiService } from '../../main/services/ai'
import type { AgentRuntime } from '../../main/services/agent-runtime'
import { DatabaseService } from '../../main/services/database'
import type { StudyService } from '../../main/services/study'
import type { VaultService } from '../../main/services/vault'

/** 学习库文件名来自用户标识：只接受服务端自己生成的 ID 形态，防止借 ID 拼出用户目录之外的路径 */
const USER_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/

export function assertUserId(userId: string): void {
  if (!USER_ID_PATTERN.test(userId)) throw new Error(`非法的用户标识：${JSON.stringify(userId)}`)
}

/** 绑定在某个用户学习库上的业务服务 */
export interface UserServices {
  vaults: VaultService
  ai: AiService
  study: StudyService
  agent: AgentRuntime
}

export interface UserWorkspace extends UserServices {
  readonly userId: string
  readonly database: DatabaseService
}

export type UserServicesFactory = (database: DatabaseService, userId: string) => UserServices

export interface UserStoreOptions {
  /** 用户学习库目录：每个用户一个 <userId>.sqlite */
  usersDir: string
  catalogPath: string
  /** 全体用户共享的只读题库连接 */
  catalogDb: DatabaseSync
  catalogFingerprint: string
  createServices: UserServicesFactory
  /** 同时保持打开的学习库数量上限：超出后关闭最久未用的（正在处理请求的不会被关） */
  maxOpen?: number
  log?: (line: string) => void
}

const DEFAULT_MAX_OPEN = 128
const DATABASE_SUFFIXES = ['', '-wal', '-shm']

/**
 * 用户工作区池。每个用户的学习库只在被访问时打开，连同绑定在它上面的业务服务一起按 LRU 缓存；
 * 超过上限后关闭最久未用的，文件句柄不会随用户数无限增长。
 * 业务服务按用户各建一份，AI 流式请求的取消与 Agent 运行状态因此天然只作用于本人
 */
export class UserStore {
  private readonly workspaces = new Map<string, UserWorkspace>()
  private readonly busy = new Map<string, number>()
  /** 身份已失效、但仍有请求在用其学习库：等最后一个请求结束时再删文件 */
  private readonly pendingRemovals = new Set<string>()
  private readonly maxOpen: number
  private readonly log: (line: string) => void
  private closed = false

  constructor(private readonly options: UserStoreOptions) {
    this.maxOpen = Math.max(1, Math.round(options.maxOpen ?? DEFAULT_MAX_OPEN))
    this.log = options.log ?? (() => {})
  }

  /** 同时保持打开的学习库数量 */
  get size(): number {
    return this.workspaces.size
  }

  userDatabasePath(userId: string): string {
    assertUserId(userId)
    return join(this.options.usersDir, `${userId}.sqlite`)
  }

  /** 取得用户工作区并记为「正在使用」：调用方必须在请求结束时调用 release */
  acquire(userId: string): UserWorkspace {
    assertUserId(userId)
    if (this.closed) throw new Error('用户工作区池已关闭')
    const workspace = this.open(userId)
    this.busy.set(userId, (this.busy.get(userId) ?? 0) + 1)
    return workspace
  }

  release(userId: string): void {
    const remaining = (this.busy.get(userId) ?? 1) - 1
    if (remaining > 0) {
      this.busy.set(userId, remaining)
      return
    }
    this.busy.delete(userId)
    // 这个身份在请求进行期间失效了：现在没有请求再用它，把它的学习库文件删掉。
    // 这里在请求的 finally 里执行，失败只能记日志，不能盖掉请求本身的结果
    if (this.pendingRemovals.delete(userId)) {
      try {
        this.deleteDatabaseFiles(userId)
      } catch (error) {
        this.log(
          `删除用户 ${userId} 的学习库文件失败：${error instanceof Error ? error.message : String(error)}`
        )
      }
    }
  }

  /** 当前是否正在处理该用户的请求 */
  isInUse(userId: string): boolean {
    return (this.busy.get(userId) ?? 0) > 0
  }

  /** 关闭某个用户的工作区并释放其学习库句柄；正在处理其请求时不关闭，返回 false */
  evict(userId: string): boolean {
    if (this.isInUse(userId)) return false
    const workspace = this.workspaces.get(userId)
    if (!workspace) return false
    this.workspaces.delete(userId)
    this.dispose(workspace)
    return true
  }

  /** 删除用户学习库文件（注销账号、访客数据已并入正式账号后）。
   *  仍有请求在用它时先记下，等最后一个请求结束再删：Windows 上有句柄打开的文件删不掉，
   *  而身份既然已失效，不会再有新的请求进来。删不掉主文件时如实报错，不假装成功 */
  removeDatabase(userId: string): void {
    if (this.isInUse(userId)) {
      this.pendingRemovals.add(userId)
      return
    }
    this.deleteDatabaseFiles(userId)
  }

  databaseExists(userId: string): boolean {
    return existsSync(this.userDatabasePath(userId))
  }

  closeAll(): void {
    for (const workspace of this.workspaces.values()) this.dispose(workspace)
    this.workspaces.clear()
    this.busy.clear()
    // 没来得及删的文件下次启动后由例行清理作为无主文件删除
    this.pendingRemovals.clear()
    this.closed = true
  }

  private deleteDatabaseFiles(userId: string): void {
    this.evict(userId)
    const paths = DATABASE_SUFFIXES.map((suffix) => `${this.userDatabasePath(userId)}${suffix}`)
    for (const path of paths) rmSync(path, { force: true })
    if (existsSync(paths[0]!))
      throw new Error('学习库文件仍被占用，暂时无法删除，稍后会在清理时重试')
  }

  private open(userId: string): UserWorkspace {
    const cached = this.workspaces.get(userId)
    if (cached) {
      // Map 按插入顺序迭代：删掉重插等于移到「最近使用」的一端
      this.workspaces.delete(userId)
      this.workspaces.set(userId, cached)
      return cached
    }
    const database = new DatabaseService(
      this.userDatabasePath(userId),
      this.options.usersDir,
      join(this.options.usersDir, '.backups'),
      {
        catalogPath: this.options.catalogPath,
        catalogDb: this.options.catalogDb,
        catalogFingerprint: this.options.catalogFingerprint
      }
    )
    const workspace: UserWorkspace = {
      userId,
      database,
      ...this.options.createServices(database, userId)
    }
    this.workspaces.set(userId, workspace)
    this.evictOverflow()
    return workspace
  }

  private evictOverflow(): void {
    if (this.workspaces.size <= this.maxOpen) return
    for (const userId of this.workspaces.keys()) {
      if (this.workspaces.size <= this.maxOpen) return
      this.evict(userId)
    }
    // 全部都在处理请求时允许暂时超限，等请求结束后的下一次访问再收敛
  }

  private dispose(workspace: UserWorkspace): void {
    try {
      workspace.ai.dispose()
    } catch {
      // 中止流式请求失败不应阻止关闭学习库
    }
    try {
      workspace.database.close()
    } catch (error) {
      this.log(
        `关闭用户 ${workspace.userId} 的学习库失败：${error instanceof Error ? error.message : String(error)}`
      )
    }
  }
}
