/** 题库发布产物的固定文件名：server:build-bank 写入，Node 服务端启动时读取 */
export const CATALOG_FILE = 'catalog.sqlite'
export const ASSET_MANIFEST_FILE = 'asset-manifest.json'
export const ASSETS_DIR_NAME = 'assets'

/** 图片附件白名单：与桌面端 VaultService.readAssetDataUrl 的扩展名与 MIME 口径一致 */
const IMAGE_MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.jfif': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp'
}

/** 单个图片附件上限，与桌面端一致 */
export const MAX_ASSET_BYTES = 15 * 1024 * 1024

/** 附件请求被拒绝的原因：构建脚本据此分类统计，服务端据此决定状态码与日志级别 */
export type AssetPathRejectReason =
  | 'invalid' // 缺参、编码错误、格式不合法
  | 'traversal' // ..、绝对路径、盘符等越出题库的尝试
  | 'not-vault-asset' // 带协议的站外地址（http:、data: 等），不是题库附件
  | 'not-found' // 归一化成功，但清单里没有这个附件
  | 'corrupt-manifest' // 清单条目或磁盘文件不符合约定形态

/** 附件路径或清单条目不合法时抛出；status 是应回给客户端的 HTTP 状态码 */
export class AssetPathError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 500,
    readonly reason: AssetPathRejectReason
  ) {
    super(message)
    this.name = 'AssetPathError'
  }
}

export function imageMimeFor(extension: string): string | undefined {
  return IMAGE_MIME_BY_EXTENSION[extension.toLowerCase()]
}

function rejectInvalid(message: string): never {
  throw new AssetPathError(message, 400, 'invalid')
}

function rejectTraversal(message: string): never {
  throw new AssetPathError(message, 403, 'traversal')
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/

/**
 * 请求参数的形状校验：非空字符串、长度受限、不含控制字符；反斜杠统一成正斜杠。
 * 以斜杠开头是绝对路径或协议相对地址，带冒号则是盘符或协议，都不是「题库内相对路径」，按路径穿越拒绝。
 * 只做词法处理，不触碰磁盘；返回统一了分隔符的字符串。
 */
function checkRelativeShape(value: string, label: string, maxLength: number): string {
  if (typeof value !== 'string' || value.length === 0) rejectInvalid(`${label}不能为空`)
  if (value.length > maxLength) rejectInvalid(`${label}过长`)
  if (CONTROL_CHARACTERS.test(value)) rejectInvalid(`${label}包含非法字符`)
  const unified = value.replace(/\\/g, '/')
  if (unified.startsWith('/') || /^[a-zA-Z]:/.test(unified) || /^[a-z][a-z0-9+.-]*:/i.test(unified))
    rejectTraversal(`${label}必须是题库内的相对路径`)
  return unified
}

/** 来源文档路径来自题库自身的数据，必须是干净的库内相对路径：不出现任何 `..` */
function sourceDirectorySegments(sourceFilePath: string): string[] {
  const segments: string[] = []
  for (const raw of checkRelativeShape(sourceFilePath, '附件来源文档路径', 1024).split('/')) {
    if (!raw || raw === '.') continue
    if (raw === '..') rejectTraversal('附件来源文档路径不能包含上级目录引用（..）')
    segments.push(raw)
  }
  if (segments.length === 0) rejectInvalid('附件来源文档路径不能为空')
  // 来源是文件：去掉文件名后剩下它所在的目录
  segments.pop()
  return segments
}

/**
 * 把「来源文档在题库内的相对路径 + 文档里写的附件地址」归一化为附件在题库内的相对路径，
 * 这正是 asset-manifest.json 的键。解析口径与桌面端 VaultService.readAssetDataUrl 保持一致：
 * 先截掉 `?query` / `#hash` 再做一次百分号解码，带协议的地址（http:、data: 等）不是题库附件，
 * 库内的上级引用（`../attachments/x.png`）是合法写法。
 *
 * 附件地址逐段压栈解析：`..` 只在已经退到题库根目录时才算越界，越界一律按路径穿越拒绝（403）。
 * 因此本函数的返回值永远落在题库根目录之内，可以直接当作键查表，服务端绝不会拿用户输入去拼磁盘路径。
 */
export function resolveVaultAssetPath(sourceFilePath: string, assetPath: string): string {
  const stack = sourceDirectorySegments(sourceFilePath)
  if (typeof assetPath !== 'string' || assetPath.length === 0) rejectInvalid('附件路径不能为空')
  if (assetPath.length > 2048) rejectInvalid('附件路径过长')
  // 带协议的地址（http:、data: 等）不是题库附件；单字母加冒号且紧跟路径分隔符的是 Windows 盘符，按越界处理
  const looksLikeDrive = /^[a-zA-Z]:[\\/]/.test(assetPath)
  if ((!looksLikeDrive && /^[a-z][a-z0-9+.-]*:/i.test(assetPath)) || assetPath.startsWith('//'))
    throw new AssetPathError('只允许读取题库内的相对附件', 403, 'not-vault-asset')
  checkRelativeShape(assetPath, '附件路径', 2048)
  const withoutSuffix = assetPath.split(/[?#]/, 1)[0] ?? ''
  let decoded: string
  try {
    decoded = decodeURIComponent(withoutSuffix)
  } catch {
    rejectInvalid('附件路径编码无效')
  }
  for (const raw of checkRelativeShape(decoded, '附件路径', 2048).split('/')) {
    if (!raw || raw === '.') continue
    if (raw === '..') {
      if (stack.length === 0) rejectTraversal('附件路径越出题库目录（..）')
      stack.pop()
      continue
    }
    stack.push(raw)
  }
  if (stack.length === 0) rejectInvalid('附件路径不能为空')
  return stack.join('/')
}

/** 服务端清单键的形态：正斜杠、非空、无 `..`（清单由构建脚本写入，这里只做防御性校验） */
export function isSafeManifestKey(key: string): boolean {
  return (
    key.length > 0 &&
    key.length <= 1024 &&
    !key.includes('\\') &&
    !key.startsWith('/') &&
    !key.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')
  )
}

/** 清单里指向产物文件的相对路径：必须是 `assets/` 下由小写十六进制内容哈希命名的图片。
 *  服务端只会读取与这个形态完全一致的文件，其余一律当作被篡改的清单拒绝 */
const MANIFEST_FILE_PATTERN = /^[0-9a-f]{2}\/[0-9a-f]{64}\.[a-z0-9]{2,5}$/

export function isSafeManifestFile(file: string): boolean {
  return MANIFEST_FILE_PATTERN.test(file)
}

export interface AssetManifestEntry {
  /** 相对 `<out>/assets/` 的产物路径，形如 `ab/abcdef….png` */
  file: string
  mime: string
  size: number
}

export interface AssetManifest {
  version: 1
  /** 题库发布 ID（与 catalog 的 vault id 一致） */
  bankId: string
  /** 题库内容指纹（与 catalog 的 app_meta 一致），用于判断服务端是否需要重新同步题库表 */
  fingerprint: string
  builtAt: string
  /** 键为 resolveVaultAssetPath 的归一化结果，值为产物信息 */
  assets: Record<string, AssetManifestEntry>
}

export function isAssetManifest(value: unknown): value is AssetManifest {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return (
    record.version === 1 &&
    typeof record.bankId === 'string' &&
    typeof record.fingerprint === 'string' &&
    typeof record.builtAt === 'string' &&
    typeof record.assets === 'object' &&
    record.assets !== null
  )
}

const HTML_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' '
}

/** 解码 HTML 基本实体与数字实体：浏览器把 `<img src>` 交给渲染层时已是解码后的地址，构建期扫描要与之对齐 */
export function decodeHtmlEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, entity: string): string => {
    if (entity[0] === '#') {
      const hex = entity[1]?.toLowerCase() === 'x'
      const code = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10)
      // 只还原合法的 Unicode 码点，代理区与越界值保持原样
      if (
        !Number.isFinite(code) ||
        code < 0 ||
        code > 0x10ffff ||
        (code >= 0xd800 && code <= 0xdfff)
      )
        return whole
      try {
        return String.fromCodePoint(code)
      } catch {
        return whole
      }
    }
    return HTML_ENTITIES[entity.toLowerCase()] ?? whole
  })
}

// Markdown 图片：`![说明](地址 "标题")` 或允许地址含空格的尖括号写法 `![说明](<地址>)`
const MARKDOWN_IMAGE_PATTERN =
  /!\[[^\]]*]\(\s*(?:<([^<>\r\n]+)>|([^)\s]+))(?:\s+["'][^"']*["'])?\s*\)/g
const HTML_IMAGE_PATTERN = /<img\b[^>]*\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi

/**
 * 从一段会被渲染成 Markdown 的文本里取出全部图片地址（Markdown 图片语法与原始 HTML 的 `<img src>`），
 * 返回的是文档里原样书写的地址，交给 resolveVaultAssetPath 归一化。
 */
export function extractImageReferences(content: string): string[] {
  const references: string[] = []
  for (const match of content.matchAll(MARKDOWN_IMAGE_PATTERN)) {
    references.push((match[1] ?? match[2] ?? '').trim())
  }
  for (const match of content.matchAll(HTML_IMAGE_PATTERN)) {
    references.push(decodeHtmlEntities((match[1] ?? match[2] ?? match[3] ?? '').trim()))
  }
  return references.filter((reference) => reference.length > 0)
}
