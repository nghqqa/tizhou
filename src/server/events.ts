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
}

/** SSE 帧：`event:` 指定事件名，`data:` 为单行 JSON（渲染层按事件名分发并 JSON.parse） */
export function formatSseFrame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

/**
 * 在线标签页的 SSE 连接表。业务事件按 clientId 精确投递给发起请求的那个标签页，
 * 这里没有任何「推给所有人」的业务事件接口，避免 AI 流式内容串到别的会话。
 */
export class EventHub {
  private readonly channels = new Map<string, Set<SseChannel>>()

  /** 在线连接数（同一个标签页重连期间可能短暂出现两条） */
  get connectionCount(): number {
    let total = 0
    for (const set of this.channels.values()) total += set.size
    return total
  }

  /** 登记一条连接，返回注销函数（连接断开时必须调用，否则会泄漏） */
  register(clientId: string, channel: SseChannel): () => void {
    let set = this.channels.get(clientId)
    if (!set) {
      set = new Set()
      this.channels.set(clientId, set)
    }
    set.add(channel)
    return () => {
      const current = this.channels.get(clientId)
      if (!current) return
      current.delete(channel)
      if (current.size === 0) this.channels.delete(clientId)
    }
  }

  /** 把业务事件推给指定客户端的全部连接，返回送达的连接数；客户端不在线时为 0（事件直接丢弃） */
  push(clientId: string, event: WorkbenchPushEvent): number {
    const set = this.channels.get(clientId)
    if (!set || set.size === 0) return 0
    const frame = formatSseFrame(CHANNEL_TO_EVENT[event.channel], event.payload)
    let delivered = 0
    for (const channel of set) if (channel.write(frame)) delivered += 1
    return delivered
  }

  /**
   * 设置变更通知。本阶段服务端只有一个用户，推给全部在线标签页；
   * Phase 3 引入账号后，这里要改成「同一用户的全部会话」。
   */
  broadcastSettings(settings: AppSettings): number {
    const frame = formatSseFrame(SSE_EVENT.settingsUpdated, settings)
    let delivered = 0
    for (const set of this.channels.values())
      for (const channel of set) if (channel.write(frame)) delivered += 1
    return delivered
  }
}
