const DEFAULT_MAX_KEYS = 10_000

/** 固定窗口计数限流（进程内）：同一个键在窗口内最多通过 limit 次。
 *  用于访客创建、登录与恢复码认领等入口，拖慢撞库与批量刷号；服务端是单线程的，不需要加锁 */
export class RateLimiter {
  private readonly hits = new Map<string, number[]>()

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly maxKeys: number = DEFAULT_MAX_KEYS
  ) {
    if (!Number.isInteger(limit) || limit < 1) throw new Error('限流次数必须是正整数')
    if (!Number.isInteger(windowMs) || windowMs < 1) throw new Error('限流窗口必须是正整数毫秒')
    if (!Number.isInteger(maxKeys) || maxKeys < 1) throw new Error('限流容量上限必须是正整数')
  }

  allow(key: string, now = Date.now()): boolean {
    const since = now - this.windowMs
    const exists = this.hits.has(key)
    const recent = (this.hits.get(key) ?? []).filter((time) => time > since)
    if (recent.length >= this.limit) {
      if (exists) this.hits.delete(key)
      this.hits.set(key, recent)
      return false
    }
    if (!exists && this.hits.size >= this.maxKeys) {
      this.sweep(now)
      while (this.hits.size >= this.maxKeys) {
        const oldest = this.hits.keys().next().value
        if (oldest === undefined) break
        this.hits.delete(oldest)
      }
    }
    recent.push(now)
    if (exists) this.hits.delete(key)
    this.hits.set(key, recent)
    return true
  }

  /** 丢掉窗口内已经没有记录的键：长期运行时定时调用，计数表不会随来访 IP 数无限增长 */
  sweep(now = Date.now()): void {
    const since = now - this.windowMs
    for (const [key, times] of this.hits) {
      const recent = times.filter((time) => time > since)
      if (recent.length === 0) this.hits.delete(key)
      else this.hits.set(key, recent)
    }
  }

  get trackedKeys(): number {
    return this.hits.size
  }
}
