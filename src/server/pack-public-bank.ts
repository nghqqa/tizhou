import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { join, resolve } from 'node:path'
import { packTarGz, type TarPackEntry } from '../main/utils/tar-gzip'
import type { PublicBankManifest } from '../shared/contracts'
import {
  ASSET_MANIFEST_FILE,
  ASSETS_DIR_NAME,
  CATALOG_FILE,
  isAssetManifest,
  isSafeManifestFile
} from './bank/assets'
import { openCatalog } from './bank/catalog'
import { CliUsageError, flagString, isDirectExecution, parseCliFlags } from './cli'
import { DEFAULT_BANK_DIR } from './config'

const BUILD_REPORT_FILE = 'build-report.json'
const PUBLIC_BANK_MANIFEST_FILE = 'tizhou-public-bank.json'
const PUBLIC_BANK_PREFIX = 'tizhou-public-bank-'
const PUBLIC_BANK_SUFFIX = '.tar.gz'

export interface PackPublicBankOptions {
  /** 已构建好的服务端题库目录（含 catalog.sqlite、asset-manifest.json、assets/） */
  bankDir: string
  /** 输出目录（如 ./dist-release 或 /var/www/tizhou-downloads） */
  outDir: string
  /** 对用户展示的公共题库名称 */
  displayName?: string
  /** 是否保留同一输出目录下的旧版本公共题库压缩包 */
  keepOld?: boolean
  log?: (line: string) => void
}

function collectAssetEntries(assetsDir: string): TarPackEntry[] {
  if (!existsSync(assetsDir)) return []
  const entries: TarPackEntry[] = []
  const walk = (dir: string, relPrefix: string): void => {
    const children = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    )
    for (const child of children) {
      const fullPath = join(dir, child.name)
      const stat = lstatSync(fullPath)
      if (stat.isSymbolicLink()) {
        throw new Error(`拒绝打包附件目录中的符号链接：${fullPath}`)
      }
      const relPath = relPrefix ? `${relPrefix}/${child.name}` : child.name
      if (stat.isDirectory()) {
        walk(fullPath, relPath)
      } else if (stat.isFile()) {
        entries.push({
          name: `${ASSETS_DIR_NAME}/${relPath}`,
          fullPath
        })
      }
    }
  }
  walk(assetsDir, '')
  return entries
}

/**
 * 将已构建的服务端只读题库（catalog.sqlite + asset-manifest.json + build-report.json + assets/）
 * 打包成桌面端一键导入使用的 `.tar.gz` 离线压缩包与 `tizhou-public-bank.json` 清单。
 */
export async function packPublicBank(
  options: PackPublicBankOptions
): Promise<{ archivePath: string; manifestPath: string; manifest: PublicBankManifest }> {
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

  for (const [key, item] of Object.entries(parsedManifest.assets)) {
    if (!item || !isSafeManifestFile(item.file)) {
      throw new Error(`附件清单包含非法条目：${key}`)
    }
    const assetFile = join(assetsDir, ...item.file.split('/'))
    if (!existsSync(assetFile) || !statSync(assetFile).isFile()) {
      throw new Error(`缺少清单引用的附件文件：${item.file}（键：${key}）`)
    }
  }

  const entries: TarPackEntry[] = [
    { name: CATALOG_FILE, fullPath: catalogPath },
    { name: ASSET_MANIFEST_FILE, fullPath: assetManifestPath }
  ]
  if (existsSync(buildReportPath) && statSync(buildReportPath).isFile()) {
    entries.push({ name: BUILD_REPORT_FILE, fullPath: buildReportPath })
  }
  const assetEntries = collectAssetEntries(assetsDir)
  entries.push(...assetEntries)

  const shortFp = summary.fingerprint.slice(0, 12) || 'latest'
  const bundleFile = `${PUBLIC_BANK_PREFIX}${shortFp}${PUBLIC_BANK_SUFFIX}`
  const archivePath = join(outDir, bundleFile)
  const manifestPath = join(outDir, PUBLIC_BANK_MANIFEST_FILE)

  log(
    `[pack-public-bank] 开始打包 ${summary.questionCount} 题 / ${summary.documentCount} 文档 / ${assetEntries.length} 附件 -> ${bundleFile}`
  )
  const packed = await packTarGz({
    entries,
    outPath: archivePath,
    gzipLevel: 6,
    onProgress: (done, total) => {
      if (done === total || done % 5000 === 0) {
        log(`[pack-public-bank] 已写入 ${done}/${total} 个文件`)
      }
    }
  })

  const manifest: PublicBankManifest = {
    version: 1,
    bankId: summary.bankId,
    name: options.displayName?.trim() || '题舟公共真题库',
    fingerprint: summary.fingerprint,
    builtAt: summary.builtAt,
    questionCount: summary.questionCount,
    documentCount: summary.documentCount,
    assetCount: Object.keys(parsedManifest.assets).length,
    bundleFile,
    sha256: packed.sha256,
    bytes: packed.bytes,
    uncompressedBytes: packed.uncompressedBytes
  }

  const tempManifestPath = `${manifestPath}.${process.pid}.tmp`
  writeFileSync(tempManifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  renameSync(tempManifestPath, manifestPath)

  if (!options.keepOld && existsSync(outDir)) {
    for (const file of readdirSync(outDir)) {
      if (
        file !== bundleFile &&
        file.startsWith(PUBLIC_BANK_PREFIX) &&
        file.endsWith(PUBLIC_BANK_SUFFIX)
      ) {
        rmSync(join(outDir, file), { force: true })
      }
    }
  }

  log(
    `[pack-public-bank] 完成：${bundleFile}（${(packed.bytes / 1024 / 1024).toFixed(2)} MB，SHA-256 ${packed.sha256.slice(0, 16)}…）`
  )
  return { archivePath, manifestPath, manifest }
}

const HELP_TEXT = `用法：npm run server:pack-public-bank -- [选项]
  --bank-dir <目录>   服务端题库产物目录（默认 ${DEFAULT_BANK_DIR}）
  --out-dir <目录>    输出目录（默认 dist-release）
  --name <名称>       桌面端展示的题库名称（默认 题舟公共真题库）
  --keep-old          保留旧指纹命名压缩包（默认覆盖后清理）`

async function main(): Promise<void> {
  try {
    const flags = parseCliFlags(process.argv.slice(2), {
      'bank-dir': 'string',
      'out-dir': 'string',
      name: 'string',
      'keep-old': 'boolean',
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
    await packPublicBank({
      bankDir,
      outDir,
      displayName,
      keepOld: Boolean(flags['keep-old'])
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
