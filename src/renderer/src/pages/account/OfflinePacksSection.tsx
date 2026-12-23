// 离线题包管理：下载进度、已缓存题包列表、待同步状态。只在支持离线题包的端上渲染
import { useEffect, useRef, useState } from 'react'
import { Button, Field, Select } from '@fluentui/react-components'
import {
  CloudCheckIcon,
  CloudSlashIcon,
  DownloadSimpleIcon,
  PlayIcon,
  TrashIcon
} from '@phosphor-icons/react'
import type { OfflinePack } from '@shared/server-protocol'
import { invoke } from '../../api'
import { ConfirmDialog } from '../../components/ui'
import { getOfflineStore, startOfflineStore } from '../../services/offline-store-client'
import { useAuthStore } from '../../services/auth-store'
import { getTransport } from '../../transport'
import type { OfflineSnapshot, SavedPack } from '../../services/offline-store'
import { OfflinePractice } from './OfflinePractice'

const SUBJECT_LABELS = { xingce: '行测', shenlun: '申论' } as const
const PACK_SIZES = [20, 50, 100, 200]

function formatSavedAt(iso: string): string {
  const date = new Date(iso)
  return Number.isNaN(date.getTime())
    ? iso
    : new Intl.DateTimeFormat('zh-CN', {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit'
      }).format(date)
}

export function OfflinePacksSection(): React.JSX.Element | null {
  const offlineSupported = useAuthStore((state) => state.available)
  const [storeReady, setStoreReady] = useState<boolean>(getOfflineStore() !== undefined)
  const [snapshot, setSnapshot] = useState<OfflineSnapshot | null>(null)
  const [packs, setPacks] = useState<SavedPack[] | null>(null)
  const [subject, setSubject] = useState<'xingce' | 'shenlun'>('xingce')
  const [category, setCategory] = useState('')
  const [size, setSize] = useState(String(PACK_SIZES[1]))
  const [categories, setCategories] = useState<Array<{ name: string; count: number }>>([])
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [practicing, setPracticing] = useState<OfflinePack | null>(null)
  const [pendingDelete, setPendingDelete] = useState<SavedPack | null>(null)
  const practiceRef = useRef<HTMLDivElement>(null)

  // 离线存储是异步启动的：等它就绪再订阅状态、读题包列表
  useEffect(() => {
    if (!offlineSupported) return
    let cancelled = false
    let unsubscribe: (() => void) | undefined
    void startOfflineStore().then((store) => {
      if (cancelled) return
      if (!store) {
        setStoreReady(false)
        setPacks([])
        return
      }
      setStoreReady(true)
      setSnapshot(store.snapshot)
      unsubscribe = store.subscribe(setSnapshot)
      void store.listPacks().then((list) => {
        if (!cancelled) setPacks(list)
      })
    })
    return () => {
      cancelled = true
      unsubscribe?.()
    }
  }, [offlineSupported])

  useEffect(() => {
    if (!offlineSupported) return
    let cancelled = false
    void invoke<Array<{ name: string; count: number }>>({
      method: 'vault.categories',
      params: { subject }
    })
      .then((list) => {
        if (!cancelled) setCategories(list)
      })
      .catch(() => {
        if (!cancelled) setCategories([])
      })
    return () => {
      cancelled = true
    }
  }, [offlineSupported, subject])

  // 进入练习时滚到练习区：它排在身份与恢复码之后，不滚一下用户看不到题目
  useEffect(() => {
    if (practicing) practiceRef.current?.scrollIntoView({ block: 'start' })
  }, [practicing])

  if (!offlineSupported) return null

  async function download(event: React.FormEvent): Promise<void> {
    event.preventDefault()
    const store = getOfflineStore()
    if (!store) return
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const fetchPack = getTransport().offlinePacks?.fetchPack
      if (!fetchPack) throw new Error('当前环境不支持离线题包')
      const pack = await fetchPack({
        subject,
        category: category || undefined,
        count: Number(size)
      })
      if (pack.questions.length === 0) {
        setError('这个科目与模块下暂时没有题目。')
        return
      }
      await store.savePack(pack)
      setPacks(await store.listPacks())
      setMessage(
        `已缓存 ${pack.questions.length} 题${pack.assets.length > 0 ? `，含 ${pack.assets.length} 张图片` : ''}，断网也能练。`
      )
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '题包下载失败')
    } finally {
      setBusy(false)
    }
  }

  async function remove(saved: SavedPack): Promise<void> {
    const store = getOfflineStore()
    if (!store) return
    await store.deletePack(saved.pack.packId)
    setPacks(await store.listPacks())
    setPendingDelete(null)
  }

  if (practicing)
    return (
      <div ref={practiceRef}>
        <OfflinePractice pack={practicing} onExit={() => setPracticing(null)} />
      </div>
    )

  const pending = snapshot?.pendingCount ?? 0

  return (
    <section className="section" id="offline-packs">
      <div className="section-heading">
        <div>
          <h2>离线题包</h2>
          <p>提前把一部分题目和图片存到本机，断网时照样可以刷题，联网后自动同步。</p>
        </div>
      </div>
      {storeReady ? (
        <>
          <div className="offline-status">
            <span className={`offline-pill${snapshot?.online === false ? ' is-offline' : ''}`}>
              {snapshot?.online === false ? (
                <CloudSlashIcon aria-hidden />
              ) : (
                <CloudCheckIcon aria-hidden />
              )}
              {snapshot?.online === false ? '离线' : '在线'}
            </span>
            {snapshot?.syncing ? (
              <span role="status">正在同步…</span>
            ) : pending > 0 ? (
              <span role="status">
                {pending} 条作答等待同步
                {snapshot?.online === false ? '，联网后自动回传' : ''}
              </span>
            ) : (
              <span role="status">
                已全部同步
                {snapshot?.lastSyncedAt
                  ? ` · 最近同步 ${formatSavedAt(snapshot.lastSyncedAt)}`
                  : ''}
              </span>
            )}
          </div>

          <form
            aria-labelledby="offline-download-title"
            onSubmit={(event) => void download(event)}
            className="account-form"
          >
            <h3 id="offline-download-title" className="account-form-title">
              下载题包
            </h3>
            <div className="form-grid">
              <Field label="科目">
                <Select
                  value={subject}
                  onChange={(_, data) => {
                    setSubject(data.value as 'xingce' | 'shenlun')
                    setCategory('')
                  }}
                >
                  <option value="xingce">行测</option>
                  <option value="shenlun">申论</option>
                </Select>
              </Field>
              <Field label="模块">
                <Select value={category} onChange={(_, data) => setCategory(data.value)}>
                  <option value="">全部模块（随机抽取）</option>
                  {categories.map((item) => (
                    <option key={item.name} value={item.name}>
                      {item.name}（{item.count}）
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="题量" hint="没做过的题优先">
                <Select value={size} onChange={(_, data) => setSize(data.value)}>
                  {PACK_SIZES.map((count) => (
                    <option key={count} value={String(count)}>
                      {count} 题
                    </option>
                  ))}
                </Select>
              </Field>
            </div>
            <div className="button-row" style={{ marginTop: 16 }}>
              <Button
                type="submit"
                appearance="primary"
                icon={<DownloadSimpleIcon />}
                disabled={busy || snapshot?.online === false}
              >
                {busy ? '下载中…' : '下载题包'}
              </Button>
            </div>
          </form>

          {error && (
            <p className="warning" role="alert">
              {error}
            </p>
          )}
          {message && (
            <p className="positive" role="status">
              {message}
            </p>
          )}

          <div className="offline-pack-list">
            {packs === null ? (
              <p className="muted">正在读取已缓存的题包…</p>
            ) : packs.length === 0 ? (
              <p className="account-hint">还没有缓存题包。下载后可以断网练习。</p>
            ) : (
              packs.map((saved) => (
                <div className="offline-pack-row" key={saved.pack.packId}>
                  <div className="offline-pack-row-main">
                    <strong>
                      {SUBJECT_LABELS[saved.pack.subject]}
                      {saved.pack.category ? ` · ${saved.pack.category}` : ''}
                    </strong>
                    <small>
                      {saved.pack.questions.length} 题 · {saved.pack.assets.length} 张图片 · 缓存于{' '}
                      {formatSavedAt(saved.savedAt)}
                    </small>
                  </div>
                  <Button
                    type="button"
                    appearance="primary"
                    size="small"
                    icon={<PlayIcon />}
                    onClick={() => setPracticing(saved.pack)}
                  >
                    开始练习
                  </Button>
                  <Button
                    type="button"
                    size="small"
                    icon={<TrashIcon />}
                    aria-label={`删除题包 ${SUBJECT_LABELS[saved.pack.subject]}${
                      saved.pack.category ? ` ${saved.pack.category}` : ''
                    }`}
                    onClick={() => setPendingDelete(saved)}
                  >
                    删除
                  </Button>
                </div>
              ))
            )}
          </div>

          <ConfirmDialog
            open={pendingDelete !== null}
            title="删除这个离线题包？"
            description="只删除本机缓存的题目，不影响已经同步的学习记录。"
            confirmLabel="删除题包"
            danger
            onCancel={() => setPendingDelete(null)}
            onConfirm={() => remove(pendingDelete!)}
          />
        </>
      ) : (
        <p className="account-hint">
          当前浏览器无法使用本地存储（可能是隐私模式），离线题包不可用，在线学习不受影响。
        </p>
      )}
    </section>
  )
}
