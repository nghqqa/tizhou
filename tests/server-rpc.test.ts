// Node 服务端 RPC 分发层的边界守卫：处理器表与 Web 白名单严格相等，桌面专属方法连处理器都不存在
import { describe, expect, it } from 'vitest'
import type { BusinessContext } from '../src/main/ipc/types'
import {
  WEB_ALLOWED_RPC_METHODS,
  WEB_FORBIDDEN_RPC_METHODS,
  isWebRpcAllowed
} from '../src/shared/rpc-policy'
import { parseCliFlags, CliUsageError } from '../src/server/cli'
import { EventHub, formatSseFrame } from '../src/server/events'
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
  it('业务事件只送达指定 clientId；不在线的客户端直接丢弃，不会串给别的会话', () => {
    const hub = new EventHub()
    const received: string[] = []
    const unregisterA = hub.register('client-a', {
      write: (chunk) => (received.push(`a:${chunk}`), true)
    })
    const unregisterB = hub.register('client-b', {
      write: (chunk) => (received.push(`b:${chunk}`), true)
    })
    expect(hub.connectionCount).toBe(2)

    const event = {
      channel: 'workbench:ai-stream',
      payload: { requestId: 'r', type: 'chunk', delta: 'x' }
    } as const
    expect(hub.push('client-a', event)).toBe(1)
    expect(hub.push('nobody', event)).toBe(0)
    expect(received).toHaveLength(1)
    expect(received[0]).toMatch(/^a:event: ai-stream\ndata: .*"delta":"x"/)

    const agentEvent = {
      channel: 'workbench:agent-event',
      payload: { requestId: 'r', type: 'status', text: '开始' }
    } as const
    hub.push('client-b', agentEvent)
    expect(received[1]).toMatch(/^b:event: agent-event/)

    // 设置变更通知走独立通道，本阶段单用户下推给全部连接
    expect(hub.broadcastSettings({ theme: 'light' } as never)).toBe(2)
    expect(received.filter((item) => item.includes('event: settings-updated'))).toHaveLength(2)

    unregisterA()
    expect(hub.connectionCount).toBe(1)
    expect(hub.push('client-a', event)).toBe(0)
    unregisterB()
    expect(hub.connectionCount).toBe(0)
  })

  it('连接已断开时写入返回 false，不计入送达数', () => {
    const hub = new EventHub()
    hub.register('client-a', { write: () => false })
    expect(
      hub.push('client-a', {
        channel: 'workbench:ai-stream',
        payload: { requestId: 'r', type: 'chunk' }
      } as never)
    ).toBe(0)
  })

  it('SSE 帧格式：event 与 data 各占一行，数据是单行 JSON', () => {
    expect(
      formatSseFrame('ai-stream', { requestId: 'r', type: 'done', content: '第一行\n第二行' })
    ).toBe(
      'event: ai-stream\ndata: {"requestId":"r","type":"done","content":"第一行\\n第二行"}\n\n'
    )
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
