import { createHash } from 'node:crypto'
import {
  createReadStream,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  type WriteStream,
  writeFileSync
} from 'node:fs'
import { join, resolve } from 'node:path'
import { ASSET_MANIFEST_FILE, ASSETS_DIR_NAME, isAssetManifest } from '../bank/assets'
import {
  ASSET_SYNC_PROGRESS_FILE,
  DownloadFatalError,
  DownloadHttpError,
  DownloadSizeMismatchError
} from './manifest'

// 单个产物的下载尝试次数上限：每次中断后从已落盘的字节续传，而不是从零重下
const DOWNLOAD_MAX_ATTEMPTS = 8
const DOWNLOAD_RETRY_BASE_DELAY_MS = 800
const DOWNLOAD_RETRY_MAX_DELAY_MS = 8_000
// 续传被服务端无视或内容校验不过时，允许从头重来的次数
const DOWNLOAD_MAX_RESTARTS = 2
// 这些状态码说明产物确实不存在，重试没有意义
const DOWNLOAD_FATAL_STATUS = new Set([403, 404, 410])
const HASHED_DOWNLOAD_PART_RE = /^\.download-[0-9a-f]{16}\.part$/

export function parseContentRange(
  header: string | null
): { start: number; end: number; total: number } | undefined {
  if (!header) return undefined
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(header.trim())
  if (!match) return undefined
  const start = Number(match[1])
  const end = Number(match[2])
  const total = Number(match[3])
  if (![start, end, total].every(Number.isSafeInteger) || start > end) return undefined
  return { start, end, total }
}

export async function sha256OfFile(filePath: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filePath)) hash.update(chunk)
  return hash.digest('hex')
}

export function fileSizeIfExists(filePath: string): number {
  try {
    const stat = lstatSync(filePath)
    return stat.isFile() ? stat.size : 0
  } catch {
    return 0
  }
}

/** 磁盘上已有且大小与归档一致的文件才算到位（半截文件会被重写） */
export function isCompleteFile(filePath: string, expectedSize: number): boolean {
  return fileSizeIfExists(filePath) === expectedSize
}

export function delayWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolveDelay, rejectDelay) => {
    if (signal.aborted) {
      rejectDelay(new Error('导入已取消'))
      return
    }
    const onAbort = (): void => {
      clearTimeout(timer)
      rejectDelay(new Error('导入已取消'))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolveDelay()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export function describeBytes(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

export function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

/** Windows 路径大小写不敏感，归一化后才能可靠地按路径去重 */
export function pathKey(filePath: string): string {
  const normalized = resolve(filePath)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

export function partFileNameForSha256(expectedSha256: string): string {
  return `.download-${expectedSha256.slice(0, 16).toLowerCase()}.part`
}

export async function closeWriteStreamSafe(
  stream: WriteStream,
  destroyFirst: boolean
): Promise<void> {
  if (stream.closed) return
  if (destroyFirst) {
    await new Promise<void>((resolveClosed) => {
      stream.once('close', () => resolveClosed())
      stream.once('error', () => resolveClosed())
      if (!stream.destroyed) stream.destroy()
    })
    return
  }
  await new Promise<void>((resolveEnd, rejectEnd) => {
    const cleanup = (): void => {
      stream.off('error', onError)
      stream.off('close', onClose)
    }
    const onError = (err: Error): void => {
      cleanup()
      rejectEnd(err)
    }
    const onClose = (): void => {
      cleanup()
      resolveEnd()
    }
    stream.once('error', onError)
    stream.once('close', onClose)
    if (!stream.writableEnded && !stream.destroyed) stream.end()
  })
}

/** 清理上一次异常中断遗留的临时目录；按内容指纹命名的断点分片保留供续传 */
export function cleanupStaleTempEntries(root: string): void {
  if (!existsSync(root)) return
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (
      entry.name.startsWith('.staging-') ||
      entry.name.startsWith('.backup-') ||
      entry.name.startsWith('.catalog-') ||
      entry.name.startsWith('.failed-') ||
      (entry.name.startsWith('.download-') && !HASHED_DOWNLOAD_PART_RE.test(entry.name))
    ) {
      rmSync(join(root, entry.name), { recursive: true, force: true })
    }
  }
}

/** 清理不再需要的下载分片文件（保留名单以外的全部移除，防旧版本残留占空间） */
export function cleanupUnusedDownloadParts(
  root: string,
  keepFileNames: Set<string> = new Set()
): void {
  if (!existsSync(root)) return
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.name.startsWith('.download-') || keepFileNames.has(entry.name)) continue
    rmSync(join(root, entry.name), { recursive: true, force: true })
  }
}

export function readAssetSyncDone(vaultDir: string, fingerprint: string): Set<string> {
  try {
    const parsed = JSON.parse(readFileSync(join(vaultDir, ASSET_SYNC_PROGRESS_FILE), 'utf8')) as {
      fingerprint?: unknown
      done?: unknown
    }
    if (parsed?.fingerprint !== fingerprint || !Array.isArray(parsed.done)) return new Set()
    return new Set(parsed.done.filter((id): id is string => typeof id === 'string'))
  } catch {
    return new Set()
  }
}

export function writeAssetSyncDone(vaultDir: string, fingerprint: string, done: Set<string>): void {
  const target = join(vaultDir, ASSET_SYNC_PROGRESS_FILE)
  const tempPath = `${target}.${process.pid}.tmp`
  writeFileSync(tempPath, `${JSON.stringify({ fingerprint, done: [...done].sort() })}\n`, 'utf8')
  renameSync(tempPath, target)
}

/** 配图全部到位后，清掉不再被附件清单引用的旧图片与残留临时文件 */
export function removeOrphanAssets(vaultDir: string): number {
  const assetsDir = join(vaultDir, ASSETS_DIR_NAME)
  let keep: Set<string>
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(vaultDir, ASSET_MANIFEST_FILE), 'utf8'))
    if (!isAssetManifest(parsed)) return 0
    keep = new Set(Object.values(parsed.assets).map((entry) => entry.file))
  } catch {
    return 0
  }
  let removed = 0
  for (const shard of readdirSync(assetsDir, { withFileTypes: true })) {
    if (!shard.isDirectory()) continue
    const shardDir = join(assetsDir, shard.name)
    for (const file of readdirSync(shardDir, { withFileTypes: true })) {
      if (!file.isFile() || keep.has(`${shard.name}/${file.name}`)) continue
      rmSync(join(shardDir, file.name), { force: true })
      removed += 1
    }
  }
  return removed
}

export interface ArtifactDownloadRuntime {
  fetchImpl: typeof fetch
  publicBanksRoot: string
  streamIdleTimeoutMs: number
  retryDelayScale: number
}

/**
 * 下载一个产物到 partPath，带断点续传与自动重试：
 * 每次断线后用 HTTP Range 从已落盘的字节继续；服务端不理会 Range、续传范围对不上或
 * 内容校验不过时从头重来（有限次）。只有明确不存在（403/404/410）或体积与清单不符才立即失败。
 */
export async function downloadPublicBankArtifact(
  runtime: ArtifactDownloadRuntime,
  params: {
    url: string
    partPath: string
    expectedBytes: number
    expectedSha256: string
    /** 取消信号：整个导入或后台补齐被取消 */
    signal: AbortSignal
    /** 每次联网尝试时取一个新的「让路」信号：它被 abort 说明这次尝试是给前台让路，不算失败 */
    interrupt?: () => AbortSignal
    /** 每次尝试前先经过它；被让路中断后等它返回再续传（前台按需取图结束时才放行） */
    resumeGate?: () => Promise<void>
    /** 状态文案里的产物名，默认「公共题库压缩包」 */
    label?: string
    onProgress?: (downloadedBytes: number) => void
  }
): Promise<void> {
  const { partPath, expectedBytes, expectedSha256, signal } = params
  const label = params.label ?? '公共题库压缩包'
  let offset = fileSizeIfExists(partPath)
  let restarts = 0
  let attempts = 0
  let lastError: unknown
  while (true) {
    if (signal.aborted) throw new Error('导入已取消')
    await params.resumeGate?.()
    if (signal.aborted) throw new Error('导入已取消')
    const link = params.interrupt?.()
    const netSignal = link ? AbortSignal.any([signal, link]) : signal
    try {
      if (offset < expectedBytes) {
        const outcome = await streamPublicBankArtifact(runtime, {
          ...params,
          signal: netSignal,
          offset
        })
        if (outcome === 'restart') {
          restarts += 1
          if (restarts > DOWNLOAD_MAX_RESTARTS) {
            throw new DownloadFatalError('服务器多次未能返回正确的续传范围，请稍后重试')
          }
          rmSync(partPath, { force: true })
          offset = 0
          continue
        }
      }
      const actualSize = fileSizeIfExists(partPath)
      const actualSha = actualSize === expectedBytes ? await sha256OfFile(partPath) : ''
      if (actualSize !== expectedBytes || actualSha !== expectedSha256.toLowerCase()) {
        restarts += 1
        if (restarts > DOWNLOAD_MAX_RESTARTS) {
          throw new DownloadFatalError(`${label} SHA-256 校验失败，可能传输受损，请重试`)
        }
        rmSync(partPath, { force: true })
        offset = 0
        continue
      }
      return
    } catch (error) {
      if (signal.aborted) throw new Error('导入已取消')
      offset = fileSizeIfExists(partPath)
      if (link?.aborted) {
        // 这次尝试是给前台按需取图让路才中断的：不算失败，回到循环顶部等让路结束后续传
        continue
      }
      if (error instanceof DownloadFatalError) {
        // 不可恢复或内容校验失败：删掉已损坏分片，防止下次继续基于坏分片续传
        rmSync(partPath, { force: true })
        throw error
      }
      if (error instanceof DownloadHttpError && DOWNLOAD_FATAL_STATUS.has(error.status)) {
        rmSync(partPath, { force: true })
        throw error
      }
      lastError = error
      attempts += 1
      if (attempts >= DOWNLOAD_MAX_ATTEMPTS) break
      await delayWithSignal(
        Math.min(DOWNLOAD_RETRY_MAX_DELAY_MS, DOWNLOAD_RETRY_BASE_DELAY_MS * 2 ** (attempts - 1)) *
          runtime.retryDelayScale,
        signal
      )
    }
  }
  throw new Error(`下载${label}失败（已重试 ${attempts} 次）：${messageOf(lastError, '网络异常')}`)
}

/** 从 offset 起续传一个产物；返回 restart 表示服务端给的续传范围对不上，需要从头再来 */
async function streamPublicBankArtifact(
  runtime: ArtifactDownloadRuntime,
  params: {
    url: string
    partPath: string
    expectedBytes: number
    signal: AbortSignal
    offset: number
    label?: string
    onProgress?: (downloadedBytes: number) => void
  }
): Promise<'complete' | 'restart'> {
  const { partPath, expectedBytes, signal } = params
  const headers: Record<string, string> = {
    Accept: 'application/octet-stream',
    'Accept-Encoding': 'identity'
  }
  if (params.offset > 0) {
    headers.Range = `bytes=${params.offset}-`
  }
  const idleAbort = new AbortController()
  const requestSignal = AbortSignal.any([signal, idleAbort.signal])
  const response = await runtime.fetchImpl(params.url, { headers, signal: requestSignal })
  if (!response.ok || !response.body) {
    void response.body?.cancel().catch(() => {})
    throw new DownloadHttpError(response.status, params.label)
  }
  let startOffset = params.offset
  if (response.status === 206) {
    const range = parseContentRange(response.headers.get('content-range'))
    if (!range || range.start !== params.offset || range.total !== expectedBytes) {
      void response.body.cancel().catch(() => {})
      return 'restart'
    }
  } else if (response.status === 200) {
    // 服务端没有理会 Range（或本来就是从 0 开始）：整包从头写，并按清单体积把关
    const declared = Number(response.headers.get('content-length'))
    if (Number.isFinite(declared) && declared > 0 && declared !== expectedBytes) {
      void response.body.cancel().catch(() => {})
      throw new DownloadSizeMismatchError(
        `下载文件大小与清单不符（期望 ${expectedBytes}，实得 ${declared}）`
      )
    }
    startOffset = 0
  } else {
    void response.body.cancel().catch(() => {})
    throw new DownloadHttpError(response.status, params.label)
  }

  mkdirSync(runtime.publicBanksRoot, { recursive: true })
  const out = createWriteStream(partPath, startOffset > 0 ? { flags: 'a' } : { flags: 'w' })
  let writeError: Error | undefined
  const onOutError = (err: Error): void => {
    writeError = err
  }
  out.once('error', onOutError)
  const reader = response.body.getReader()
  let received = 0

  const readChunkWithTimeout = async (): Promise<ReadableStreamReadResult<Uint8Array>> => {
    if (signal.aborted) throw new Error('导入已取消')
    return await new Promise<ReadableStreamReadResult<Uint8Array>>((resolveChunk, rejectChunk) => {
      let settled = false
      const cleanup = (): void => {
        clearTimeout(idleTimer)
        signal.removeEventListener('abort', onAbort)
      }
      const onAbort = (): void => {
        if (settled) return
        settled = true
        cleanup()
        rejectChunk(new Error('导入已取消'))
      }
      const idleTimer = setTimeout(() => {
        if (settled) return
        settled = true
        cleanup()
        idleAbort.abort()
        rejectChunk(new Error('下载中断（网络长时间无响应）'))
      }, runtime.streamIdleTimeoutMs)
      signal.addEventListener('abort', onAbort, { once: true })
      reader.read().then(
        (res) => {
          if (settled) return
          settled = true
          cleanup()
          resolveChunk(res)
        },
        (err) => {
          if (settled) return
          settled = true
          cleanup()
          rejectChunk(err instanceof Error ? err : new Error(String(err)))
        }
      )
    })
  }

  try {
    while (true) {
      const readResult = await readChunkWithTimeout()
      if (readResult.done) break
      const chunk = Buffer.from(readResult.value)
      received += chunk.length
      if (startOffset + received > expectedBytes) {
        throw new DownloadSizeMismatchError('下载文件超出清单声明体积，已中止以防损坏')
      }
      if (!out.write(chunk)) {
        await new Promise<void>((resolveDrain, rejectDrain) => {
          const cleanupDrain = (): void => {
            out.off('drain', onDrain)
            out.off('error', onError)
            signal.removeEventListener('abort', onAbortDrain)
          }
          const onDrain = (): void => {
            cleanupDrain()
            resolveDrain()
          }
          const onError = (error: Error): void => {
            writeError = error
            cleanupDrain()
            rejectDrain(error)
          }
          const onAbortDrain = (): void => {
            cleanupDrain()
            rejectDrain(new Error('导入已取消'))
          }
          out.once('drain', onDrain)
          out.once('error', onError)
          signal.addEventListener('abort', onAbortDrain, { once: true })
        })
      }
      params.onProgress?.(startOffset + received)
    }
    out.off('error', onOutError)
    if (writeError) {
      await closeWriteStreamSafe(out, true)
      await reader.cancel().catch(() => {})
      throw writeError
    }
    await closeWriteStreamSafe(out, false)
  } catch (error) {
    out.off('error', onOutError)
    const shouldDestroy =
      error instanceof DownloadSizeMismatchError ||
      Boolean(writeError) ||
      out.destroyed ||
      out.errored !== null
    if (shouldDestroy) {
      await closeWriteStreamSafe(out, true)
    } else {
      // 网络中断或主动取消：先刷完已收缓冲再关闭，保留完整进度供下次 Range 续传
      await closeWriteStreamSafe(out, false).catch(() => closeWriteStreamSafe(out, true))
    }
    await reader.cancel().catch(() => {})
    throw error
  }
  if (startOffset + received !== expectedBytes) {
    // 连接提前断开：已写入的字节留在分片里，下一次尝试从断点续传
    throw new Error(
      `下载未完成或大小不符（实收 ${startOffset + received} / 期望 ${expectedBytes}）`
    )
  }
  return 'complete'
}
