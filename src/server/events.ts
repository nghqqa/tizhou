import { randomBytes } from 'node:crypto'
import type { AppSettings } from '../shared/contracts'
import { SSE_EVENT } from '../shared/server-protocol'
import type { WorkbenchPushEvent } from '../main/ipc/types'

/** 业务事件通道到 SSE 具名事件的映射：与桌面预加载桥接的 IPC 通道名一一对应 */
const CHANNEL_TO_EVENT: Record<WorkbenchPushEvent['channel'], string> = {
  'workbench:ai-stream': SSE_EVENT.aiStream,
  'workbench:agent-event': SSE_EVENT.agentEvent
}

/** 一条 SSE 连接的最小写入接口：HTTP 层负责把文本写进响应流，事件中心不关心连接细节 */
export interface SseChannel {
  /** 写入一帧文本；连接已断开时返回 false */
  write: (chunk: string) => boolean
  /** 主动断开这条连接（身份失效时调用）；没提供时就只能在下次写入时丢弃 */
  close?: () => void
}

/** SSE 帧：`event:` 指定事件名，`data:` 为单行 JSON（渲染层按事件名分发并 JSON.parse） */
export function formatSseFrame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

/** 连接表的键：用户与标签页一起标识一条通道，不同用户就算用了同一个 clientId 也互不相干 */
function channelKey(userId: string, clientId: string): string {
  return `${userId}\u0000${clientId}`
}

/** 单用户允许同时保持的最大 SSE 连接数（多标签页 + 重连窗口富余），超出时淘汰最早连接 */
export const DEFAULT_MAX_SSE_PER_USER = 8

/**
 * 在线标签页的 SSE 连接表。业务事件按「用户 + clientId」精确投递给发起请求的那个标签页；
 * 设置变更只推给同一个用户的全部连接。这里没有任何跨用户的投递接口
 */
export class EventHub {
  private readonly channels = new Map<string, Set<SseChannel>>()
  private readonly userOrder = new Map<string, Array<{ key: string; channel: SseChannel }>>()

  constructor(private readonly maxConnectionsPerUser: number = DEFAULT_MAX_SSE_PER_USER) {}

  /** 在线连接数（同一个标签页重连期间可能短暂出现两条） */
  get connectionCount(): number {
    let total = 0
    for (const set of this.channels.values()) total += set.size
    return total
  }

  /** 某个用户当前的在线连接数 */
  connectionCountOf(userId: string): number {
    return this.userOrder.get(userId)?.length ?? 0
  }

  /** 登记一条连接，返回注销函数（连接断开时必须调用，否则会泄漏） */
  register(userId: string, clientId: string, channel: SseChannel): () => void {
    const key = channelKey(userId, clientId)
    let order = this.userOrder.get(userId)
    if (!order) {
      order = []
      this.userOrder.set(userId, order)
    }
    while (order.length >= this.maxConnectionsPerUser) {
      const oldest = order.shift()!
      const oldestSet = this.channels.get(oldest.key)
      if (oldestSet) {
        oldestSet.delete(oldest.channel)
        if (oldestSet.size === 0) this.channels.delete(oldest.key)
      }
      try {
        oldest.channel.close?.()
      } catch {
        // 旧连接已经断开
      }
    }
    let set = this.channels.get(key)
    if (!set) {
      set = new Set()
      this.channels.set(key, set)
    }
    set.add(channel)
    const entry = { key, channel }
    order.push(entry)
    return () => {
      const current = this.channels.get(key)
      if (current) {
        current.delete(channel)
        if (current.size === 0) this.channels.delete(key)
      }
      const userList = this.userOrder.get(userId)
      if (userList) {
        const idx = userList.indexOf(entry)
        if (idx >= 0) userList.splice(idx, 1)
        if (userList.length === 0) this.userOrder.delete(userId)
      }
    }
  }

  /** 把业务事件推给指定用户的指定客户端的全部连接，返回送达的连接数；不在线时为 0（事件直接丢弃） */
  push(userId: string, clientId: string, event: WorkbenchPushEvent): number {
    const set = this.channels.get(channelKey(userId, clientId))
    if (!set || set.size === 0) return 0
    const frame = formatSseFrame(CHANNEL_TO_EVENT[event.channel], event.payload)
    let delivered = 0
    for (const channel of set) if (channel.write(frame)) delivered += 1
    return delivered
  }

  /** 设置变更通知：只推给同一个用户的全部在线标签页，别的用户收不到 */
  broadcastSettings(userId: string, settings: AppSettings): number {
    const frame = formatSseFrame(SSE_EVENT.settingsUpdated, settings)
    const prefix = `${userId}\u0000`
    let delivered = 0
    for (const [key, set] of this.channels) {
      if (!key.startsWith(prefix)) continue
      for (const channel of set) if (channel.write(frame)) delivered += 1
    }
    return delivered
  }

  /** 断开某个用户的全部连接：这个身份已经失效（注销，或访客数据并入正式账号），
   *  不再让它的连接挂到客户端自己发现为止。返回断开的连接数 */
  closeUser(userId: string): number {
    const prefix = `${userId}\u0000`
    this.userOrder.delete(userId)
    let closed = 0
    for (const [key, set] of this.channels) {
      if (!key.startsWith(prefix)) continue
      this.channels.delete(key)
      for (const channel of set) {
        closed += 1
        try {
          channel.close?.()
        } catch {
          // 连接已经断了
        }
      }
    }
    return closed
  }
}

const TICKET_BYTES = 24
const TICKET_TTL_MS = 30_000
const DEFAULT_MAX_TICKETS_PER_USER = 16
const DEFAULT_MAX_TICKETS_GLOBAL = 10_000

interface TicketRecord {
  userId: string
  clientId: string
  /** 票据只能建立一条连接：兑换或到期后删除 */
  expiresAt: number
}

/**
 * SSE 一次性票据。浏览器的 EventSource 发不出 Authorization 头，而长期登录令牌不能放进地址栏；
 * 所以先用 Bearer 令牌换一张 30 秒内有效、只能用一次、且绑定用户与标签页的票据，再用它建立连接。
 * 票据只存在进程内存里，服务重启后全部作废（客户端会重新申领）
 */
export class SseTickets {
  private readonly tickets = new Map<string, TicketRecord>()
  private readonly ticketsByUser = new Map<string, Set<string>>()

  constructor(
    private readonly ttlMs: number = TICKET_TTL_MS,
    private readonly maxPerUser: number = DEFAULT_MAX_TICKETS_PER_USER,
    private readonly maxGlobal: number = DEFAULT_MAX_TICKETS_GLOBAL
  ) {}

  issue(userId: string, clientId: string, now = Date.now()): { ticket: string; expiresAt: number } {
    let userSet = this.ticketsByUser.get(userId)
    if (!userSet) {
      userSet = new Set()
      this.ticketsByUser.set(userId, userSet)
    }
    while (userSet.size >= this.maxPerUser) {
      const oldest = userSet.values().next().value
      if (oldest === undefined) break
      this.deleteTicket(oldest)
    }
    while (this.tickets.size >= this.maxGlobal) {
      const oldest = this.tickets.keys().next().value
      if (oldest === undefined) break
      this.deleteTicket(oldest)
    }
    const ticket = randomBytes(TICKET_BYTES).toString('base64url')
    const expiresAt = now + this.ttlMs
    this.tickets.set(ticket, { userId, clientId, expiresAt })
    userSet.add(ticket)
    return { ticket, expiresAt }
  }

  /** 兑换票据：成功则立即作废并返回它所属的用户。过期、已用过或不是同一个标签页都返回 undefined */
  redeem(ticket: string, clientId: string, now = Date.now()): string | undefined {
    const record = this.tickets.get(ticket)
    if (!record) return undefined
    this.deleteTicket(ticket)
    if (record.expiresAt <= now || record.clientId !== clientId) return undefined
    return record.userId
  }

  /** 丢掉已到期的票据；服务端定时调用，避免高频签发时在 issue() 内退化为 O(N²) */
  sweep(now = Date.now()): void {
    for (const [ticket, record] of this.tickets)
      if (record.expiresAt <= now) this.deleteTicket(ticket)
  }

  private deleteTicket(ticket: string): void {
    const record = this.tickets.get(ticket)
    if (!record) return
    this.tickets.delete(ticket)
    const userSet = this.ticketsByUser.get(record.userId)
    if (userSet) {
      userSet.delete(ticket)
      if (userSet.size === 0) this.ticketsByUser.delete(record.userId)
    }
  }

  get pending(): number {
    return this.tickets.size
  }
}
