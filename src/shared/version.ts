export interface ParsedSemver {
  core: number[]
  prerelease: string[]
}

const NUMERIC_IDENT_RE = /^\d+$/
const PRERELEASE_IDENT_RE = /^[0-9A-Za-z-]+$/

/** 去掉版本号前缀 v/V 并修剪空白 */
export function normalizeVersionTag(version?: string): string {
  return (version ?? '').trim().replace(/^v/i, '')
}

/** 按 SemVer 2.0.0 解析主干数字与预发布标识（忽略 +build 元数据）；格式非法返回 undefined */
export function parseSemver(version?: string): ParsedSemver | undefined {
  const withoutBuild = normalizeVersionTag(version).split('+')[0] ?? ''
  if (!withoutBuild) return undefined
  const dashIndex = withoutBuild.indexOf('-')
  const corePart = dashIndex === -1 ? withoutBuild : withoutBuild.slice(0, dashIndex)
  const prePart = dashIndex === -1 ? undefined : withoutBuild.slice(dashIndex + 1)

  if (!/^\d+(?:\.\d+)*$/.test(corePart)) return undefined
  const core = corePart.split('.').map((segment) => Number(segment))
  if (core.some((n) => !Number.isInteger(n) || n < 0)) return undefined

  let prerelease: string[] = []
  if (prePart !== undefined) {
    if (!prePart) return undefined
    prerelease = prePart.split('.')
    if (prerelease.some((ident) => !ident || !PRERELEASE_IDENT_RE.test(ident))) {
      return undefined
    }
  }
  return { core, prerelease }
}

/** 提取版本号主干数字段（忽略 -preview/+meta 等后缀）；格式非法时返回 undefined */
export function parseNumericSemver(version?: string): number[] | undefined {
  return parseSemver(version)?.core
}

/** 按标准 SemVer 优先级比较版本（预发布 < 同版本正式版）：a > b 返回 1，相等返回 0，a < b 返回 -1；任一非法返回 undefined */
export function compareNumericSemver(a?: string, b?: string): -1 | 0 | 1 | undefined {
  const left = parseSemver(a)
  const right = parseSemver(b)
  if (!left || !right) return undefined

  const coreLength = Math.max(left.core.length, right.core.length)
  for (let index = 0; index < coreLength; index += 1) {
    const l = left.core[index] ?? 0
    const r = right.core[index] ?? 0
    if (l !== r) return l > r ? 1 : -1
  }

  const leftPre = left.prerelease
  const rightPre = right.prerelease
  if (leftPre.length === 0 && rightPre.length === 0) return 0
  if (leftPre.length === 0) return 1
  if (rightPre.length === 0) return -1

  const preLength = Math.min(leftPre.length, rightPre.length)
  for (let index = 0; index < preLength; index += 1) {
    const l = leftPre[index]!
    const r = rightPre[index]!
    if (l === r) continue
    const lNum = NUMERIC_IDENT_RE.test(l)
    const rNum = NUMERIC_IDENT_RE.test(r)
    if (lNum && rNum) return Number(l) > Number(r) ? 1 : -1
    if (lNum !== rNum) return lNum ? -1 : 1
    return l > r ? 1 : -1
  }
  if (leftPre.length !== rightPre.length) {
    return leftPre.length > rightPre.length ? 1 : -1
  }
  return 0
}

/** 宽松 semver 比较：a >= b 返回 true（格式异常时保守返回 false） */
export function versionGte(a: string, b: string): boolean {
  const cmp = compareNumericSemver(a, b)
  return cmp !== undefined && cmp >= 0
}

/** candidate 是否严格高于 current */
export function isNewerVersion(candidate?: string, current?: string): boolean {
  return compareNumericSemver(candidate, current) === 1
}
