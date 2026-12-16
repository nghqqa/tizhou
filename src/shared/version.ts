/** 去掉版本号前缀 v/V 并修剪空白 */
export function normalizeVersionTag(version?: string): string {
  return (version ?? '').trim().replace(/^v/i, '')
}

/** 提取版本号主干数字段（忽略 -preview/+meta 等后缀）；格式非法时返回 undefined */
export function parseNumericSemver(version?: string): number[] | undefined {
  const cleaned = normalizeVersionTag(version).split(/[-+]/)[0] ?? ''
  if (!/^[\d.]+$/.test(cleaned)) return undefined
  const parts = cleaned.split('.').map((segment) => Number(segment))
  if (parts.some((n) => !Number.isInteger(n) || n < 0)) return undefined
  return parts
}

/** 比较数字语义版本：a > b 返回 1，a === b 返回 0，a < b 返回 -1；任一非法返回 undefined */
export function compareNumericSemver(a?: string, b?: string): -1 | 0 | 1 | undefined {
  const left = parseNumericSemver(a)
  const right = parseNumericSemver(b)
  if (!left || !right) return undefined
  const length = Math.max(left.length, right.length)
  for (let index = 0; index < length; index += 1) {
    const l = left[index] ?? 0
    const r = right[index] ?? 0
    if (l !== r) return l > r ? 1 : -1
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
