import { createReadStream, realpathSync, statSync, type Stats } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { extname, join, posix, resolve } from 'node:path'
import { pipeline } from 'node:stream'
import { isWithin } from '../main/utils/common'

const MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.webmanifest': 'application/manifest+json'
}

/** PWA 更新探测入口：浏览器靠每次回源校验这两个文件才能发现新版本，
 *  落进一小时缓存会让 Service Worker 更新严重滞后 */
const NO_CACHE_FILES = new Set(['/sw.js', '/build-info.json'])

function sendText(
  res: ServerResponse,
  status: number,
  message: string,
  headers: Record<string, string>
): void {
  const body = Buffer.from(message, 'utf8')
  res.writeHead(status, {
    ...headers,
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  })
  res.end(res.req?.method === 'HEAD' ? undefined : body)
}

/**
 * 网页端静态站点托管（dist-web/）：开发与生产共用，生产单端口部署时与 /api 同源。
 * 所有路径先在词法层面归一化，再校验解析后的绝对路径仍位于站点根目录内，越界一律 404；
 * 没有扩展名且不存在于磁盘的路径回退到 index.html，交给前端路由（SPA fallback）。
 */
export class StaticSite {
  private readonly root: string

  constructor(directory: string) {
    this.root = realpathSync.native(resolve(directory))
  }

  serve(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
    headers: Record<string, string>
  ): void {
    let decoded: string
    try {
      decoded = decodeURIComponent(pathname)
    } catch {
      sendText(res, 400, 'Bad Request', headers)
      return
    }
    if (decoded.includes('\0')) {
      sendText(res, 400, 'Bad Request', headers)
      return
    }
    // posix.normalize 折掉 `.` 与 `..` 段；随后 resolve + isWithin 双重保证不越出站点根目录
    const normalized = posix.normalize(`/${decoded}`)
    const target = resolve(this.root, `.${normalized}`)
    if (!isWithin(this.root, target)) {
      sendText(res, 404, 'Not Found', headers)
      return
    }
    const resolved = this.resolveRealFile(target)
    if (!resolved) {
      // 站点根路径直接给入口页；其余地址只有「没有扩展名且浏览器要的是文档」才回退给前端路由
      const wantsHtml = normalized === '/' || (req.headers.accept ?? '').includes('text/html')
      // 带扩展名的地址不存在就是真不存在；其余交给前端路由
      if (extname(normalized) !== '' || !wantsHtml) {
        sendText(res, 404, 'Not Found', headers)
        return
      }
      const fallback = this.resolveRealFile(join(this.root, 'index.html'))
      if (!fallback) {
        sendText(res, 404, 'Not Found', headers)
        return
      }
      this.sendFile(req, res, fallback.filePath, fallback.stat, 'no-cache', headers)
      return
    }
    // Vite 产物里的 /assets/ 文件名带内容哈希，可以永久缓存；入口页与 PWA 探测文件必须每次校验
    const cacheControl = normalized.startsWith('/assets/')
      ? 'public, max-age=31536000, immutable'
      : extname(normalized) === '.html' || NO_CACHE_FILES.has(normalized)
        ? 'no-cache'
        : 'public, max-age=3600'
    this.sendFile(req, res, resolved.filePath, resolved.stat, cacheControl, headers)
  }

  private resolveRealFile(candidate: string): { filePath: string; stat: Stats } | undefined {
    try {
      const realTarget = realpathSync.native(candidate)
      if (!isWithin(this.root, realTarget)) return undefined
      const stat = statSync(realTarget)
      return stat.isFile() ? { filePath: realTarget, stat } : undefined
    } catch {
      return undefined
    }
  }

  private sendFile(
    req: IncomingMessage,
    res: ServerResponse,
    filePath: string,
    stat: Stats,
    cacheControl: string,
    headers: Record<string, string>
  ): void {
    const etag = `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`
    const baseHeaders = {
      ...headers,
      ETag: etag,
      'Cache-Control': cacheControl,
      'X-Content-Type-Options': 'nosniff'
    }
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, baseHeaders)
      res.end()
      return
    }
    const mime = MIME_TYPES[extname(filePath).toLowerCase()] ?? 'application/octet-stream'
    res.writeHead(200, {
      ...baseHeaders,
      'Content-Type': mime,
      'Content-Length': stat.size,
      'Last-Modified': stat.mtime.toUTCString()
    })
    if (req.method === 'HEAD') {
      res.end()
      return
    }
    pipeline(createReadStream(filePath), res, (error) => {
      if (error && !res.destroyed) res.destroy()
    })
  }
}
