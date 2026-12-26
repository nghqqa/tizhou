import type { DatabaseSync } from 'node:sqlite'
import type { QuestionFacets } from '../../../shared/contracts'
import type { PoolDerivedCache, ShenlunQualityEntry, VaultQueryCaches } from './mappers'

/** 分库模式下全体用户共用同一份只读题库连接：派生哈希与孤题集合全进程只计算并缓存一次（<2 MB） */
export const catalogPoolDerivedCache = new WeakMap<DatabaseSync, PoolDerivedCache>()
/** 分库模式下按 catalogDb 共享 facets 与 shenlunQuality 缓存，避免每用户重复扫描题库 */
export const catalogFacetsCache = new WeakMap<DatabaseSync, Map<string, QuestionFacets>>()
export const catalogShenlunQualityCache = new WeakMap<
  DatabaseSync,
  Map<string, ShenlunQualityEntry>
>()

export function clearVaultQueryCaches(caches: VaultQueryCaches, db?: DatabaseSync): void {
  caches.facets.clear()
  caches.shenlunQuality = null
  caches.poolDerived = null
  if (db) {
    catalogPoolDerivedCache.delete(db)
    catalogFacetsCache.delete(db)
    catalogShenlunQualityCache.delete(db)
  }
}
