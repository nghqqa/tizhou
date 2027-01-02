import type { LocalStorageCodec } from '../../hooks/useLocalStorageState'
import { STORAGE_KEYS } from '../../services/storage-keys'

// 下拉预览的优雅截断：压缩空白后在限长内回退到最近的句读，
// 没有句读可退时才硬切，始终以省略号提示有下文
export function stemPreview(stem: string, max = 60): string {
  const compact = stem.replace(/\s+/g, '')
  if (compact.length <= max) return compact
  const head = compact.slice(0, max)
  const boundary = Math.max(
    head.lastIndexOf('。'),
    head.lastIndexOf('；'),
    head.lastIndexOf('，'),
    head.lastIndexOf('、')
  )
  return (boundary > 20 ? head.slice(0, boundary + 1) : head) + '…'
}

export type ShenlunQualityFilter = 'all' | 'hide-incomplete' | 'verified'

export const SHENLUN_QUALITY_FILTER_KEY = STORAGE_KEYS.shenlunQualityFilter
export const LEGACY_SHENLUN_QUALITY_FILTER_KEY = STORAGE_KEYS.shenlunQualityFilterLegacy

/** 真实外部/线上题库默认隐藏疑似残缺题；内置仅 1 道短示例题时保留「all」以免首屏空白 */
export function defaultShenlunQualityFilter(isBuiltinVault?: boolean): ShenlunQualityFilter {
  return isBuiltinVault ? 'all' : 'hide-incomplete'
}

export function createQualityFilterCodec(
  fallback: ShenlunQualityFilter
): LocalStorageCodec<ShenlunQualityFilter> {
  return {
    parse: (raw) =>
      raw === 'all' || raw === 'hide-incomplete' || raw === 'verified' ? raw : fallback,
    serialize: (value) => value
  }
}

export const QUALITY_FILTER_CODEC: LocalStorageCodec<ShenlunQualityFilter> =
  createQualityFilterCodec('hide-incomplete')

/** 读取初始筛选档位：优先 v2；旧版仅保留用户主动选择过的「verified」，自动落盘的「all」升级为默认档 */
export function resolveInitialShenlunQualityFilter(
  storage: Pick<Storage, 'getItem'> | undefined,
  isBuiltinVault?: boolean
): ShenlunQualityFilter {
  const fallback = defaultShenlunQualityFilter(isBuiltinVault)
  try {
    const v2 = storage?.getItem(SHENLUN_QUALITY_FILTER_KEY)
    if (v2 === 'all' || v2 === 'hide-incomplete' || v2 === 'verified') return v2
    const legacy = storage?.getItem(LEGACY_SHENLUN_QUALITY_FILTER_KEY)
    if (legacy === 'verified') return 'verified'
  } catch {
    /* 忽略受限存储环境读取失败 */
  }
  return fallback
}

export const SHEET_MODE_CODEC: LocalStorageCodec<'sheet' | 'plain'> = {
  parse: (raw) => (raw === 'plain' ? 'plain' : 'sheet'),
  serialize: (value) => value
}
