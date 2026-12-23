// Node 服务端 RPC 分发层的边界守卫：处理器表与 Web 白名单严格相等，桌面专属方法连处理器都不存在
import { describe, expect, it } from 'vitest'
import type { BusinessContext } from '../src/main/ipc/types'
import {
  WEB_ALLOWED_RPC_METHODS,
  WEB_FORBIDDEN_RPC_METHODS,
  isWebRpcAllowed
} from '../src/shared/rpc-policy'
import { parseCliFlags, CliUsageError } from '../src/server/cli'
import { EventHub, SseTickets, formatSseFrame } from '../src/server/events'
import { createWebHandlerTable, parseRpcRequest, RpcError } from '../src/server/rpc'

const stubContext = { pushEvent: () => {} } as unknown as BusinessContext

describe('服务端处理器表', () => {
  it('键集合恰好等于 Web 白名单：白名单方法全部可分发，桌面专属方法一个都不在表里', () => {
    const table = createWebHandlerTable(stubContext)
    expect(Object.keys(table).sort()).toEqual([...WEB_ALLOWED_RPC_METHODS].sort())
    for (const method of WEB_FORBIDDEN_RPC_METHODS) {
      expect(Object.hasOwn(table, method), method).toBe(false)
      expect(isWebRpcAllowed(method), method).toBe(false)
    }
  })

  it('受题库写路径影响的方法都不在白名单里（连接、重建索引、切换、回滚、就地勘误）', () => {
    for (const method of [
      'vault.connect',
      'vault.reindex',
      'vault.switch',
      'vault.rollback',
      'vault.snapshots',
      'vault.choose',
      'questions.update',
      'vault.asset',
      'vault.list'
    ]) {
      expect(isWebRpcAllowed(method), method).toBe(false)
    }
  })

  it('不能用 overrides 给桌面专属方法塞进处理器', () => {
    expect(() => createWebHandlerTable(stubContext, { 'vault.connect': () => 'x' })).toThrow(
      '桌面专属方法'
    )
    expect(() => createWebHandlerTable(stubContext, { 'no.suchMethod': () => 'x' })).toThrow()
  })

  it('bootstrap 可以被服务端实现替换（只读题库不重新解析）', () => {
    const table = createWebHandlerTable(stubContext, { bootstrap: () => ({ runtime: 'server' }) })
    expect(table.bootstrap?.(undefined as never)).toEqual({ runtime: 'server' })
  })
})

describe('parseRpcRequest', () => {
  it('接受 { method, params? } 形状的请求体', () => {
    expect(parseRpcRequest({ method: 'dashboard.get' })).toEqual({
      method: 'dashboard.get',
      params: undefined
    })
    expect(parseRpcRequest({ method: 'settings.save', params: { theme: 'light' } })).toEqual({
      method: 'settings.save',
      params: { theme: 'light' }
    })
  })

  it('非对象、缺 method、params 不是对象、method 过长都按 400 拒绝', () => {
    const reject = (body: unknown): RpcError => {
      try {
        parseRpcRequest(body as never)
      } catch (error) {
        if (error instanceof RpcError) return error
        throw error
      }
      throw new Error('应当抛出 RpcError')
    }
    for (const body of [null, 'bootstrap', 42, [], ['bootstrap']]) {
      expect(reject(body).status).toBe(400)
    }
    expect(reject({}).message).toContain('method')
    expect(reject({ method: '' }).status).toBe(400)
    expect(reject({ method: 42 }).status).toBe(400)
    expect(reject({ method: 'x'.repeat(129) }).status).toBe(400)
    for (const params of [null, 'x', 42, []]) {
      expect(reject({ method: 'dashboard.get', params }).message).toContain('params')
    }
  })
})

describe('EventHub', () => {
  const streamEvent = {
    channel: 'workbench:ai-stream',
    payload: { requestId: 'r', type: 'chunk', delta: 'x' }
  } as const

  it('业务事件只送达指定用户的指定 clientId；不在线的客户端直接丢弃，不会串给别的会话', () => {
    const hub = new EventHub()
    const received: string[] = []
    const unregisterA = hub.register('user-1', 'client-a', {
      write: (chunk) => (received.push(`a:${chunk}`), true)
    })
    const unregisterB = hub.register('user-1', 'client-b', {
      write: (chunk) => (received.push(`b:${chunk}`), true)
    })
    expect(hub.connectionCount).toBe(2)

    expect(hub.push('user-1', 'client-a', streamEvent)).toBe(1)
    expect(hub.push('user-1', 'nobody', streamEvent)).toBe(0)
    expect(hub.push('nobody', 'client-a', streamEvent)).toBe(0)
    expect(received).toHaveLength(1)
    expect(received[0]).toMatch(/^a:event: ai-stream\ndata: .*"delta":"x"/)

    const agentEvent = {
      channel: 'workbench:agent-event',
      payload: { requestId: 'r', type: 'status', text: '开始' }
    } as const
    hub.push('user-1', 'client-b', agentEvent)
    expect(received[1]).toMatch(/^b:event: agent-event/)

    // 设置变更只推给同一个用户的全部连接
    expect(hub.broadcastSettings('user-1', { theme: 'light' } as never)).toBe(2)
    expect(received.filter((item) => item.includes('event: settings-updated'))).toHaveLength(2)

    unregisterA()
    expect(hub.connectionCount).toBe(1)
    expect(hub.push('user-1', 'client-a', streamEvent)).toBe(0)
    unregisterB()
    expect(hub.connectionCount).toBe(0)
  })

  it('不同用户就算用了同一个 clientId 也互不相干：业务事件与设置变更都不会跨用户', () => {
    const hub = new EventHub()
    const alice: string[] = []
    const bob: string[] = []
    // 攻击者故意冒用别人的 clientId，想窃听对方的流式内容
    hub.register('alice', 'shared-tab', { write: (chunk) => (alice.push(chunk), true) })
    hub.register('bob', 'shared-tab', { write: (chunk) => (bob.push(chunk), true) })
    expect(hub.connectionCountOf('alice')).toBe(1)
    expect(hub.connectionCountOf('bob')).toBe(1)

    expect(hub.push('alice', 'shared-tab', streamEvent)).toBe(1)
    expect(alice).toHaveLength(1)
    expect(bob).toHaveLength(0)
    expect(hub.push('bob', 'shared-tab', streamEvent)).toBe(1)
    expect(alice).toHaveLength(1)
    expect(bob).toHaveLength(1)

    // 设置变更只到达发起保存的那个用户的连接
    expect(hub.broadcastSettings('bob', { theme: 'dark' } as never)).toBe(1)
    expect(bob.filter((item) => item.includes('settings-updated'))).toHaveLength(1)
    expect(alice.filter((item) => item.includes('settings-updated'))).toHaveLength(0)
  })

  it('用户 ID 只是键的前缀：前缀相同的两个用户（u1 与 u10）不会互相命中', () => {
    const hub = new EventHub()
    const received: string[] = []
    hub.register('user-1', 'tab', { write: (chunk) => (received.push(chunk), true) })
    expect(hub.push('user-10', 'tab', streamEvent)).toBe(0)
    expect(hub.broadcastSettings('user-10', {} as never)).toBe(0)
    expect(received).toHaveLength(0)
  })

  it('closeUser 断开这个用户的全部连接且只断他的：前缀相同的另一个用户不受影响，之后的事件无处可投', () => {
    const hub = new EventHub()
    const closed: string[] = []
    const stillOpen: string[] = []
    const channelOf = (owner: string): { write: () => boolean; close: () => void } => ({
      write: () => true,
      close: () => closed.push(owner)
    })
    hub.register('alice', 'tab-1', channelOf('alice:tab-1'))
    hub.register('alice', 'tab-2', channelOf('alice:tab-2'))
    hub.register('alice-2', 'tab-1', {
      write: (chunk) => (stillOpen.push(chunk), true)
    })
    expect(hub.connectionCount).toBe(3)

    expect(hub.closeUser('alice')).toBe(2)
    expect(closed.sort()).toEqual(['alice:tab-1', 'alice:tab-2'])
    expect(hub.connectionCount).toBe(1)
    // 身份已失效：之后即使有人拿着旧身份推事件也无处可投
    expect(hub.push('alice', 'tab-1', streamEvent)).toBe(0)
    expect(hub.broadcastSettings('alice', {} as never)).toBe(0)
    // 前缀相同的另一个用户照常
    expect(hub.push('alice-2', 'tab-1', streamEvent)).toBe(1)
    expect(stillOpen).toHaveLength(1)
    // 没有连接时关闭是无害的
    expect(hub.closeUser('nobody')).toBe(0)
  })

  it('连接已断开时写入返回 false，不计入送达数', () => {
    const hub = new EventHub()
    hub.register('user-1', 'client-a', { write: () => false })
    expect(hub.push('user-1', 'client-a', streamEvent)).toBe(0)
  })

  it('SSE 帧格式：event 与 data 各占一行，数据是单行 JSON', () => {
    expect(
      formatSseFrame('ai-stream', { requestId: 'r', type: 'done', content: '第一行\n第二行' })
    ).toBe(
      'event: ai-stream\ndata: {"requestId":"r","type":"done","content":"第一行\\n第二行"}\n\n'
    )
  })
})

describe('SseTickets', () => {
  it('票据绑定用户与标签页、只能兑换一次、30 秒后过期', () => {
    const tickets = new SseTickets()
    const start = Date.parse('2026-12-14T12:00:00.000Z')
    const { ticket, expiresAt } = tickets.issue('alice', 'tab-a', start)
    expect(expiresAt).toBe(start + 30_000)
    expect(ticket).toMatch(/^[A-Za-z0-9_-]{32}$/)

    // 换了标签页兑不出；且兑换失败也会把票据作废，不能拿去再试别的 clientId
    expect(tickets.redeem(ticket, 'tab-b', start + 1000)).toBeUndefined()
    expect(tickets.redeem(ticket, 'tab-a', start + 2000)).toBeUndefined()

    const fresh = tickets.issue('alice', 'tab-a', start).ticket
    expect(tickets.redeem(fresh, 'tab-a', start + 29_999)).toBe('alice')
    // 一次性：同一条连接重连时拿同一张票据会被拒绝
    expect(tickets.redeem(fresh, 'tab-a', start + 30_000)).toBeUndefined()

    const late = tickets.issue('bob', 'tab-a', start).ticket
    expect(tickets.redeem(late, 'tab-a', start + 30_000)).toBeUndefined()
    expect(tickets.redeem(late, 'tab-a', start + 30_001)).toBeUndefined()

    // 伪造的票据与长期令牌都兑不出任何东西
    expect(tickets.redeem('not-a-ticket', 'tab-a', start)).toBeUndefined()
    expect(tickets.pending).toBe(0)
  })

  it('支持单用户与全局票据上限淘汰，签发时不扫全表', () => {
    const tickets = new SseTickets(30_000, 2, 3)
    const start = Date.parse('2026-12-14T12:00:00.000Z')
    const a1 = tickets.issue('alice', 'tab-1', start).ticket
    const a2 = tickets.issue('alice', 'tab-2', start).ticket
    const a3 = tickets.issue('alice', 'tab-3', start).ticket
    expect(tickets.pending).toBe(2)
    expect(tickets.redeem(a1, 'tab-1', start)).toBeUndefined()
    expect(tickets.redeem(a2, 'tab-2', start)).toBe('alice')
    expect(tickets.redeem(a3, 'tab-3', start)).toBe('alice')

    const u1 = tickets.issue('u1', 'tab-1', start).ticket
    const u2 = tickets.issue('u2', 'tab-1', start).ticket
    const u3 = tickets.issue('u3', 'tab-1', start).ticket
    const u4 = tickets.issue('u4', 'tab-1', start).ticket
    expect(tickets.pending).toBe(3)
    expect(tickets.redeem(u1, 'tab-1', start)).toBeUndefined()
    expect(tickets.redeem(u2, 'tab-1', start)).toBe('u2')
    expect(tickets.redeem(u3, 'tab-1', start)).toBe('u3')
    expect(tickets.redeem(u4, 'tab-1', start)).toBe('u4')
  })

  it('到期的票据被清理，不会无限堆积', () => {
    const tickets = new SseTickets()
    const start = Date.parse('2026-12-14T12:00:00.000Z')
    for (let index = 0; index < 50; index += 1)
      tickets.issue(`alice-${index}`, `tab-${index}`, start)
    expect(tickets.pending).toBe(50)
    tickets.sweep(start + 29_999)
    expect(tickets.pending).toBe(50)
    tickets.sweep(start + 30_000)
    expect(tickets.pending).toBe(0)
  })
})

describe('parseCliFlags', () => {
  it('支持 --key value、--key=value 与布尔开关，未知选项与缺值报用法错误', () => {
    const spec = { vault: 'string', port: 'string', help: 'boolean' } as const
    expect(parseCliFlags(['--vault', 'E:\\题库', '--port=8787', '--help'], spec)).toEqual({
      vault: 'E:\\题库',
      port: '8787',
      help: true
    })
    expect(() => parseCliFlags(['--vault'], spec)).toThrow(CliUsageError)
    expect(() => parseCliFlags(['--nope', 'x'], spec)).toThrow('未知的选项')
    expect(() => parseCliFlags(['--help=1'], spec)).toThrow('不接受值')
    expect(() => parseCliFlags(['positional'], spec)).toThrow('无法识别的参数')
  })
})
