import { createHash } from 'node:crypto'
import {
  copyFileSync,
  createReadStream,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { packTarArchive, packTarGz, type TarPackEntry } from '../main/utils/tar-gzip'
import type { PublicBankAssetPack, PublicBankManifest } from '../shared/contracts'
import {
  ASSET_MANIFEST_FILE,
  ASSETS_DIR_NAME,
  CATALOG_FILE,
  isAssetManifest,
  isSafeManifestFile,
  type AssetManifestEntry
} from '../main/services/bank/assets'
import { openCatalog } from '../main/services/bank/catalog'
import { CliUsageError, flagString, isDirectExecution, parseCliFlags } from './cli'
import { DEFAULT_BANK_DIR } from './config'

const BUILD_REPORT_FILE = 'build-report.json'
const PUBLIC_BANK_MANIFEST_FILE = 'tizhou-public-bank.json'
const PUBLIC_BANK_PREFIX = 'tizhou-public-bank-'
/** 整包：1.0.62 及更早桌面端唯一认得的格式 */
const LEGACY_SUFFIX = '.tar.gz'
/** 题库主体包：brotli 压缩，同体积约为 gzip 的 53% */
const CORE_SUFFIX = '-core.tar.br'
/** 图片分包：未压缩 tar，形如 `-assets-00.tar` */
const ASSET_PACK_INFIX = '-assets-'
/** 单张图片按需直取的附件快照目录 */
const ASSET_SNAPSHOT_SUFFIX = '-assets'
const DEFAULT_ASSET_PACK_BYTES = 16 * 1024 * 1024
const DEFAULT_BROTLI_QUALITY = 11

export interface PackPublicBankOptions {
  /** 已构建好的服务端题库目录（含 catalog.sqlite、asset-manifest.json、assets/） */
  bankDir: string
  /** 输出目录（如 ./dist-release 或 /var/www/tizhou-downloads） */
  outDir: string
  /** 对用户展示的公共题库名称 */
  displayName?: string
  /** 是否保留同一输出目录下的旧版本公共题库文件 */
  keepOld?: boolean
  /** 同指纹产物已存在时仍然重新压缩（默认复用；仅用于产物损坏且确认无人下载过的场合） */
  repack?: boolean
  /** 是否同时产出 1.0.62 及更早桌面端使用的整包（默认 true） */
  legacyBundle?: boolean
  /** 题库主体包的 brotli 压缩质量 0-11（默认 11，体积最小） */
  brotliQuality?: number
  /** 图片分包目标体积（字节），默认 16 MiB */
  assetPackBytes?: number
  /** 是否建立单张图片按需直取的附件快照目录（同文件系统用硬链接，零额外占用） */
  assetSnapshot?: boolean
  log?: (line: string) => void
}

export interface PackPublicBankResult {
  /** 整包路径；未产出整包时为主体包路径 */
  archivePath: string
  corePath: string
  assetPackPaths: string[]
  assetSnapshotDir?: string
  manifestPath: string
  manifest: PublicBankManifest
}

interface AssetFile {
  /** 附件清单里的相对路径：`ab/<sha256>.<ext>`（快照目录按它布局，也是单图直取的 URL 路径） */
  relFile: string
  /** 归档内相对路径：`assets/ab/<sha256>.<ext>` */
  name: string
  fullPath: string
  size: number
}

/**
 * 按附件清单键序收集去重后的附件文件。
 * 多个键可能指向同一内容哈希文件，每个物理文件只进包一次。
 */
function collectAssetFiles(
  assets: Record<string, AssetManifestEntry>,
  assetsDir: string
): AssetFile[] {
  const seen = new Set<string>()
  const files: AssetFile[] = []
  for (const [key, item] of Object.entries(assets)) {
    if (!item || !isSafeManifestFile(item.file)) {
      throw new Error(`附件清单包含非法条目：${key}`)
    }
    if (seen.has(item.file)) continue
    seen.add(item.file)
    const fullPath = join(assetsDir, ...item.file.split('/'))
    const stat = lstatSync(fullPath, { throwIfNoEntry: false })
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`缺少清单引用的附件文件：${item.file}（键：${key}）`)
    }
    files.push({
      relFile: item.file,
      name: `${ASSETS_DIR_NAME}/${item.file}`,
      fullPath,
      size: stat.size
    })
  }
  return files
}

/** 按目标体积把附件顺序切成若干分包；单个超过目标体积的大图独占一个分包 */
function splitAssetPacks(files: AssetFile[], packBytes: number): AssetFile[][] {
  const groups: AssetFile[][] = []
  let current: AssetFile[] = []
  let currentBytes = 0
  const flush = (): void => {
    if (current.length > 0) groups.push(current)
    current = []
    currentBytes = 0
  }
  for (const file of files) {
    if (current.length > 0 && currentBytes + file.size > packBytes) flush()
    current.push(file)
    currentBytes += file.size
  }
  flush()
  return groups
}

/** 用硬链接把附件映射进快照目录（跨文件系统或文件系统不支持时退化为复制） */
function materializeAssetSnapshot(files: AssetFile[], snapshotDir: string): void {
  rmSync(snapshotDir, { recursive: true, force: true })
  for (const file of files) {
    const target = join(snapshotDir, ...file.relFile.split('/'))
    mkdirSync(dirname(target), { recursive: true })
    try {
      linkSync(file.fullPath, target)
    } catch {
      copyFileSync(file.fullPath, target)
    }
  }
}

/** 读取输出目录里现有的清单；不存在或损坏时返回 undefined */
function readExistingManifest(outDir: string): PublicBankManifest | undefined {
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(join(outDir, PUBLIC_BANK_MANIFEST_FILE), 'utf8')
    )
    return parsed && typeof parsed === 'object' ? (parsed as PublicBankManifest) : undefined
  } catch {
    return undefined
  }
}

async function hashExistingFile(filePath: string): Promise<{ bytes: number; sha256: string }> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filePath)) hash.update(chunk)
  return { bytes: statSync(filePath).size, sha256: hash.digest('hex') }
}

/** 删除输出目录里其它指纹版本的公共题库产物（清单文件本身保留） */
function removeOutdatedArtifacts(outDir: string, currentBase: string): number {
  let removed = 0
  for (const name of readdirSync(outDir)) {
    if (!name.startsWith(PUBLIC_BANK_PREFIX) || name === PUBLIC_BANK_MANIFEST_FILE) continue
    if (name.startsWith(currentBase)) continue
    rmSync(join(outDir, name), { recursive: true, force: true })
    removed += 1
  }
  return removed
}

/**
 * 将已构建的服务端只读题库发布为桌面端可增量获取的一组产物，全部写入 outDir：
 * - `<指纹12>-core.tar.br`：题库主体包（catalog.sqlite + asset-manifest.json + build-report.json），
 *   桌面端 1.0.63+ 只下它即可开始刷题
 * - `<指纹12>-assets-NN.tar`：图片分包，桌面端在题库可用后后台按序补齐
 * - `<指纹12>-assets/`：附件快照目录，桌面端查看题目时按需直取单张图片
 * - `<指纹12>.tar.gz`：整包，供 1.0.62 及更早桌面端使用
 * - `tizhou-public-bank.json`：清单，最后原子落盘，保证客户端不会读到指向缺失文件的清单
 */
export async function packPublicBank(
  options: PackPublicBankOptions
): Promise<PackPublicBankResult> {
  const log = options.log ?? ((line: string) => console.log(line))
  const bankDir = resolve(options.bankDir)
  const outDir = resolve(options.outDir)

  const catalogPath = join(bankDir, CATALOG_FILE)
  const assetManifestPath = join(bankDir, ASSET_MANIFEST_FILE)
  const buildReportPath = join(bankDir, BUILD_REPORT_FILE)
  const assetsDir = join(bankDir, ASSETS_DIR_NAME)

  if (!existsSync(catalogPath)) {
    throw new Error(
      `缺少 ${CATALOG_FILE}：请先执行 npm run server:build-bank 构建题库（目录 ${bankDir}）`
    )
  }
  if (!existsSync(assetManifestPath)) {
    throw new Error(`缺少 ${ASSET_MANIFEST_FILE}：${bankDir}`)
  }

  const { db, summary } = openCatalog(catalogPath)
  db.close()

  const parsedManifest: unknown = JSON.parse(readFileSync(assetManifestPath, 'utf8'))
  if (!isAssetManifest(parsedManifest)) {
    throw new Error(`附件清单格式无效：${assetManifestPath}`)
  }
  if (parsedManifest.fingerprint !== summary.fingerprint) {
    throw new Error(
      `附件清单指纹（${parsedManifest.fingerprint}）与 catalog.sqlite（${summary.fingerprint}）不一致，请重新构建题库`
    )
  }
  const assetFiles = collectAssetFiles(parsedManifest.assets, assetsDir)
  const assetBytes = assetFiles.reduce((sum, file) => sum + file.size, 0)

  const coreEntries: TarPackEntry[] = [
    { name: CATALOG_FILE, fullPath: catalogPath },
    { name: ASSET_MANIFEST_FILE, fullPath: assetManifestPath }
  ]
  if (existsSync(buildReportPath) && statSync(buildReportPath).isFile()) {
    coreEntries.push({ name: BUILD_REPORT_FILE, fullPath: buildReportPath })
  }

  const shortFp = summary.fingerprint.slice(0, 12) || 'latest'
  const base = `${PUBLIC_BANK_PREFIX}${shortFp}`
  const coreFile = `${base}${CORE_SUFFIX}`
  const legacyFile = `${base}${LEGACY_SUFFIX}`
  const snapshotName = `${base}${ASSET_SNAPSHOT_SUFFIX}`
  mkdirSync(outDir, { recursive: true })

  log(
    `[pack-public-bank] 开始发布 ${summary.questionCount} 题 / ${summary.documentCount} 文档 / ${assetFiles.length} 个附件文件（${(assetBytes / 1024 / 1024).toFixed(1)} MB）`
  )

  // 同指纹产物的 URL 是永久缓存的：同一地址的字节必须永远不变。已存在的产物一律复用，
  // 只重新计算校验和；加 --repack 才重新压缩（仅用于产物损坏且确认无人下载过的场合）。
  const repack = options.repack === true
  const existingArtifact = async (
    path: string,
    label: string
  ): Promise<{ bytes: number; sha256: string } | undefined> => {
    if (repack || !existsSync(path) || !statSync(path).isFile()) return undefined
    const hashed = await hashExistingFile(path)
    log(
      `[pack-public-bank] 复用已有的${label} ${basename(path)}（${(hashed.bytes / 1024 / 1024).toFixed(2)} MB）`
    )
    return hashed
  }

  // 1. 题库主体包
  const corePath = join(outDir, coreFile)
  const brotliQuality = options.brotliQuality ?? DEFAULT_BROTLI_QUALITY
  let core: { bytes: number; sha256: string; uncompressedBytes?: number } | undefined =
    await existingArtifact(corePath, '题库主体包')
  if (!core) {
    log(
      `[pack-public-bank] 正在压缩题库主体包（brotli 质量 ${brotliQuality}，大题库可能需要数分钟）…`
    )
    const packed = await packTarArchive({
      entries: coreEntries,
      outPath: corePath,
      codec: 'brotli',
      brotliQuality
    })
    core = {
      bytes: packed.bytes,
      sha256: packed.sha256,
      uncompressedBytes: packed.uncompressedBytes
    }
    log(
      `[pack-public-bank] 题库主体包 ${coreFile}（${(packed.bytes / 1024 / 1024).toFixed(2)} MB）`
    )
  }

  // 2. 图片分包
  const packBytes = Math.max(1024 * 1024, options.assetPackBytes ?? DEFAULT_ASSET_PACK_BYTES)
  const groups = splitAssetPacks(assetFiles, packBytes)
  // 分包序号与内容的对应关系取决于分包体积：同指纹下换体积会让已发布的分包序号错位
  const existingPackCount = readdirSync(outDir).filter(
    (name) => name.startsWith(`${base}${ASSET_PACK_INFIX}`) && name.endsWith('.tar')
  ).length
  if (!repack && existingPackCount > 0 && existingPackCount !== groups.length) {
    throw new Error(
      `同指纹的图片分包已有 ${existingPackCount} 个，按本次分包体积应拆成 ${groups.length} 个：同一指纹请保持与上次发布相同的 --asset-pack-mb`
    )
  }
  const assetPackPaths: string[] = []
  const assetPacks: PublicBankAssetPack[] = []
  for (const [index, group] of groups.entries()) {
    const id = String(index).padStart(2, '0')
    const file = `${base}${ASSET_PACK_INFIX}${id}.tar`
    const outPath = join(outDir, file)
    const groupBytes = group.reduce((sum, asset) => sum + asset.size, 0)
    const reused = await existingArtifact(outPath, `图片分包 ${id}`)
    const packed = reused
      ? { ...reused, uncompressedBytes: groupBytes }
      : await packTarArchive({ entries: group, outPath, codec: 'none' })
    assetPackPaths.push(outPath)
    assetPacks.push({
      id,
      file,
      bytes: packed.bytes,
      sha256: packed.sha256,
      uncompressedBytes: packed.uncompressedBytes,
      assetCount: group.length
    })
    if (index === groups.length - 1 || index % 10 === 9) {
      log(`[pack-public-bank] 图片分包 ${index + 1}/${groups.length} 完成`)
    }
  }

  // 3. 附件快照目录（单图按需直取）。每次都重建：硬链接代价很低，且能跟上内容有变的图片
  let assetSnapshotDir: string | undefined
  if (options.assetSnapshot !== false && assetFiles.length > 0) {
    assetSnapshotDir = join(outDir, snapshotName)
    // 快照目录开局会先清空：绝不能落在源附件目录里面或与之重合
    const assetsRoot = resolve(assetsDir)
    const snapshotRoot = resolve(assetSnapshotDir)
    if (snapshotRoot === assetsRoot || snapshotRoot.startsWith(`${assetsRoot}${sep}`)) {
      throw new Error(
        `附件快照目录不能位于源附件目录内：${snapshotRoot}（请把 --out-dir 指向别处）`
      )
    }
    materializeAssetSnapshot(assetFiles, assetSnapshotDir)
    log(`[pack-public-bank] 附件快照目录 ${snapshotName}/（${assetFiles.length} 个文件）`)
  }

  // 4. 整包（旧客户端）。同指纹整包已在时必须复用：它已被 CDN 永久缓存，字节不能变
  const legacyPath = join(outDir, legacyFile)
  let legacy: { bytes: number; sha256: string; uncompressedBytes?: number } | undefined =
    await existingArtifact(legacyPath, '旧客户端整包')
  if (!legacy) {
    if (options.legacyBundle === false) {
      throw new Error(
        `输出目录没有同指纹整包 ${legacyFile}：1.0.62 及更早桌面端将无法导入，请去掉 --no-legacy-bundle 重新发布`
      )
    }
    log('[pack-public-bank] 正在打包旧客户端整包（gzip）…')
    const packed = await packTarGz({
      entries: [...coreEntries, ...assetFiles],
      outPath: legacyPath,
      gzipLevel: 6,
      onProgress: (done, total) => {
        if (done === total || done % 5000 === 0) {
          log(`[pack-public-bank] 整包已写入 ${done}/${total} 个文件`)
        }
      }
    })
    legacy = {
      bytes: packed.bytes,
      sha256: packed.sha256,
      uncompressedBytes: packed.uncompressedBytes
    }
    log(`[pack-public-bank] 整包 ${legacyFile}（${(packed.bytes / 1024 / 1024).toFixed(2)} MB）`)
  }
  // 复用旧整包时解压体积无从得知：校验和与上一版清单一致才沿用其中登记的值，
  // 旧客户端的解包进度条才有百分比可显示
  if (legacy.uncompressedBytes === undefined) {
    const previous = readExistingManifest(outDir)
    const previousUncompressed = previous?.uncompressedBytes
    if (
      previous &&
      previous.sha256 === legacy.sha256 &&
      previous.bytes === legacy.bytes &&
      typeof previousUncompressed === 'number' &&
      Number.isInteger(previousUncompressed) &&
      previousUncompressed >= 0
    ) {
      legacy.uncompressedBytes = previousUncompressed
    }
  }

  const manifest: PublicBankManifest = {
    version: 1,
    bankId: summary.bankId,
    name: options.displayName?.trim() || '题舟公共真题库',
    fingerprint: summary.fingerprint,
    builtAt: summary.builtAt,
    questionCount: summary.questionCount,
    documentCount: summary.documentCount,
    assetCount: Object.keys(parsedManifest.assets).length,
    bundleFile: legacyFile,
    sha256: legacy.sha256,
    bytes: legacy.bytes,
    ...(legacy.uncompressedBytes ? { uncompressedBytes: legacy.uncompressedBytes } : {}),
    core: {
      file: coreFile,
      bytes: core.bytes,
      sha256: core.sha256,
      ...(core.uncompressedBytes ? { uncompressedBytes: core.uncompressedBytes } : {})
    },
    assetPacks,
    ...(assetSnapshotDir ? { assetBase: `${snapshotName}/` } : {})
  }

  const manifestPath = join(outDir, PUBLIC_BANK_MANIFEST_FILE)
  const tempManifestPath = `${manifestPath}.${process.pid}.tmp`
  writeFileSync(tempManifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  renameSync(tempManifestPath, manifestPath)

  if (!options.keepOld) {
    const removed = removeOutdatedArtifacts(outDir, base)
    if (removed > 0) log(`[pack-public-bank] 已清理 ${removed} 个旧版本公共题库产物`)
  }

  log(
    `[pack-public-bank] 完成：主体包 ${(core.bytes / 1024 / 1024).toFixed(2)} MB · 图片分包 ${assetPacks.length} 个（${(assetBytes / 1024 / 1024).toFixed(1)} MB）· 整包 ${(legacy.bytes / 1024 / 1024).toFixed(2)} MB（SHA-256 ${legacy.sha256.slice(0, 16)}…）`
  )
  return {
    archivePath: existsSync(legacyPath) ? legacyPath : corePath,
    corePath,
    assetPackPaths,
    ...(assetSnapshotDir ? { assetSnapshotDir } : {}),
    manifestPath,
    manifest
  }
}

const HELP_TEXT = `用法：npm run server:pack-public-bank -- [选项]
  --bank-dir <目录>   服务端题库产物目录（默认 ${DEFAULT_BANK_DIR}）
  --out-dir <目录>    输出目录（默认 dist-release）
  --name <名称>       桌面端展示的题库名称（默认 题舟公共真题库）
  --keep-old          保留旧指纹命名压缩包（默认覆盖后清理）
  --no-legacy-bundle  输出目录没有同指纹整包时不产出它（1.0.62 及更早桌面端将无法导入）
  --repack            同指纹产物已存在时仍重新压缩（默认复用：这些地址是永久缓存的，字节不能变）
  --brotli-quality N  题库主体包压缩质量 0-11（默认 11；仅压缩耗时不同，体积差异很小）
  --asset-pack-mb N   图片分包目标体积，单位 MiB（默认 16）
  --no-asset-snapshot 不建立单图按需直取的附件快照目录`

async function main(): Promise<void> {
  try {
    const flags = parseCliFlags(process.argv.slice(2), {
      'bank-dir': 'string',
      'out-dir': 'string',
      name: 'string',
      'keep-old': 'boolean',
      'no-legacy-bundle': 'boolean',
      repack: 'boolean',
      'brotli-quality': 'string',
      'asset-pack-mb': 'string',
      'no-asset-snapshot': 'boolean',
      help: 'boolean'
    })
    if (flags.help) {
      console.log(HELP_TEXT)
      return
    }
    const bankDir = resolve(
      flagString(flags, 'bank-dir') ?? process.env.TIZHOU_BANK_DIR ?? DEFAULT_BANK_DIR
    )
    const outDir = resolve(flagString(flags, 'out-dir') ?? 'dist-release')
    const displayName = flagString(flags, 'name')
    const rawQuality = flagString(flags, 'brotli-quality')
    const rawPackMb = flagString(flags, 'asset-pack-mb')
    const brotliQuality = rawQuality === undefined ? 11 : Number(rawQuality)
    const assetPackMb = rawPackMb === undefined ? 16 : Number(rawPackMb)
    if (!Number.isInteger(brotliQuality) || brotliQuality < 0 || brotliQuality > 11) {
      throw new CliUsageError('--brotli-quality 必须是 0 到 11 的整数')
    }
    if (!Number.isFinite(assetPackMb) || assetPackMb < 1 || assetPackMb > 512) {
      throw new CliUsageError('--asset-pack-mb 必须是 1 到 512 之间的数字')
    }
    await packPublicBank({
      bankDir,
      outDir,
      displayName,
      keepOld: Boolean(flags['keep-old']),
      legacyBundle: !flags['no-legacy-bundle'],
      repack: Boolean(flags.repack),
      brotliQuality,
      assetPackBytes: Math.round(assetPackMb * 1024 * 1024),
      assetSnapshot: !flags['no-asset-snapshot']
    })
  } catch (error) {
    if (error instanceof CliUsageError) {
      console.error(`${error.message}\n\n${HELP_TEXT}`)
      process.exitCode = 2
      return
    }
    throw error
  }
}

if (isDirectExecution(import.meta.url)) {
  void main().catch((error: unknown) => {
    console.error(error instanceof Error ? (error.stack ?? error.message) : String(error))
    process.exitCode = 1
  })
}
