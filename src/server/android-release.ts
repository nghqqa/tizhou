import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { AndroidReleaseInfo } from '../shared/server-protocol'
import { parseNumericSemver } from '../shared/version'

export const ANDROID_RELEASE_FILE_NAME = 'android-release.json'
const HEX_SHA256_RE = /^[0-9a-f]{64}$/i
const SAFE_APK_FILE_RE = /^[a-z0-9][a-z0-9._-]*\.apk$/i

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase()
  return (
    normalized === '127.0.0.1' ||
    normalized === 'localhost' ||
    normalized === '[::1]' ||
    normalized === '::1'
  )
}

function isAllowedDownloadUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim()
  if (!trimmed || /[\u0000-\u001f]/.test(trimmed)) return false
  if (trimmed.startsWith('/downloads/')) {
    return !trimmed.includes('..') && !trimmed.startsWith('//')
  }
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === 'https:') return true
    if (parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname)) return true
    return false
  } catch {
    return false
  }
}

/** 校验并归一化 Android 版本清单条目；任何核心字段不合法都返回 undefined */
export function validateAndroidReleaseInfo(value: unknown): AndroidReleaseInfo | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  if (typeof raw.version !== 'string' || !parseNumericSemver(raw.version)) return undefined
  if (typeof raw.downloadUrl !== 'string' || !isAllowedDownloadUrl(raw.downloadUrl))
    return undefined
  const rawFileName =
    typeof raw.fileName === 'string' && raw.fileName.trim()
      ? raw.fileName.trim()
      : (raw.downloadUrl.split(/[?#]/, 1)[0]?.split('/').pop() ?? '')
  if (!rawFileName || !SAFE_APK_FILE_RE.test(rawFileName)) return undefined

  const optStr = (candidate: unknown, maxLen: number): string | undefined =>
    typeof candidate === 'string' && candidate.trim()
      ? candidate.trim().slice(0, maxLen)
      : undefined

  const sha256 =
    typeof raw.sha256 === 'string' && HEX_SHA256_RE.test(raw.sha256.trim())
      ? raw.sha256.trim().toLowerCase()
      : undefined

  return {
    version: raw.version.trim(),
    fileName: rawFileName,
    downloadUrl: raw.downloadUrl.trim(),
    ...(optStr(raw.minAndroid, 64) ? { minAndroid: optStr(raw.minAndroid, 64) } : {}),
    ...(optStr(raw.sizeHint, 32) ? { sizeHint: optStr(raw.sizeHint, 32) } : {}),
    ...(sha256 ? { sha256 } : {}),
    ...(optStr(raw.releaseNotes, 4000) ? { releaseNotes: optStr(raw.releaseNotes, 4000) } : {}),
    ...(optStr(raw.publishedAt, 64) ? { publishedAt: optStr(raw.publishedAt, 64) } : {})
  }
}

export function resolveAndroidReleaseFilePath(dataDir: string, explicitPath?: string): string {
  const fromExplicit = explicitPath?.trim()
  if (fromExplicit) return fromExplicit
  const fromEnv = process.env.TIZHOU_ANDROID_RELEASE_FILE?.trim()
  if (fromEnv) return fromEnv
  return join(dataDir, ANDROID_RELEASE_FILE_NAME)
}

/** 创建带 mtime+size 轻量缓存的清单读取器：运维更新 JSON 后毫秒级热生效，文件缺失/损坏安全返回 undefined */
export function createAndroidReleaseReader(filePath: string): () => AndroidReleaseInfo | undefined {
  let cached: { mtimeMs: number; size: number; value: AndroidReleaseInfo | undefined } | undefined
  return () => {
    if (!existsSync(filePath)) {
      cached = undefined
      return undefined
    }
    try {
      const stat = statSync(filePath)
      if (!stat.isFile()) return undefined
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        return cached.value
      }
      const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'))
      const value = validateAndroidReleaseInfo(parsed)
      cached = { mtimeMs: stat.mtimeMs, size: stat.size, value }
      return value
    } catch {
      cached = undefined
      return undefined
    }
  }
}
