import { createHash } from 'node:crypto'
import {
  createReadStream,
  createWriteStream,
  lstatSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync
} from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'
import { Transform, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip, createGzip } from 'node:zlib'
import { isWithin } from './common'

const TAR_BLOCK_SIZE = 512
const USTAR_MAGIC = 'ustar\0'
const USTAR_VERSION = '00'
const ZERO_BLOCK = Buffer.alloc(TAR_BLOCK_SIZE)

export interface TarPackEntry {
  /** 归档内的 POSIX 相对路径（以 / 分隔） */
  name: string
  /** 磁盘上的源文件路径 */
  fullPath: string
}

export interface TarPackResult {
  bytes: number
  sha256: string
  entries: number
  uncompressedBytes: number
}

export interface TarExtractLimits {
  maxEntries?: number
  maxFileBytes?: number
  maxTotalBytes?: number
}

export interface TarExtractResult {
  entries: number
  files: number
  bytes: number
}

const DEFAULT_MAX_ENTRIES = 200_000
const DEFAULT_MAX_FILE_BYTES = 512 * 1024 * 1024
const DEFAULT_MAX_TOTAL_BYTES = 2.5 * 1024 * 1024 * 1024

/** 规范化归档条目路径并拦截任何越界形式（绝对路径、盘符、..、NUL 字符） */
export function sanitizeArchiveEntryPath(rawPath: string): string {
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    throw new Error('归档条目路径为空')
  }
  if (rawPath.includes('\0')) {
    throw new Error('归档条目包含非法 NUL 字符')
  }
  const normalized = rawPath.replace(/\\/g, '/')
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error(`归档条目包含绝对路径，已拒绝：${rawPath}`)
  }
  const segments: string[] = []
  for (const part of normalized.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') {
      throw new Error(`归档条目包含上级目录穿越（..），已拒绝：${rawPath}`)
    }
    segments.push(part)
  }
  if (segments.length === 0) {
    throw new Error(`归档条目路径无效：${rawPath}`)
  }
  return segments.join('/')
}

function writeOctal(buffer: Buffer, offset: number, length: number, value: number): void {
  const digits = Math.max(0, Math.floor(value)).toString(8)
  const padded = digits.padStart(length - 1, '0')
  if (padded.length > length - 1) {
    throw new Error(`数值超出 USTAR 八进制字段上限：${value}`)
  }
  buffer.write(`${padded}\0`, offset, length, 'ascii')
}

function buildUstarHeader(params: {
  name: string
  prefix?: string
  mode: number
  size: number
  mtimeSec: number
  typeflag: string
}): Buffer {
  const header = Buffer.alloc(TAR_BLOCK_SIZE)
  const nameBuf = Buffer.from(params.name, 'utf8')
  if (nameBuf.length > 100) {
    throw new Error(`TAR 文件名超过 100 字节：${params.name}`)
  }
  nameBuf.copy(header, 0)
  writeOctal(header, 100, 8, params.mode)
  writeOctal(header, 108, 8, 0)
  writeOctal(header, 116, 8, 0)
  writeOctal(header, 124, 12, params.size)
  writeOctal(header, 136, 12, params.mtimeSec)
  header.fill(0x20, 148, 156) // 校验和占位为空格
  header.write(params.typeflag.slice(0, 1), 156, 1, 'ascii')
  header.write(USTAR_MAGIC, 257, 6, 'ascii')
  header.write(USTAR_VERSION, 263, 2, 'ascii')
  if (params.prefix) {
    const prefixBuf = Buffer.from(params.prefix, 'utf8')
    if (prefixBuf.length > 155) {
      throw new Error(`TAR 路径前缀超过 155 字节：${params.prefix}`)
    }
    prefixBuf.copy(header, 345)
  }
  let checksum = 0
  for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) checksum += header[i]!
  const chkStr = checksum.toString(8).padStart(6, '0')
  header.write(`${chkStr}\0 `, 148, 8, 'ascii')
  return header
}

function encodePaxRecord(key: string, value: string): Buffer {
  const suffix = ` ${key}=${value}\n`
  const suffixBytes = Buffer.byteLength(suffix, 'utf8')
  let total = suffixBytes + String(suffixBytes).length
  while (true) {
    const line = `${total}${suffix}`
    const actual = Buffer.byteLength(line, 'utf8')
    if (actual === total) return Buffer.from(line, 'utf8')
    total = actual
  }
}

function splitUstarPath(posixPath: string): { prefix: string; name: string } | null {
  if (Buffer.byteLength(posixPath, 'utf8') <= 100) {
    return { prefix: '', name: posixPath }
  }
  let idx = posixPath.indexOf('/')
  while (idx > 0) {
    const prefix = posixPath.slice(0, idx)
    const name = posixPath.slice(idx + 1)
    if (Buffer.byteLength(prefix, 'utf8') <= 155 && Buffer.byteLength(name, 'utf8') <= 100) {
      return { prefix, name }
    }
    idx = posixPath.indexOf('/', idx + 1)
  }
  return null
}

function buildHeadersForEntry(entryName: string, size: number, mtimeSec: number): Buffer[] {
  const needsPaxSize = size > 0o77777777777
  const split = splitUstarPath(entryName)
  if (!split || needsPaxSize) {
    const records: Buffer[] = []
    if (!split) records.push(encodePaxRecord('path', entryName))
    if (needsPaxSize) records.push(encodePaxRecord('size', String(size)))
    const paxPayload = Buffer.concat(records)
    const paxHeader = buildUstarHeader({
      name: `PaxHeader/${entryName.slice(-80)}`,
      mode: 0o644,
      size: paxPayload.length,
      mtimeSec,
      typeflag: 'x'
    })
    const paxPad =
      paxPayload.length % TAR_BLOCK_SIZE === 0
        ? Buffer.alloc(0)
        : Buffer.alloc(TAR_BLOCK_SIZE - (paxPayload.length % TAR_BLOCK_SIZE))
    const fallbackName = entryName.slice(-90)
    const mainHeader = buildUstarHeader({
      name: fallbackName,
      mode: 0o644,
      size: needsPaxSize ? 0 : size,
      mtimeSec,
      typeflag: '0'
    })
    return [paxHeader, paxPayload, paxPad, mainHeader]
  }
  return [
    buildUstarHeader({
      name: split.name,
      prefix: split.prefix || undefined,
      mode: 0o644,
      size,
      mtimeSec,
      typeflag: '0'
    })
  ]
}

async function writeChunkToStream(stream: NodeJS.WritableStream, chunk: Buffer): Promise<void> {
  if (chunk.length === 0) return
  if (!stream.write(chunk)) {
    await new Promise<void>((resolvePromise, rejectPromise) => {
      const onDrain = (): void => {
        cleanup()
        resolvePromise()
      }
      const onError = (err: Error): void => {
        cleanup()
        rejectPromise(err)
      }
      const cleanup = (): void => {
        stream.off('drain', onDrain)
        stream.off('error', onError)
      }
      stream.once('drain', onDrain)
      stream.once('error', onError)
    })
  }
}

/** 流式打包一组文件到 `.tar.gz`（原子落盘 + 返回精确字节数与 SHA-256；内存占用常驻 O(1)） */
export async function packTarGz(params: {
  entries: TarPackEntry[]
  outPath: string
  gzipLevel?: number
  onProgress?: (done: number, total: number) => void
}): Promise<TarPackResult> {
  const outPath = resolve(params.outPath)
  const tempPath = `${outPath}.${process.pid}.${Date.now()}.tmp`
  mkdirSync(dirname(outPath), { recursive: true })

  const gzip = createGzip({ level: params.gzipLevel ?? 6 })
  const hash = createHash('sha256')
  let compressedBytes = 0
  const hashMeter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      compressedBytes += chunk.length
      hash.update(chunk)
      callback(null, chunk)
    }
  })
  const fileOut = createWriteStream(tempPath)
  const pipeDone = pipeline(gzip, hashMeter, fileOut)

  let uncompressedBytes = 0
  let count = 0
  const total = params.entries.length
  try {
    for (const entry of params.entries) {
      const entryName = sanitizeArchiveEntryPath(entry.name)
      const stat = statSync(entry.fullPath)
      if (!stat.isFile()) {
        throw new Error(`只允许打包普通文件：${entry.fullPath}`)
      }
      const size = stat.size
      const mtimeSec = Math.max(0, Math.floor(stat.mtimeMs / 1000))
      for (const block of buildHeadersForEntry(entryName, size, mtimeSec)) {
        await writeChunkToStream(gzip, block)
      }
      if (size > 0) {
        let writtenForFile = 0
        await new Promise<void>((resolveFile, rejectFile) => {
          const reader = createReadStream(entry.fullPath, { highWaterMark: 256 * 1024 })
          reader.on('data', (chunk: string | Buffer) => {
            const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
            writtenForFile += buf.length
            if (!gzip.write(buf)) {
              reader.pause()
              gzip.once('drain', () => reader.resume())
            }
          })
          reader.once('end', () => {
            if (writtenForFile !== size) {
              rejectFile(
                new Error(
                  `文件打包期间大小发生变化：${entry.fullPath}（${writtenForFile} != ${size}）`
                )
              )
              return
            }
            resolveFile()
          })
          reader.once('error', rejectFile)
        })
        const rem = size % TAR_BLOCK_SIZE
        if (rem !== 0) {
          await writeChunkToStream(gzip, Buffer.alloc(TAR_BLOCK_SIZE - rem))
        }
      }
      uncompressedBytes += size
      count += 1
      if (params.onProgress && (count % 500 === 0 || count === total)) {
        params.onProgress(count, total)
      }
    }
    // TAR 标准两块全 0 尾帧
    await writeChunkToStream(gzip, ZERO_BLOCK)
    await writeChunkToStream(gzip, ZERO_BLOCK)
    gzip.end()
    await pipeDone
    renameSync(tempPath, outPath)
    return {
      bytes: compressedBytes,
      sha256: hash.digest('hex'),
      entries: count,
      uncompressedBytes
    }
  } catch (error) {
    gzip.destroy()
    await pipeDone.catch(() => {})
    rmSync(tempPath, { force: true })
    throw error
  }
}

function parseOctal(buffer: Buffer, offset: number, length: number): number {
  const raw = buffer
    .subarray(offset, offset + length)
    .toString('ascii')
    .replace(/\0.*$/, '')
    .trim()
  if (!raw) return 0
  if (!/^[0-7]+$/.test(raw)) {
    throw new Error(`TAR 头八进制字段格式非法：${raw}`)
  }
  return Number.parseInt(raw, 8)
}

function parseNullTerminatedUtf8(buffer: Buffer, offset: number, length: number): string {
  const slice = buffer.subarray(offset, offset + length)
  const zeroIdx = slice.indexOf(0)
  return (zeroIdx >= 0 ? slice.subarray(0, zeroIdx) : slice).toString('utf8')
}

function verifyHeaderChecksum(header: Buffer): void {
  const expected = parseOctal(header, 148, 8)
  let unsignedSum = 0
  for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) {
    unsignedSum += i >= 148 && i < 156 ? 0x20 : header[i]!
  }
  if (unsignedSum !== expected) {
    throw new Error(`TAR 块头校验失败（期望 ${expected}，实得 ${unsignedSum}）`)
  }
}

function parsePaxRecords(data: Buffer): { path?: string; size?: number } {
  const result: { path?: string; size?: number } = {}
  let pos = 0
  while (pos < data.length) {
    const spaceIdx = data.indexOf(0x20, pos)
    if (spaceIdx <= pos) break
    const lenStr = data.subarray(pos, spaceIdx).toString('ascii')
    const recLen = Number.parseInt(lenStr, 10)
    if (!Number.isFinite(recLen) || recLen <= 0 || pos + recLen > data.length) break
    const line = data.subarray(spaceIdx + 1, pos + recLen).toString('utf8')
    const eqIdx = line.indexOf('=')
    if (eqIdx > 0) {
      const key = line.slice(0, eqIdx)
      const val = line.slice(eqIdx + 1).replace(/\n$/, '')
      if (key === 'path') result.path = val
      else if (key === 'size') {
        const parsedSize = Number(val)
        if (Number.isFinite(parsedSize) && parsedSize >= 0) result.size = parsedSize
      }
    }
    pos += recLen
  }
  return result
}

const CHUNK_QUEUE_HIGH_WATER = 8 * 1024 * 1024
const CHUNK_QUEUE_LOW_WATER = 2 * 1024 * 1024

class ChunkQueue {
  private readonly chunks: Buffer[] = []
  private totalBuffered = 0
  private ended = false
  private error: Error | undefined
  private waiter: (() => void) | undefined
  private drainWaiter: (() => void) | undefined

  push(chunk: Buffer, onAccept: () => void): void {
    if (chunk.length > 0) {
      this.chunks.push(chunk)
      this.totalBuffered += chunk.length
    }
    this.wake()
    if (this.totalBuffered < CHUNK_QUEUE_HIGH_WATER) {
      onAccept()
      return
    }
    const prev = this.drainWaiter
    this.drainWaiter = () => {
      prev?.()
      onAccept()
    }
  }

  finish(error?: Error): void {
    this.ended = true
    if (error) this.error = error
    this.wake()
    const drain = this.drainWaiter
    this.drainWaiter = undefined
    drain?.()
  }

  private wake(): void {
    const fn = this.waiter
    this.waiter = undefined
    fn?.()
  }

  async readExact(bytes: number): Promise<Buffer | null> {
    while (this.totalBuffered < bytes) {
      if (this.error) throw this.error
      if (this.ended) {
        if (this.totalBuffered === 0) return null
        throw new Error('TAR 归档意外截断')
      }
      await new Promise<void>((resolveWait) => {
        this.waiter = resolveWait
      })
    }
    const out = Buffer.allocUnsafe(bytes)
    let copied = 0
    while (copied < bytes) {
      const head = this.chunks[0]!
      const need = bytes - copied
      if (head.length <= need) {
        head.copy(out, copied)
        copied += head.length
        this.chunks.shift()
      } else {
        head.copy(out, copied, 0, need)
        this.chunks[0] = head.subarray(need)
        copied += need
      }
    }
    this.totalBuffered -= bytes
    if (this.totalBuffered <= CHUNK_QUEUE_LOW_WATER && this.drainWaiter) {
      const drain = this.drainWaiter
      this.drainWaiter = undefined
      drain()
    }
    return out
  }
}

/**
 * 纯 Node 流式解压 `.tar.gz` 到目标目录：
 * - 严格拒绝符号链接、硬链接、设备文件与任何 `../` / 绝对路径逃逸
 * - 限制条目数、单文件体积与解压总字节数，防 gzip 炸弹
 * - 支持 USTAR prefix、PAX `x` 与 GNU `L` 长文件名
 */
export async function extractTarGz(params: {
  archivePath: string
  destDir: string
  signal?: AbortSignal
  limits?: TarExtractLimits
  onProgress?: (stats: { entries: number; files: number; bytes: number }) => void
}): Promise<TarExtractResult> {
  if (params.signal?.aborted) {
    throw new Error('导入已取消')
  }
  const destRoot = resolve(params.destDir)
  mkdirSync(destRoot, { recursive: true })
  const realDestRoot = realpathSync(destRoot)
  const maxEntries = params.limits?.maxEntries ?? DEFAULT_MAX_ENTRIES
  const maxFileBytes = params.limits?.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES
  const maxTotalBytes = params.limits?.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES

  const createdDirs = new Set<string>([realDestRoot])
  const ensureSafeDir = (dirPath: string): void => {
    const normalized = resolve(dirPath)
    if (createdDirs.has(normalized)) return
    if (!isWithin(realDestRoot, normalized)) {
      throw new Error(`解压目录越出目标路径：${dirPath}`)
    }
    const parent = dirname(normalized)
    if (parent !== normalized && parent !== realDestRoot) {
      ensureSafeDir(parent)
    }
    mkdirSync(normalized, { recursive: true })
    const stat = lstatSync(normalized)
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`目标子目录异常或存在符号链接：${normalized}`)
    }
    const real = realpathSync(normalized)
    if (!isWithin(realDestRoot, real)) {
      throw new Error(`目标子目录存在路径逃逸：${normalized}`)
    }
    createdDirs.add(normalized)
  }

  const queue = new ChunkQueue()
  const reader = createReadStream(params.archivePath, { highWaterMark: 256 * 1024 })
  const gunzip = createGunzip()
  const sink = new Writable({
    highWaterMark: 1024 * 1024,
    write(chunk: Buffer, _encoding, callback) {
      queue.push(chunk, callback)
    }
  })

  const onAbort = (): void => {
    const cancelErr = new Error('导入已取消')
    reader.destroy(cancelErr)
    gunzip.destroy(cancelErr)
    sink.destroy(cancelErr)
    queue.finish(cancelErr)
  }
  params.signal?.addEventListener('abort', onAbort, { once: true })

  const streamPromise = pipeline(reader, gunzip, sink)
    .then(() => {
      queue.finish()
    })
    .catch((err: unknown) => {
      const error = err instanceof Error ? err : new Error(String(err))
      queue.finish(error)
      throw error
    })

  let entries = 0
  let files = 0
  let totalBytes = 0
  let nextPax: { path?: string; size?: number } | undefined
  let nextGnuLongPath: string | undefined

  try {
    while (true) {
      if (params.signal?.aborted) throw new Error('导入已取消')
      const header = await queue.readExact(TAR_BLOCK_SIZE)
      if (!header) break
      if (header.every((byte) => byte === 0)) {
        nextPax = undefined
        nextGnuLongPath = undefined
        continue
      }
      verifyHeaderChecksum(header)

      const typeflag = String.fromCharCode(header[156] || 0x30)
      const headerSize = parseOctal(header, 124, 12)
      const rawName = parseNullTerminatedUtf8(header, 0, 100)
      const rawPrefix = parseNullTerminatedUtf8(header, 345, 155)
      const ustarPath = rawPrefix ? `${rawPrefix}/${rawName}` : rawName

      // PAX / GNU 长路径元数据块不落盘，仅作用于紧随其后的条目
      if (typeflag === 'x' || typeflag === 'g' || typeflag === 'L') {
        if (headerSize > 1024 * 1024) {
          throw new Error('TAR 元数据块异常过大')
        }
        const metaPayload = headerSize > 0 ? await queue.readExact(headerSize) : Buffer.alloc(0)
        if (metaPayload === null) throw new Error('TAR 元数据意外截断')
        const rem = headerSize % TAR_BLOCK_SIZE
        if (rem !== 0) {
          const pad = await queue.readExact(TAR_BLOCK_SIZE - rem)
          if (pad === null) throw new Error('TAR 元数据填充块意外截断')
        }
        if (typeflag === 'x') nextPax = parsePaxRecords(metaPayload)
        else if (typeflag === 'L') {
          nextGnuLongPath = metaPayload.toString('utf8').replace(/\0.*$/, '')
        }
        continue
      }

      const effectivePath = nextPax?.path ?? nextGnuLongPath ?? ustarPath
      const effectiveSize = nextPax?.size ?? headerSize
      nextPax = undefined
      nextGnuLongPath = undefined

      entries += 1
      if (entries > maxEntries) {
        throw new Error(`归档条目数超过上限（${maxEntries}）`)
      }
      if (effectiveSize > maxFileBytes) {
        throw new Error(`单文件体积超过上限：${effectivePath}`)
      }
      totalBytes += effectiveSize
      if (totalBytes > maxTotalBytes) {
        throw new Error(`解压总体积超过上限（${maxTotalBytes} 字节）`)
      }

      const relPath = sanitizeArchiveEntryPath(effectivePath)
      const targetPath = resolve(realDestRoot, ...relPath.split('/'))
      if (isAbsolute(relPath) || !isWithin(realDestRoot, targetPath)) {
        throw new Error(`归档条目路径越界：${effectivePath}`)
      }

      if (typeflag === '5') {
        ensureSafeDir(targetPath)
        continue
      }
      if (typeflag !== '0' && typeflag !== '\0') {
        throw new Error(`归档包含不受支持的非常规条目类型（${typeflag}）：${effectivePath}`)
      }

      ensureSafeDir(dirname(targetPath))
      await new Promise<void>((resolveWrite, rejectWrite) => {
        const out = createWriteStream(targetPath, { flags: 'w' })
        let settled = false
        const fail = (err: Error): void => {
          if (settled) return
          settled = true
          out.destroy()
          rejectWrite(err)
        }
        out.once('error', fail)
        out.once('finish', () => {
          if (settled) return
          settled = true
          resolveWrite()
        })
        void (async () => {
          try {
            let remaining = effectiveSize
            while (remaining > 0) {
              if (params.signal?.aborted) throw new Error('导入已取消')
              const toRead = Math.min(remaining, 256 * 1024)
              const chunk = await queue.readExact(toRead)
              if (chunk === null) throw new Error(`文件内容截断：${relPath}`)
              remaining -= chunk.length
              if (!out.write(chunk)) {
                await new Promise<void>((resDrain) => out.once('drain', resDrain))
              }
            }
            const rem = effectiveSize % TAR_BLOCK_SIZE
            if (rem !== 0) {
              const pad = await queue.readExact(TAR_BLOCK_SIZE - rem)
              if (pad === null) throw new Error(`文件尾块填充截断：${relPath}`)
            }
            out.end()
          } catch (err) {
            fail(err instanceof Error ? err : new Error(String(err)))
          }
        })()
      })
      files += 1
      if (params.onProgress && (files % 400 === 0 || files === 1)) {
        params.onProgress({ entries, files, bytes: totalBytes })
      }
    }
    await streamPromise
    params.onProgress?.({ entries, files, bytes: totalBytes })
    return { entries, files, bytes: totalBytes }
  } finally {
    params.signal?.removeEventListener('abort', onAbort)
    reader.destroy()
    gunzip.destroy()
    sink.destroy()
    queue.finish()
    await streamPromise.catch(() => {})
  }
}
