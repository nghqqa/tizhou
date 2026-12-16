import { Button, ProgressBar } from '@fluentui/react-components'
import {
  ArrowClockwiseIcon,
  DownloadSimpleIcon,
  FolderOpenIcon,
  WrenchIcon
} from '@phosphor-icons/react'
import type { PublicBankImportStatus, VaultInfo, VaultSnapshotInfo } from '@shared/contracts'
import { formatBytes, formatFullDate } from '../../api'
import { Section, StatusDot } from '../../components/ui'
import { useAppStore } from '../../store'
import { getCapabilities } from '../../transport'

interface VaultManagementSectionProps {
  activeVault: VaultInfo
  vaults: VaultInfo[]
  snapshots: VaultSnapshotInfo[]
  busy: boolean
  showWarnings: boolean
  onToggleWarnings: () => void
  onClearWarnings: () => void
  onConnectVault: () => void
  onReindex: () => void
  onNormalizeRegions: () => void
  onSwitchVault: (vaultId: string) => void
  onRequestRollback: (snapshotId: string) => void
  publicBankStatus?: PublicBankImportStatus
  onImportPublicBank?: (force?: boolean) => void
  onCancelPublicBankImport?: () => void
  onCheckPublicBankUpdate?: () => void
}

export function VaultManagementSection({
  activeVault,
  vaults,
  snapshots,
  busy,
  showWarnings,
  onToggleWarnings,
  onClearWarnings,
  onConnectVault,
  onReindex,
  onNormalizeRegions,
  onSwitchVault,
  onRequestRollback,
  publicBankStatus,
  onImportPublicBank,
  onCancelPublicBankImport,
  onCheckPublicBankUpdate
}: VaultManagementSectionProps): React.JSX.Element {
  // 本地目录管理类操作只在桌面端可用；网页端题库由服务端发布，只展示只读信息
  const desktopVault = getCapabilities().localVault
  // 网页端的题库发布信息来自服务端 bootstrap 的运行时标记（桌面端没有这个字段）
  const bank = useAppStore((state) => state.data?.runtime?.bank)
  return (
    <Section
      title="Markdown 知识库"
      description={
        desktopVault
          ? '当前活动知识库会作为训练、阅读和申论题目的唯一内容来源。'
          : '题库由题舟服务端统一发布，发布后这里自动更新。'
      }
    >
      <ul className="data-list">
        <li className="data-row">
          <div>
            <strong>
              {activeVault.name}
              {desktopVault && activeVault.readOnly && !activeVault.isBuiltin && (
                <span className="pill" style={{ marginLeft: 8 }}>
                  只读公共库
                </span>
              )}
            </strong>
            {/* 网页端不暴露服务器上的目录路径，改为展示题库发布 ID */}
            {desktopVault ? (
              <span title={activeVault.path}>{activeVault.path}</span>
            ) : (
              <span>只读题库 · 发布 ID {bank?.id ?? activeVault.id}</span>
            )}
          </div>
          <StatusDot status={activeVault.warnings.length ? 'warning' : 'ok'} />
        </li>
        <li className="data-row">
          <div>
            <strong>索引内容</strong>
            <span>
              {activeVault.questionCount} 题 · {activeVault.documentCount} 文档
            </span>
          </div>
          <span>{formatFullDate(activeVault.lastIndexedAt)}</span>
        </li>
      </ul>
      {activeVault.warnings.length > 0 && (
        <div className="answer-panel" style={{ marginBottom: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <p className="warning" style={{ margin: 0, flex: 1 }}>
              ⚠ {activeVault.warnings.length} 条索引警告（重复 ID 等不影响使用，重新索引后刷新）
            </p>
            <Button size="small" onClick={onToggleWarnings}>
              {showWarnings ? '收起' : '查看'}
            </Button>
            {/* 清除警告要写回服务端题库状态，仅桌面端提供 */}
            {desktopVault && (
              <Button size="small" appearance="subtle" disabled={busy} onClick={onClearWarnings}>
                清除
              </Button>
            )}
          </div>
          {showWarnings && (
            <div className="data-list-scroll" style={{ marginTop: 8 }}>
              {activeVault.warnings.slice(0, 20).map((warning) => (
                <p key={warning} className="warning" style={{ margin: '4px 0', fontSize: 11 }}>
                  {warning}
                </p>
              ))}
              {activeVault.warnings.length > 20 && (
                <p className="muted" style={{ fontSize: 11 }}>
                  …还有 {activeVault.warnings.length - 20} 条
                </p>
              )}
            </div>
          )}
        </div>
      )}
      {desktopVault && (
        <>
          <div className="answer-panel" style={{ marginTop: 12 }} data-testid="public-bank-card">
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
                flexWrap: 'wrap'
              }}
            >
              <div>
                <strong style={{ fontSize: 13 }}>线上公共真题库</strong>
                <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>
                  {publicBankStatus?.installedBank
                    ? `已导入 ${publicBankStatus.installedBank.questionCount} 题 · ${publicBankStatus.installedBank.documentCount} 文档（指纹 ${publicBankStatus.installedBank.fingerprint.slice(0, 8)}）`
                    : publicBankStatus?.remoteManifest
                      ? `线上最新：${publicBankStatus.remoteManifest.questionCount} 题 · ${publicBankStatus.remoteManifest.documentCount} 文档（题库主体约 ${formatBytes(publicBankStatus.remoteManifest.core?.bytes ?? publicBankStatus.remoteManifest.bytes)}，配图后台补齐）`
                      : '下载题库主体即可开始刷题，线上 7 万+ 行测/申论真题与知识方法文档的配图随后在后台自动补齐，导入后离线可用'}
                </div>
              </div>
              {publicBankStatus?.updateAvailable ? (
                <span className="pill is-warning">有新版本</span>
              ) : publicBankStatus?.installed ? (
                <span className="pill">已导入</span>
              ) : null}
            </div>
            {publicBankStatus?.running && (
              <div style={{ marginTop: 10 }}>
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    fontSize: 12,
                    marginBottom: 4
                  }}
                >
                  <span>{publicBankStatus.message ?? '正在导入公共题库…'}</span>
                  {publicBankStatus.downloadedBytes !== undefined && publicBankStatus.totalBytes ? (
                    <span>
                      {formatBytes(publicBankStatus.downloadedBytes)} /{' '}
                      {formatBytes(publicBankStatus.totalBytes)}
                    </span>
                  ) : typeof publicBankStatus.progress === 'number' ? (
                    <span>{publicBankStatus.progress}%</span>
                  ) : null}
                </div>
                <ProgressBar
                  value={
                    typeof publicBankStatus.progress === 'number'
                      ? publicBankStatus.progress / 100
                      : undefined
                  }
                />
              </div>
            )}
            {publicBankStatus?.assetSync &&
              !publicBankStatus.running &&
              publicBankStatus.assetSync.totalPacks > 0 && (
                <div style={{ marginTop: 10 }} data-testid="public-bank-asset-sync">
                  {publicBankStatus.assetSync.state === 'done' ? (
                    <p className="muted" style={{ margin: 0, fontSize: 12 }}>
                      {publicBankStatus.assetSync.message ?? '配图已全部同步，可离线使用'}
                    </p>
                  ) : (
                    <>
                      <div
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          fontSize: 12,
                          marginBottom: 4
                        }}
                      >
                        <span>
                          {publicBankStatus.assetSync.state === 'error'
                            ? '配图尚未补齐（题目可正常练习，缺图会在查看时联网加载）'
                            : (publicBankStatus.assetSync.message ?? '正在后台补齐配图…')}
                        </span>
                        <span>
                          {formatBytes(publicBankStatus.assetSync.downloadedBytes)} /{' '}
                          {formatBytes(publicBankStatus.assetSync.totalBytes)}
                        </span>
                      </div>
                      <ProgressBar
                        value={
                          publicBankStatus.assetSync.totalBytes > 0
                            ? publicBankStatus.assetSync.downloadedBytes /
                              publicBankStatus.assetSync.totalBytes
                            : undefined
                        }
                      />
                      {publicBankStatus.assetSync.error && (
                        <p className="warning" style={{ margin: '6px 0 0', fontSize: 12 }}>
                          {publicBankStatus.assetSync.error}
                          （可点击下方「继续补齐配图」或下次启动时自动续传）
                        </p>
                      )}
                    </>
                  )}
                </div>
              )}
            {publicBankStatus?.error && !publicBankStatus.running && (
              <p className="warning" style={{ margin: '8px 0 0', fontSize: 12 }}>
                {publicBankStatus.error}
              </p>
            )}
            {publicBankStatus?.message && !publicBankStatus.running && !publicBankStatus.error && (
              <p className="muted" style={{ margin: '8px 0 0', fontSize: 12 }}>
                {publicBankStatus.message}
              </p>
            )}
            <div className="button-row" style={{ marginTop: 12 }}>
              {publicBankStatus?.running ? (
                <Button appearance="secondary" onClick={() => onCancelPublicBankImport?.()}>
                  取消导入
                </Button>
              ) : (
                <>
                  <Button
                    appearance={
                      !publicBankStatus?.installed ||
                      publicBankStatus.updateAvailable ||
                      activeVault.isBuiltin ||
                      publicBankStatus?.assetSync?.state === 'error'
                        ? 'primary'
                        : 'secondary'
                    }
                    icon={<DownloadSimpleIcon />}
                    disabled={busy}
                    data-testid="settings-import-public-bank"
                    onClick={() =>
                      onImportPublicBank?.(
                        Boolean(
                          publicBankStatus?.installed &&
                          !publicBankStatus.updateAvailable &&
                          publicBankStatus.installedBank?.vaultId === activeVault.id &&
                          publicBankStatus.assetSync?.state !== 'error'
                        )
                      )
                    }
                  >
                    {!publicBankStatus?.installed
                      ? '一键导入线上公共题库'
                      : publicBankStatus.updateAvailable
                        ? `一键更新公共题库${
                            publicBankStatus.remoteManifest
                              ? `（${publicBankStatus.remoteManifest.questionCount} 题）`
                              : ''
                          }`
                        : publicBankStatus.installedBank?.vaultId !== activeVault.id
                          ? '切换到公共题库'
                          : publicBankStatus.assetSync?.state === 'error'
                            ? '继续补齐配图'
                            : '重新导入公共题库'}
                  </Button>
                  <Button
                    appearance="subtle"
                    icon={<ArrowClockwiseIcon />}
                    disabled={busy}
                    onClick={() => onCheckPublicBankUpdate?.()}
                  >
                    检查公共题库更新
                  </Button>
                </>
              )}
            </div>
          </div>
          <div className="button-row" style={{ marginTop: 16 }}>
            <Button
              appearance="primary"
              icon={<FolderOpenIcon />}
              disabled={busy}
              onClick={onConnectVault}
            >
              连接目录
            </Button>
            <Button
              icon={<ArrowClockwiseIcon />}
              disabled={busy || Boolean(activeVault.readOnly && !activeVault.isBuiltin)}
              title={
                activeVault.readOnly && !activeVault.isBuiltin
                  ? '公共真题库无本地 Markdown 源文件，请使用上方「检查公共题库更新」'
                  : undefined
              }
              onClick={onReindex}
            >
              重新索引
            </Button>
            <Button icon={<WrenchIcon />} disabled={busy} onClick={onNormalizeRegions}>
              整理地区标签
            </Button>
          </div>
          {vaults.length > 1 && (
            <div style={{ marginTop: 18 }}>
              <strong style={{ fontSize: 12 }}>已连接知识库</strong>
              <ul className="data-list data-list-scroll">
                {vaults.map((vault) => (
                  <li className="data-row" key={vault.id}>
                    <div>
                      <strong>{vault.name}</strong>
                      <span>
                        {vault.questionCount} 题 · {vault.documentCount} 文档
                      </span>
                    </div>
                    {vault.id === activeVault.id ? (
                      <span className="pill">当前</span>
                    ) : (
                      <Button size="small" disabled={busy} onClick={() => onSwitchVault(vault.id)}>
                        切换
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {snapshots.length > 0 && (
            <div style={{ marginTop: 18 }}>
              <strong style={{ fontSize: 12 }}>历史索引快照</strong>
              <ul className="data-list data-list-scroll">
                {snapshots.map((snapshot) => (
                  <li className="data-row" key={snapshot.id}>
                    <div>
                      <strong>{formatFullDate(snapshot.createdAt)}</strong>
                      <span>
                        {snapshot.questionCount} 题 · {snapshot.documentCount} 文档 ·{' '}
                        {formatBytes(snapshot.size)}
                      </span>
                    </div>
                    <Button
                      size="small"
                      disabled={busy}
                      onClick={() => onRequestRollback(snapshot.id)}
                    >
                      回滚索引
                    </Button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
    </Section>
  )
}
