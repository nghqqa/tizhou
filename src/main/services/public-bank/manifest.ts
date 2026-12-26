import type {
  PublicBankArtifact,
  PublicBankAssetPack,
  PublicBankImportStatus,
  PublicBankManifest
} from '../../../shared/contracts'

export const DEFAULT_PUBLIC_BANK_MANIFEST_URL =
  'https://tizhou.nghqqa.cn/downloads/tizhou-public-bank.json'
export const PUBLIC_BANK_META_FILE = '.tizhou-public-bank.json'
export const PUBLIC_BANKS_DIR_NAME = 'public-banks'
export const PUBLIC_BANK_STATE_META_KEY = 'public_bank_state'
export const PUBLIC_BANK_LAYOUT_META_KEY = 'public_bank_asset_layout'
export const ASSET_SYNC_PROGRESS_FILE = '.asset-sync-progress.json'
export const MAX_BUNDLE_BYTES = 2.5 * 1024 * 1024 * 1024
export const MANIFEST_FETCH_TIMEOUT_MS = 15_000
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 45_000
export const SAFE_BANK_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/i
const HEX_SHA256_RE = /^[0-9a-f]{64}$/i
const HEX_FINGERPRINT_RE = /^[0-9a-f]{16,128}$/i
// 可下载产物的文件名必须自带内容指纹：内容一变文件名就变，才能安全地永久缓存与断点续传
const SAFE_ARTIFACT_FILE_RE =
  /^tizhou-public-bank-[0-9a-f]+(?:-[a-z0-9]+)*\.(?:tar|tar\.gz|tar\.br|tar\.zst)$/
const SAFE_PACK_ID_RE = /^[a-z0-9]{1,32}$/i
const SAFE_ASSET_BASE_RE = /^[a-z0-9][a-z0-9-]*\/$/
const MAX_ASSET_PACKS = 2000
export const ASSET_FETCH_TIMEOUT_MS = 30_000
export const ASSET_FETCH_CONCURRENCY = 8

export interface PublicBankImporterOptions {
  manifestUrl?: string
  fetchImpl?: typeof fetch
  onStatusChange?: (status: PublicBankImportStatus) => void
  streamIdleTimeoutMs?: number
  /** 下载重试退避的倍率（测试时调小可加速），默认 1 */
  retryDelayScale?: number
}

// 导入时记下的线上拆分布局，落库后供后台补齐与按需取图使用
export interface PublicBankAssetLayout {
  fingerprint: string
  assetBase?: string
  assetPacks: PublicBankAssetPack[]
}

export type DownloadPlan =
  { kind: 'split'; core: PublicBankArtifact } | { kind: 'legacy'; bundle: PublicBankArtifact }

export class DownloadHttpError extends Error {
  constructor(
    readonly status: number,
    label = '公共题库包'
  ) {
    super(`下载${label}失败（HTTP ${status}）`)
    this.name = 'DownloadHttpError'
  }
}

/** 重试也救不回来的下载错误：不再退避重试，直接上报 */
export class DownloadFatalError extends Error {
  name = 'DownloadFatalError'
}

// 服务端给出的体积与清单对不上
export class DownloadSizeMismatchError extends DownloadFatalError {
  name = 'DownloadSizeMismatchError'
}

export function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase()
  return (
    normalized === '127.0.0.1' ||
    normalized === 'localhost' ||
    normalized === '[::1]' ||
    normalized === '::1'
  )
}

export function assertAllowedRemoteUrl(rawUrl: string, label: string): URL {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error(`${label}地址格式无效`)
  }
  if (parsed.protocol === 'https:') return parsed
  if (parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname)) return parsed
  throw new Error(`${label}仅支持 HTTPS 安全地址`)
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

/** 校验单个可下载产物；任何一项不合法都返回 undefined（调用方退回整包路径） */
function validateArtifact(value: unknown): PublicBankArtifact | undefined {
  if (!value || typeof value !== 'object') return undefined
  const raw = value as Record<string, unknown>
  if (typeof raw.file !== 'string' || !SAFE_ARTIFACT_FILE_RE.test(raw.file)) return undefined
  if (typeof raw.sha256 !== 'string' || !HEX_SHA256_RE.test(raw.sha256)) return undefined
  if (
    typeof raw.bytes !== 'number' ||
    !Number.isInteger(raw.bytes) ||
    raw.bytes <= 0 ||
    raw.bytes > MAX_BUNDLE_BYTES
  ) {
    return undefined
  }
  return {
    file: raw.file,
    bytes: raw.bytes,
    sha256: raw.sha256.toLowerCase(),
    ...(isNonNegativeInteger(raw.uncompressedBytes)
      ? { uncompressedBytes: raw.uncompressedBytes }
      : {})
  }
}

function validateAssetPacks(value: unknown, assetCount: number): PublicBankAssetPack[] | undefined {
  if (assetCount === 0 && (value === undefined || (Array.isArray(value) && value.length === 0))) {
    return []
  }
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_ASSET_PACKS) {
    return undefined
  }
  const ids = new Set<string>()
  const packs: PublicBankAssetPack[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object') return undefined
    const artifact = validateArtifact(item)
    const id = (item as Record<string, unknown>).id
    if (!artifact || typeof id !== 'string' || !SAFE_PACK_ID_RE.test(id) || ids.has(id)) {
      return undefined
    }
    ids.add(id)
    const assetCountVal = (item as Record<string, unknown>).assetCount
    packs.push({
      ...artifact,
      id,
      assetCount: isNonNegativeInteger(assetCountVal) ? assetCountVal : 0
    })
  }
  return packs
}

/** 校验远程公共题库清单结构与取值边界 */
export function validatePublicBankManifest(value: unknown): PublicBankManifest {
  if (!value || typeof value !== 'object') {
    throw new Error('公共题库清单格式无效')
  }
  const raw = value as Record<string, unknown>
  if (raw.version !== 1) {
    throw new Error(`公共题库清单版本不受支持：${String(raw.version ?? '')}`)
  }
  if (typeof raw.bankId !== 'string' || !SAFE_BANK_ID_RE.test(raw.bankId)) {
    throw new Error('公共题库 ID 格式不合法')
  }
  if (typeof raw.name !== 'string' || !raw.name.trim()) {
    throw new Error('公共题库名称不能为空')
  }
  if (typeof raw.fingerprint !== 'string' || !HEX_FINGERPRINT_RE.test(raw.fingerprint)) {
    throw new Error('公共题库指纹格式不合法')
  }
  if (typeof raw.builtAt !== 'string' || !raw.builtAt.trim()) {
    throw new Error('公共题库构建时间缺失')
  }
  if (
    typeof raw.questionCount !== 'number' ||
    !Number.isInteger(raw.questionCount) ||
    raw.questionCount <= 0
  ) {
    throw new Error('公共题库题目数量无效')
  }
  if (
    typeof raw.documentCount !== 'number' ||
    !Number.isInteger(raw.documentCount) ||
    raw.documentCount < 0
  ) {
    throw new Error('公共题库文档数量无效')
  }
  if (
    typeof raw.assetCount !== 'number' ||
    !Number.isInteger(raw.assetCount) ||
    raw.assetCount < 0
  ) {
    throw new Error('公共题库附件数量无效')
  }
  if (
    typeof raw.bundleFile !== 'string' ||
    !raw.bundleFile.trim() ||
    raw.bundleFile.includes('..') ||
    /[\u0000-\u001f]/.test(raw.bundleFile)
  ) {
    throw new Error('公共题库下载地址格式不合法')
  }
  if (typeof raw.sha256 !== 'string' || !HEX_SHA256_RE.test(raw.sha256)) {
    throw new Error('公共题库校验摘要格式不合法')
  }
  if (
    typeof raw.bytes !== 'number' ||
    !Number.isInteger(raw.bytes) ||
    raw.bytes <= 0 ||
    raw.bytes > MAX_BUNDLE_BYTES
  ) {
    throw new Error('公共题库压缩包体积异常或超出限制')
  }
  // 拆分布局是可选字段：任一核心字段缺省或写坏都整组退回整包路径（不能保留 core 却丢掉 assetPacks）
  const core = validateArtifact(raw.core)
  const assetPacks = core ? validateAssetPacks(raw.assetPacks, raw.assetCount) : undefined
  const assetBase =
    typeof raw.assetBase === 'string' &&
    SAFE_ASSET_BASE_RE.test(raw.assetBase) &&
    !raw.assetBase.includes('..')
      ? raw.assetBase
      : undefined
  return {
    version: 1,
    bankId: raw.bankId,
    name: raw.name.trim(),
    fingerprint: raw.fingerprint.toLowerCase(),
    builtAt: raw.builtAt.trim(),
    questionCount: raw.questionCount,
    documentCount: raw.documentCount,
    assetCount: raw.assetCount,
    bundleFile: raw.bundleFile.trim(),
    sha256: raw.sha256.toLowerCase(),
    bytes: raw.bytes,
    ...(isNonNegativeInteger(raw.uncompressedBytes)
      ? { uncompressedBytes: raw.uncompressedBytes }
      : {}),
    ...(core && assetPacks !== undefined
      ? {
          core,
          assetPacks,
          ...(assetBase ? { assetBase } : {})
        }
      : {})
  }
}

export function resolvePublicBankManifestUrl(override?: string): string {
  const configured = override?.trim() || process.env.TIZHOU_PUBLIC_BANK_URL?.trim()
  return configured || DEFAULT_PUBLIC_BANK_MANIFEST_URL
}
