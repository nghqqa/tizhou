import type { IncomingMessage, ServerResponse } from 'node:http'
import { RpcError } from './rpc'

/** 读取请求体并限制大小；超限后立刻拒绝并停止缓冲，后续分片直接丢弃 */
export function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolveBody, reject) => {
    const declared = Number(req.headers['content-length'])
    if (Number.isFinite(declared) && declared > limit) {
      reject(new RpcError(413, '请求体过大'))
      req.resume()
      return
    }
    const chunks: Buffer[] = []
    let size = 0
    let overflowed = false
    req.on('data', (chunk: Buffer) => {
      if (overflowed) return
      size += chunk.length
      if (size > limit) {
        overflowed = true
        chunks.length = 0
        reject(new RpcError(413, '请求体过大'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (!overflowed) resolveBody(Buffer.concat(chunks))
    })
    req.on('error', (error: unknown) => {
      if (!overflowed) reject(error)
    })
  })
}

/** 统一的 JSON 响应：成功与失败都是 { ok, ... } 信封，一律不缓存 */
export function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  headers: Record<string, string> = {}
): void {
  // 响应头已发出（如 SSE 中途出错）时只能断开连接，不能再写一份 JSON 进去
  if (res.headersSent) {
    res.destroy()
    return
  }
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  res.writeHead(status, {
    ...headers,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  })
  res.end(body)
}

/** 读取并解析 JSON 请求体。强制 JSON 内容类型：跨站页面用 text/plain 发的「简单请求」不会触发预检，直接挡掉 */
export async function readJsonBody(
  req: IncomingMessage,
  limit: number
): Promise<{ ok: true; body: unknown } | { ok: false; error: RpcError }> {
  const contentType = String(req.headers['content-type'] ?? '').toLowerCase()
  if (!contentType.startsWith('application/json'))
    return { ok: false, error: new RpcError(415, '请求体必须是 application/json') }
  try {
    const raw = await readBody(req, limit)
    try {
      return { ok: true, body: raw.length > 0 ? JSON.parse(raw.toString('utf8')) : undefined }
    } catch {
      return { ok: false, error: new RpcError(400, '请求体不是合法的 JSON') }
    }
  } catch (error) {
    if (error instanceof RpcError) return { ok: false, error }
    throw error
  }
}

/** Authorization: Bearer <token> 里的令牌；没有或格式不对时返回 undefined */
export function readBearerToken(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization
  if (typeof header !== 'string') return undefined
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim())
  if (!match) return undefined
  const token = match[1]!
  return token.length <= 512 ? token : undefined
}

/**
 * 发起请求的客户端地址，用于限流。只有部署者显式声明「前面有可信的反向代理」时才采信 X-Forwarded-For，
 * 否则任何人都能伪造这个头把限流计数分散到无数个假地址上。
 * 取列表里最后一个地址：它是最靠近服务端的那台可信代理写下的客户端地址
 */
export function clientAddressOf(req: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const forwarded = req.headers['x-forwarded-for']
    const raw = Array.isArray(forwarded) ? forwarded.join(',') : forwarded
    const last = raw
      ?.split(',')
      .map((item) => item.trim())
      .filter(Boolean)
      .at(-1)
    if (last) return last.slice(0, 64)
  }
  return (req.socket.remoteAddress ?? 'unknown').slice(0, 64)
}
