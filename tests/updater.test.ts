import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AppUpdateStatus } from '../src/shared/contracts'
import { UpdateManager } from '../src/main/services/updater'

function createFakeAutoUpdater(options?: {
  onCheck?: (emit: (event: string, payload?: unknown) => void) => Promise<null> | null
  onDownload?: (emit: (event: string, payload?: unknown) => void) => Promise<null> | null
}) {
  const listeners = new Map<string, Array<(payload?: unknown) => void>>()
  const emit = (event: string, payload?: unknown): void => {
    for (const cb of listeners.get(event) ?? []) cb(payload)
  }
  const checkForUpdates = vi.fn(async () => {
    if (options?.onCheck) return options.onCheck(emit)
    emit('checking-for-update')
    emit('update-not-available')
    return null
  })
  const downloadUpdate = vi.fn(async () => {
    if (options?.onDownload) return options.onDownload(emit)
    emit('download-progress', { percent: 55 })
    emit('update-downloaded')
    return null
  })
  const setFeedURL = vi.fn()
  const quitAndInstall = vi.fn()
  return {
    emit,
    checkForUpdates,
    downloadUpdate,
    setFeedURL,
    quitAndInstall,
    autoUpdater: {
      autoDownload: false,
      autoInstallOnAppQuit: false,
      logger: null,
      on(event: string, cb: (payload?: unknown) => void) {
        const list = listeners.get(event) ?? []
        list.push(cb)
        listeners.set(event, list)
        return this
      },
      checkForUpdates,
      downloadUpdate,
      setFeedURL,
      quitAndInstall
    }
  }
}

describe('UpdateManager', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('scheduleAutoCheck 延迟触发并在完成时推送含 releaseNotes 的状态', async () => {
    vi.useFakeTimers()
    const statuses: AppUpdateStatus[] = []
    const fake = createFakeAutoUpdater({
      onCheck: async (emit) => {
        emit('checking-for-update')
        emit('update-available', { version: '1.0.59' })
        return null
      }
    })
    const manager = new UpdateManager({
      isE2EMode: false,
      e2eScenario: 'none',
      getCurrentVersion: () => '1.0.58',
      autoUpdater: fake.autoUpdater as any,
      resolveFeed: async () => ({
        provider: 'generic',
        url: 'https://cnb.cool/nghqqa/tizhou/-/releases/download/v1.0.59',
        source: 'cnb'
      }),
      loadReleaseNotes: async (version) => `### ${version} 更新说明`,
      onStatusChange: (status) => statuses.push(status)
    })
    manager.setup()
    manager.scheduleAutoCheck(3000)

    await vi.advanceTimersByTimeAsync(2999)
    expect(fake.checkForUpdates).not.toHaveBeenCalled()
    expect(statuses).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(1)
    expect(fake.checkForUpdates).toHaveBeenCalledTimes(1)
    expect(fake.setFeedURL).toHaveBeenCalledWith({
      provider: 'generic',
      url: 'https://cnb.cool/nghqqa/tizhou/-/releases/download/v1.0.59'
    })
    expect(statuses).toHaveLength(1)
    expect(statuses[0]).toMatchObject({
      checking: false,
      available: true,
      version: '1.0.59',
      source: 'cnb',
      currentVersion: '1.0.58',
      releaseNotes: '### 1.0.59 更新说明'
    })
  })

  it('cancelScheduledCheck 与 dispose 阻止后台自动检查执行', async () => {
    vi.useFakeTimers()
    const fake = createFakeAutoUpdater()
    const manager = new UpdateManager({
      isE2EMode: false,
      e2eScenario: 'none',
      getCurrentVersion: () => '1.0.58',
      autoUpdater: fake.autoUpdater as any,
      resolveFeed: async () => ({ provider: 'github', source: 'github' }),
      loadReleaseNotes: async () => undefined
    })
    manager.setup()
    manager.scheduleAutoCheck(3000)
    manager.cancelScheduledCheck()
    await vi.advanceTimersByTimeAsync(5000)
    expect(fake.checkForUpdates).not.toHaveBeenCalled()

    manager.scheduleAutoCheck(3000)
    manager.dispose()
    await vi.advanceTimersByTimeAsync(5000)
    expect(fake.checkForUpdates).not.toHaveBeenCalled()
  })

  it('手动 check() 会取消待触发定时并复用并发检查 Promise', async () => {
    vi.useFakeTimers()
    let releaseCheck!: () => void
    const fake = createFakeAutoUpdater({
      onCheck: (emit) =>
        new Promise<null>((resolve) => {
          emit('checking-for-update')
          releaseCheck = () => {
            emit('update-available', { version: '1.0.60' })
            resolve(null)
          }
        })
    })
    const manager = new UpdateManager({
      isE2EMode: false,
      e2eScenario: 'none',
      getCurrentVersion: () => '1.0.58',
      autoUpdater: fake.autoUpdater as any,
      resolveFeed: async () => ({ provider: 'github', source: 'github' }),
      loadReleaseNotes: async () => '说明'
    })
    manager.setup()
    manager.scheduleAutoCheck(3000)

    const p1 = manager.check()
    const p2 = manager.check()
    await vi.advanceTimersByTimeAsync(5000)
    expect(fake.checkForUpdates).toHaveBeenCalledTimes(1)

    releaseCheck()
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1).toMatchObject({ checking: false, available: true, version: '1.0.60' })
    expect(r2).toMatchObject({ checking: false, available: true, version: '1.0.60' })
  })

  it('checkForUpdates() 静默返回 null 无事件时安全复位 checking=false', async () => {
    const statuses: AppUpdateStatus[] = []
    const fake = createFakeAutoUpdater({
      onCheck: async () => null
    })
    const manager = new UpdateManager({
      isE2EMode: false,
      e2eScenario: 'none',
      getCurrentVersion: () => '1.0.58',
      autoUpdater: fake.autoUpdater as any,
      resolveFeed: async () => ({ provider: 'github', source: 'github' }),
      loadReleaseNotes: async () => undefined,
      onStatusChange: (status) => statuses.push(status)
    })
    manager.setup()
    const result = await manager.check()
    expect(result.checking).toBe(false)
    expect(result.available).toBe(false)
    expect(statuses.at(-1)?.checking).toBe(false)
  })

  it('下载阶段实时推送进度且期间 check() 不覆盖下载与就绪状态', async () => {
    const statuses: AppUpdateStatus[] = []
    let finishDownload!: () => void
    const fake = createFakeAutoUpdater({
      onCheck: async (emit) => {
        emit('checking-for-update')
        emit('update-available', { version: '1.0.59' })
        return null
      },
      onDownload: (emit) =>
        new Promise<null>((resolve) => {
          emit('download-progress', { percent: 42.4 })
          finishDownload = () => {
            emit('update-downloaded')
            resolve(null)
          }
        })
    })
    const manager = new UpdateManager({
      isE2EMode: false,
      e2eScenario: 'none',
      getCurrentVersion: () => '1.0.58',
      autoUpdater: fake.autoUpdater as any,
      resolveFeed: async () => ({ provider: 'github', source: 'github' }),
      loadReleaseNotes: async () => '更新说明',
      onStatusChange: (status) => statuses.push(status)
    })
    manager.setup()
    await manager.check()
    expect(fake.checkForUpdates).toHaveBeenCalledTimes(1)

    const downloadPromise = manager.download()
    await vi.waitFor(() => {
      expect(statuses.some((s) => s.downloading && s.progress === 42)).toBe(true)
    })

    // 下载过程中调用 check() 直接返回当前状态，不再发起 checkForUpdates
    const duringDownload = await manager.check()
    expect(duringDownload.downloading).toBe(true)
    expect(fake.checkForUpdates).toHaveBeenCalledTimes(1)

    finishDownload()
    const done = await downloadPromise
    expect(done).toMatchObject({ downloading: false, downloaded: true, progress: 100 })
    expect(statuses.at(-1)).toMatchObject({ downloaded: true, progress: 100 })

    // 下载完成后 check() 同样保留 downloaded 状态
    const afterDownload = await manager.check()
    expect(afterDownload.downloaded).toBe(true)
    expect(fake.checkForUpdates).toHaveBeenCalledTimes(1)
  })

  it('检查失败后复位 checking 并广播 error，且后续重试可恢复正常', async () => {
    const statuses: AppUpdateStatus[] = []
    let shouldFail = true
    const fake = createFakeAutoUpdater({
      onCheck: async (emit) => {
        emit('checking-for-update')
        if (shouldFail) {
          const err = new Error('network timeout')
          emit('error', err)
          throw err
        }
        emit('update-not-available')
        return null
      }
    })
    const manager = new UpdateManager({
      isE2EMode: false,
      e2eScenario: 'none',
      getCurrentVersion: () => '1.0.58',
      autoUpdater: fake.autoUpdater as any,
      resolveFeed: async () => ({ provider: 'github', source: 'github' }),
      loadReleaseNotes: async () => undefined,
      onStatusChange: (status) => statuses.push(status)
    })
    manager.setup()

    const failed = await manager.check()
    expect(failed.checking).toBe(false)
    expect(failed.error).toBe('network timeout')
    expect(statuses.at(-1)?.error).toBe('network timeout')

    shouldFail = false
    const retried = await manager.check()
    expect(retried.checking).toBe(false)
    expect(retried.error).toBeUndefined()
  })
})
