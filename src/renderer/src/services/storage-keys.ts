/**
 * 渲染层 localStorage 键唯一注册表（Single Source of Truth）。
 *
 * 规则：
 * - 任何业务文件禁止裸写 `tizhou:` / `tizhou.` 本地存储键字面量（由 tests/platform-boundaries.test.ts 静态守卫强制校验）；
 * - 每个键必须显式归类 `scope`:
 *   - `'account'`：归属当前学习账号的数据（高亮、断点、个人最高分、考区筛选等），切号/退出/注销时由 clearAccountScopedLocalStorage 自动清理；
 *   - `'device'`：设备/界面偏好（排版字号、分栏开关、草稿纸位置、跳过更新版本等），切号时保留。
 */
export type LocalStorageScope = 'account' | 'device'
export type LocalStorageMatch = 'exact' | 'prefix'

export interface LocalStorageKeySpec {
  readonly key: string
  readonly scope: LocalStorageScope
  readonly match: LocalStorageMatch
}

export const LOCAL_STORAGE_REGISTRY = {
  // ---- 账号作用域（退出/注销时自动清理） ----
  xingceHighlightsPrefix: {
    key: 'tizhou:xingce-highlights:',
    scope: 'account',
    match: 'prefix'
  },
  shenlunHighlightsPrefix: {
    key: 'tizhou:shenlun-highlights:',
    scope: 'account',
    match: 'prefix'
  },
  examUncertainPrefix: {
    key: 'tizhou:exam-uncertain:',
    scope: 'account',
    match: 'prefix'
  },
  offlineProgressPrefix: {
    key: 'tizhou:offline-progress:',
    scope: 'account',
    match: 'prefix'
  },
  guestReminderDismissedDate: {
    key: 'tizhou.guestReminderDismissedDate',
    scope: 'account',
    match: 'exact'
  },
  publicBankBannerDismissedDate: {
    key: 'tizhou.publicBankBannerDismissedDate',
    scope: 'account',
    match: 'exact'
  },
  scoreEstimator: {
    key: 'tizhou.scoreEstimator.v1',
    scope: 'account',
    match: 'exact'
  },
  speedCalcBestCorrect: {
    key: 'tizhou:speed-calc-best-correct',
    scope: 'account',
    match: 'exact'
  },
  practiceRegion: {
    key: 'tizhou:practice-region',
    scope: 'account',
    match: 'exact'
  },
  examRegion: {
    key: 'tizhou:exam-region',
    scope: 'account',
    match: 'exact'
  },
  shenlunRegion: {
    key: 'tizhou:shenlun-region',
    scope: 'account',
    match: 'exact'
  },

  // ---- 设备 / 界面偏好作用域（切号时保留） ----
  mobileUpdateSkippedVersion: {
    key: 'tizhou.mobileUpdate.skippedVersion',
    scope: 'device',
    match: 'exact'
  },
  scratchpadPosition: {
    key: 'tizhou.scratchpad.position.v1',
    scope: 'device',
    match: 'exact'
  },
  scratchpadSize: {
    key: 'tizhou.scratchpad.size.v1',
    scope: 'device',
    match: 'exact'
  },
  scratchpadClearPolicy: {
    key: 'tizhou.scratchpad.clearPolicy.v1',
    scope: 'device',
    match: 'exact'
  },
  examMaterialSplit: {
    key: 'tizhou:exam-material-split',
    scope: 'device',
    match: 'exact'
  },
  examModuleOrder: {
    key: 'tizhou:exam-module-order',
    scope: 'device',
    match: 'exact'
  },
  examCardAlert: {
    key: 'tizhou:exam-card-alert',
    scope: 'device',
    match: 'exact'
  },
  practiceShowTimer: {
    key: 'tizhou:practice-show-timer',
    scope: 'device',
    match: 'exact'
  },
  practiceMaterialSplit: {
    key: 'tizhou:practice-material-split',
    scope: 'device',
    match: 'exact'
  },
  practiceRapidMode: {
    key: 'tizhou:practice-rapid-mode',
    scope: 'device',
    match: 'exact'
  },
  readingTypography: {
    key: 'tizhou:reading-typography',
    scope: 'device',
    match: 'exact'
  },
  shenlunOfficialTypography: {
    key: 'tizhou:shenlun-official-typography',
    scope: 'device',
    match: 'exact'
  },
  shenlunQualityFilter: {
    key: 'tizhou:shenlun-quality-filter-v2',
    scope: 'device',
    match: 'exact'
  },
  shenlunQualityFilterLegacy: {
    key: 'tizhou:shenlun-quality-filter',
    scope: 'device',
    match: 'exact'
  },
  shenlunSheetMode: {
    key: 'tizhou:shenlun-sheet-mode',
    scope: 'device',
    match: 'exact'
  },
  shenlunShowTimer: {
    key: 'tizhou:shenlun-show-timer',
    scope: 'device',
    match: 'exact'
  }
} as const satisfies Record<string, LocalStorageKeySpec>

export type StorageKeyName = keyof typeof LOCAL_STORAGE_REGISTRY

export const STORAGE_KEYS: {
  readonly [K in StorageKeyName]: (typeof LOCAL_STORAGE_REGISTRY)[K]['key']
} = Object.freeze(
  Object.fromEntries(
    Object.entries(LOCAL_STORAGE_REGISTRY).map(([name, spec]) => [name, spec.key])
  ) as { [K in StorageKeyName]: (typeof LOCAL_STORAGE_REGISTRY)[K]['key'] }
)

export const ACCOUNT_SCOPED_STORAGE_SPECS: readonly LocalStorageKeySpec[] = Object.freeze(
  Object.values(LOCAL_STORAGE_REGISTRY).filter((spec) => spec.scope === 'account')
)
