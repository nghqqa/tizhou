// 转换结果缓存：按「源文件内容哈希 + 转换器标识」复用 raw Markdown。
// 目的是跨任务复用：同一份 PDF 取消后重跑、换模式重导、或整批重灌时不再重复支付
// OCR/MarkItDown 的转换时间。全部操作 best-effort——缓存损坏按未命中处理，绝不阻塞导入。
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'
import type {
  ConversionCacheEntryStat,
  ConversionCacheStats,
  OcrQualityReport
} from '../../shared/contracts'

export interface CachedConversion {
  markdownPath: string
  ocrQuality?: OcrQualityReport
  /** 转换结果的归档目录（缓存内）：含图片与 _pages.json / _regions.json 等 sidecar；
   *  逐页 OCR 的归档可能只有页清单。命中时由调用方复制回任务内该源文件自己的 raw/<sourceId>/images */
  imagesDir?: string
}

interface CacheMeta {
  converter: string
  sourceName: string
  sourceSize: number
  createdAt: string
  ocrQuality?: OcrQualityReport
}

async function sha256File(path: string): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(path)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolvePromise(hash.digest('hex')))
  })
}

function directoryHasFiles(path: string): boolean {
  try {
    return readdirSync(path).length > 0
  } catch {
    return false
  }
}

function directoryBytes(path: string): number {
  try {
    let total = 0
    for (const name of readdirSync(path)) {
      try {
        total += statSync(join(path, name)).size
      } catch {
        /* 忽略瞬时不可读条目 */
      }
    }
    return total
  } catch {
    return 0
  }
}

export type CacheEntryStat = ConversionCacheEntryStat

export type CacheStats = ConversionCacheStats

export class ConversionCache {
  constructor(
    private readonly directory: string,
    private readonly maxBytes = 1024 * 1024 * 1024
  ) {
    try {
      mkdirSync(directory, { recursive: true })
      this.evict()
    } catch {
      // 缓存目录不可用时退化为无缓存模式，fetch/store 会继续静默失败
    }
  }

  /** 缓存清单：条目、来源、转换器、体积（供工坊展示与定向清理） */
  stats(): CacheStats {
    const entries: CacheEntryStat[] = []
    let names: string[] = []
    try {
      names = readdirSync(this.directory)
    } catch {
      return { entries: [], totalBytes: 0 }
    }
    let totalBytes = 0
    for (const name of names) {
      if (!name.endsWith('.json') || name.endsWith('-images')) continue
      const key = name.slice(0, -5)
      try {
        const meta = JSON.parse(readFileSync(join(this.directory, name), 'utf8')) as CacheMeta
        const mdBytes = statSync(join(this.directory, `${key}.md`)).size
        const imageBytes = directoryBytes(join(this.directory, `${key}-images`))
        const bytes = mdBytes + imageBytes
        totalBytes += bytes
        entries.push({
          key,
          sourceName: meta.sourceName ?? '',
          converter: meta.converter ?? '',
          bytes,
          createdAt: meta.createdAt ?? '',
          hasImages: imageBytes > 0
        })
      } catch {
        /* 元数据损坏的条目跳过不计 */
      }
    }
    entries.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    return { entries, totalBytes }
  }

  /** 清空缓存；指定 sourceName 时只清除该来源文件的条目（按缓存元数据的来源名精确匹配） */
  clear(sourceName?: string): { removed: number } {
    let names: string[] = []
    try {
      names = readdirSync(this.directory)
    } catch {
      return { removed: 0 }
    }
    let removed = 0
    for (const name of names) {
      if (!name.endsWith('.md')) continue
      const key = name.slice(0, -3)
      try {
        if (sourceName !== undefined) {
          const metaPath = join(this.directory, `${key}.json`)
          if (!existsSync(metaPath)) continue
          const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as CacheMeta
          if (meta.sourceName !== sourceName) continue
        }
        rmSync(join(this.directory, `${key}.md`), { force: true })
        rmSync(join(this.directory, `${key}.json`), { force: true })
        rmSync(join(this.directory, `${key}-images`), { recursive: true, force: true })
        removed += 1
      } catch {
        /* 单条清理失败不影响其余条目 */
      }
    }
    return { removed }
  }

  // converter 由调用方拼接版本信息（如 markitdown@0.1.6 / ocr@<模型包组合>），
  // 转换器升级通过键变化天然使旧条目失效。
  async fetch(sourcePath: string, converter: string): Promise<CachedConversion | undefined> {
    try {
      const key = await this.keyFor(sourcePath, converter)
      const markdownPath = join(this.directory, `${key}.md`)
      const metaPath = join(this.directory, `${key}.json`)
      if (!existsSync(markdownPath) || !existsSync(metaPath)) return undefined
      const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as CacheMeta
      if (meta.converter !== converter) return undefined
      const imagesArchive = join(this.directory, `${key}-images`)
      if (converter.startsWith('structured@')) {
        // 结构解析的 markdown 引用 images/ 附件：质量报告须带 structured 标记、图片归档必须存在。
        // 历史缺陷条目（OCR 兜底错存、或只存了 md 没存图片）视为未命中并清除，让下次导入重转
        if (meta.ocrQuality?.structured !== true || !directoryHasFiles(imagesArchive)) {
          try {
            rmSync(markdownPath, { force: true })
            rmSync(metaPath, { force: true })
            rmSync(imagesArchive, { recursive: true, force: true })
          } catch {
            /* 清理失败按未命中处理 */
          }
          return undefined
        }
        return { markdownPath, ocrQuality: meta.ocrQuality, imagesDir: imagesArchive }
      }
      // 逐页 OCR 的归档目录里只有 _pages.json 页清单（没有图片）：命中时同样带回，
      // 否则任务目录 raw/images 缺页清单，「行 → 页」映射与来源页证据随缓存命中而丢失
      if (converter.startsWith('ocr@') && existsSync(imagesArchive)) {
        return { markdownPath, ocrQuality: meta.ocrQuality, imagesDir: imagesArchive }
      }
      return { markdownPath, ocrQuality: meta.ocrQuality }
    } catch {
      return undefined
    }
  }

  async store(
    sourcePath: string,
    converter: string,
    markdownSourcePath: string,
    ocrQuality?: OcrQualityReport,
    imagesDir?: string
  ): Promise<void> {
    try {
      const key = await this.keyFor(sourcePath, converter)
      const info = statSync(sourcePath)
      const meta: CacheMeta = {
        converter,
        sourceName: sourcePath.split(/[\\/]/).pop() ?? '',
        sourceSize: info.size,
        createdAt: new Date().toISOString(),
        ...(ocrQuality ? { ocrQuality } : {})
      }
      writeFileSync(join(this.directory, `${key}.json`), JSON.stringify(meta, null, 2), 'utf8')
      copyFileSync(markdownSourcePath, join(this.directory, `${key}.md`))
      if (imagesDir && directoryHasFiles(imagesDir)) {
        // 结构解析的图片随行归档：缓存命中时原样复制回任务目录，否则 markdown 引用会悬空
        const archive = join(this.directory, `${key}-images`)
        rmSync(archive, { recursive: true, force: true })
        mkdirSync(archive, { recursive: true })
        for (const name of readdirSync(imagesDir)) {
          copyFileSync(join(imagesDir, name), join(archive, name))
        }
      }
      this.evict()
    } catch {
      // 缓存写入失败不影响任务本身
    }
  }

  private async keyFor(sourcePath: string, converter: string): Promise<string> {
    const contentHash = await sha256File(sourcePath)
    return createHash('sha256')
      .update(`${converter}\u0000${contentHash}`)
      .digest('hex')
      .slice(0, 32)
  }

  // 容量控制：超出上限按 .md 的 mtime 从旧到新删除（连带元数据）
  private evict(): void {
    let names: string[]
    try {
      names = readdirSync(this.directory)
    } catch {
      return
    }
    type Entry = { key: string; bytes: number; mtimeMs: number }
    const entries: Entry[] = []
    for (const name of names) {
      if (!name.endsWith('.md')) continue
      try {
        const info = statSync(join(this.directory, name))
        const key = name.slice(0, -3)
        entries.push({
          key,
          bytes: info.size + directoryBytes(join(this.directory, `${key}-images`)),
          mtimeMs: info.mtimeMs
        })
      } catch {
        /* 忽略瞬时不可读条目 */
      }
    }
    let total = entries.reduce((sum, entry) => sum + entry.bytes, 0)
    if (total <= this.maxBytes) return
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs)
    for (const entry of entries) {
      if (total <= this.maxBytes) break
      const mdPath = join(this.directory, `${entry.key}.md`)
      const metaPath = join(this.directory, `${entry.key}.json`)
      try {
        total -= entry.bytes
        rmSync(mdPath, { force: true })
        rmSync(metaPath, { force: true })
        rmSync(join(this.directory, `${entry.key}-images`), { recursive: true, force: true })
      } catch {
        /* 下次 evict 再试 */
      }
    }
  }
}
