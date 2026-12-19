import { Link } from 'react-router-dom'
import { Button } from '@fluentui/react-components'
import {
  ArrowClockwiseIcon,
  ArrowSquareOutIcon,
  ShieldCheckIcon,
  TrashIcon
} from '@phosphor-icons/react'
import { normalizeVersionTag } from '@shared/version'
import { PageHeader, Section } from '../../components/ui'
import { getCapacitorPlatform, isCapacitorNative } from '../../platform/capacitor-bridge'
import { getAppVersion } from '../../services/app-info'
import { useAppStore } from '../../store'
import { getCapabilities } from '../../transport'

/** 隐私政策外部 URL：发版构建可通过 VITE_PRIVACY_POLICY_URL 覆盖，缺省为空时仅展示内置条款全文 */
function resolvePrivacyPolicyUrl(): string | undefined {
  const raw = import.meta.env?.VITE_PRIVACY_POLICY_URL
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
      ? parsed.toString()
      : undefined
  } catch {
    return undefined
  }
}

function describeRuntime(target: 'desktop' | 'web' | 'capacitor'): string {
  if (target === 'desktop') return 'Electron 桌面工作台'
  if (target === 'capacitor' || isCapacitorNative()) {
    const platform = getCapacitorPlatform()
    if (platform === 'android') return '题舟移动 App（Android）'
    if (platform === 'ios') return '题舟移动 App（iOS）'
    return '题舟移动 App（Capacitor）'
  }
  return '题舟网页端（Web / PWA）'
}

export function AboutPage(): React.JSX.Element {
  const capabilities = getCapabilities()
  const version = getAppVersion()
  const privacyUrl = resolvePrivacyPolicyUrl()
  const mobileUpdate = useAppStore((state) => state.mobileUpdate)
  const checkMobileUpdate = useAppStore((state) => state.checkMobileUpdate)
  const setMobileUpdateDialogOpen = useAppStore((state) => state.setMobileUpdateDialogOpen)
  const checkingMobileUpdate = mobileUpdate?.status === 'checking'
  const mobileUpdateBadge =
    mobileUpdate?.status === 'available' && mobileUpdate.latest
      ? `发现新版 v${normalizeVersionTag(mobileUpdate.latest.version)}`
      : mobileUpdate?.status === 'up-to-date'
        ? '已是最新版本'
        : mobileUpdate?.status === 'error'
          ? mobileUpdate.error
          : undefined

  return (
    <div className="page" data-testid="about-page">
      <PageHeader
        eyebrow="关于与隐私"
        title="关于题舟"
        description="公考行测与申论的跨端备考工作台，聚焦训练、复盘与个人知识沉淀。"
      />

      <Section title="应用信息">
        <div className="data-row">
          <div>
            <strong>应用名称</strong>
            <span>题舟（Tizhou）</span>
          </div>
          <span className="pill" data-testid="about-version">
            v{version}
          </span>
        </div>
        <div className="data-row">
          <div>
            <strong>运行环境</strong>
            <span>{describeRuntime(capabilities.target)}</span>
          </div>
        </div>
        {capabilities.mobileUpdate && (
          <div className="data-row">
            <div>
              <strong>客户端更新</strong>
              <span>{mobileUpdateBadge ?? '点击检查新版本，前往浏览器下载新版 APK 覆盖安装'}</span>
            </div>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              {mobileUpdate?.status === 'available' && mobileUpdate.resolvedDownloadUrl && (
                <Button
                  appearance="primary"
                  size="small"
                  onClick={() => setMobileUpdateDialogOpen(true)}
                >
                  查看更新
                </Button>
              )}
              <Button
                appearance={mobileUpdate?.status === 'available' ? 'secondary' : 'primary'}
                size="small"
                icon={<ArrowClockwiseIcon />}
                disabled={checkingMobileUpdate}
                data-testid="mobile-check-update"
                onClick={() => void checkMobileUpdate({ openDialog: true })}
              >
                {checkingMobileUpdate ? '正在检查…' : '检查更新'}
              </Button>
            </div>
          </div>
        )}
      </Section>

      <Section
        title="隐私政策与数据说明"
        description="我们仅处理完成学习与同步所必需的数据，不采集与备考无关的设备权限。"
        actions={
          privacyUrl ? (
            <Button
              as="a"
              href={privacyUrl}
              target="_blank"
              rel="noreferrer"
              appearance="subtle"
              size="small"
              icon={<ArrowSquareOutIcon />}
            >
              在线隐私政策
            </Button>
          ) : undefined
        }
      >
        <div className="answer-panel" data-testid="privacy-policy-summary">
          <p>
            <ShieldCheckIcon
              size={16}
              aria-hidden
              style={{ verticalAlign: 'text-bottom', marginRight: 6 }}
            />
            <strong>我们如何保护你的学习数据</strong>
          </p>
          <ul style={{ margin: '8px 0 0', paddingLeft: 20, lineHeight: 1.7 }}>
            <li>
              <strong>数据隔离：</strong>
              每位访客与注册用户的作答记录、错题本、笔记、申论草稿、学习计划与 AI
              对话均保存在独立的个人数据库空间内，绝不跨账号读取或混用。
            </li>
            <li>
              <strong>本地凭据与离线题包：</strong>
              移动端 App 使用系统级偏好存储（Preferences）保存会话令牌，离线题包与题目图片缓存在本机
              IndexedDB；未主动操作时不读取通讯录、定位、相册或麦克风。
            </li>
            <li>
              <strong>AI 模型密钥安全：</strong>
              若你自行填写模型 API Key，密钥仅在服务端使用 AES-256-GCM
              加密保存，用于代发模型请求，不会以明文返回给客户端或提供给第三方。
            </li>
            <li>
              <strong>导出与分享：</strong>
              在移动端导出错题本或学习报告时，文件仅写入应用临时缓存目录并交由系统分享面板处理，由你自行决定发往目标应用。
            </li>
          </ul>
        </div>
      </Section>

      {capabilities.accountSync && (
        <Section
          title="账号控制与数据删除"
          description="你可以随时导出、重置学习记录，或永久注销账号并物理删除全部云端学习数据。"
        >
          <div className="button-row">
            <Link to="/account">
              <Button appearance="secondary" icon={<TrashIcon />}>
                前往账号与云同步（含注销入口）
              </Button>
            </Link>
            <Link to="/settings">
              <Button appearance="subtle">前往应用设置</Button>
            </Link>
          </div>
        </Section>
      )}
    </div>
  )
}
