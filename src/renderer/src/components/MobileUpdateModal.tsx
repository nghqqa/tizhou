import { useEffect } from 'react'
import { Button, Spinner } from '@fluentui/react-components'
import { ArrowSquareOutIcon } from '@phosphor-icons/react'
import { normalizeVersionTag } from '@shared/version'
import { registerBackCloseHandler } from '../platform/capacitor-bridge'
import { useAppStore } from '../store'
import { MarkdownContent } from './MarkdownContent'

export function MobileUpdateModal(): React.JSX.Element | null {
  const mobileUpdate = useAppStore((state) => state.mobileUpdate)
  const open = useAppStore((state) => state.mobileUpdateDialogOpen)
  const setOpen = useAppStore((state) => state.setMobileUpdateDialogOpen)
  const skipVersion = useAppStore((state) => state.skipMobileUpdateVersion)
  const checkMobileUpdate = useAppStore((state) => state.checkMobileUpdate)

  useEffect(() => {
    if (!open || !mobileUpdate) return
    return registerBackCloseHandler(() => {
      setOpen(false)
      return true
    })
  }, [open, mobileUpdate, setOpen])

  if (!open || !mobileUpdate) return null

  const checking = mobileUpdate.status === 'checking'
  const isError = mobileUpdate.status === 'error'
  const isAvailable = mobileUpdate.status === 'available' && Boolean(mobileUpdate.latest)
  const latest = mobileUpdate.latest
  const latestVersionTag = normalizeVersionTag(latest?.version)
  const alreadySkipped =
    Boolean(mobileUpdate.skippedVersion) &&
    normalizeVersionTag(mobileUpdate.skippedVersion) === latestVersionTag

  return (
    <div
      className="update-modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) setOpen(false)
      }}
    >
      <div
        className="update-dialog-surface"
        role="dialog"
        aria-modal="true"
        aria-labelledby="mobile-update-dialog-title"
        data-testid="mobile-update-dialog"
      >
        <h2 id="mobile-update-dialog-title" className="update-dialog-title">
          {checking
            ? '正在检查新版本'
            : isError
              ? '检查更新失败'
              : isAvailable && latest
                ? `发现新版本 v${latestVersionTag}`
                : '检查更新'}
        </h2>
        <div className="update-dialog-body">
          {checking ? (
            <Spinner label="正在联网比对版本…" />
          ) : (
            <>
              <div className="update-dialog-meta">
                <span className="pill">当前版本 v{mobileUpdate.currentVersion}</span>
                {isAvailable && latest && (
                  <span className="pill">最新版本 v{latestVersionTag}</span>
                )}
                {isAvailable && latest?.sizeHint && <span className="pill">{latest.sizeHint}</span>}
                {isAvailable && latest?.minAndroid && (
                  <span className="pill">{latest.minAndroid}</span>
                )}
              </div>
              {isError ? (
                <p className="warning" style={{ margin: 0 }}>
                  {mobileUpdate.error}
                </p>
              ) : isAvailable && latest ? (
                <>
                  <div className="update-dialog-notes">
                    <MarkdownContent
                      content={
                        latest.releaseNotes ??
                        '本次更新包含界面与稳定性改进。请前往浏览器下载新版 APK 覆盖安装，学习记录与账号不受影响。'
                      }
                    />
                  </div>
                  <p className="muted" style={{ margin: '10px 0 0', fontSize: 12 }}>
                    点击下方按钮将调用系统浏览器下载 APK
                    安装包，下载完成后直接覆盖安装，账号与学习记录均保留。
                  </p>
                </>
              ) : (
                <p style={{ margin: 0 }}>
                  当前已是最新版本（v{mobileUpdate.currentVersion}
                  ）。题库与服务端功能已实时在线更新。
                </p>
              )}
            </>
          )}
        </div>
        <div className="update-dialog-actions">
          <Button appearance="secondary" onClick={() => setOpen(false)}>
            关闭
          </Button>
          {isError && (
            <Button
              appearance="primary"
              onClick={() => void checkMobileUpdate({ openDialog: true })}
            >
              重试
            </Button>
          )}
          {!checking && isAvailable && latest && !alreadySkipped && (
            <Button appearance="secondary" onClick={() => skipVersion(latest.version)}>
              跳过此版本
            </Button>
          )}
          {!checking && isAvailable && mobileUpdate.resolvedDownloadUrl && (
            <Button
              as="a"
              href={mobileUpdate.resolvedDownloadUrl}
              target="_blank"
              rel="noopener noreferrer"
              appearance="primary"
              data-testid="mobile-update-download-link"
              icon={<ArrowSquareOutIcon />}
            >
              前往浏览器下载
            </Button>
          )}
        </div>
      </div>
    </div>
  )
}
