// 账号与云同步页：当前身份、登录 / 注册、恢复码换机、退出与注销、离线题包。
// 只在 capabilities.accountSync 为真的端上可达（桌面端导航里没有这一项）
import { useEffect, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import {
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  Field,
  Input
} from '@fluentui/react-components'
import {
  CopySimpleIcon,
  KeyIcon,
  SignOutIcon,
  TrashIcon,
  UserCircleIcon
} from '@phosphor-icons/react'
import type {
  AiPolicyView,
  AuthSessionResponse,
  RecoveryCodeResponse
} from '@shared/server-protocol'
import { formatFullDate } from '../../api'
import { ConfirmDialog, ErrorState, PageHeader, Section, StatusDot } from '../../components/ui'
import { useAuthStore } from '../../services/auth-store'
import { OfflinePacksSection } from './OfflinePacksSection'
import {
  ChangePasswordForm,
  RecoveryClaimForm,
  RegisterForm,
  ResetPasswordForm,
  SignInForm
} from './AccountForms'

/** AI 策略在界面上的说法：谁在出 Key、每天能用多少 */
export function describeAiPolicy(ai: AiPolicyView): string {
  if (ai.keySource === 'none')
    return ai.mode === 'byok'
      ? '尚未配置。请在「模型设置」填写你自己的 API Key 后使用。'
      : '暂时不可用。'
  if (ai.keySource === 'user') return '使用你自己的 API Key，不限制次数。'
  const limit =
    ai.dailyLimit === null ? '不限制次数' : `每天 ${ai.dailyLimit} 次，今日已用 ${ai.usedToday} 次`
  return `使用平台提供的模型，${limit}。`
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}

export function AccountPage(): React.JSX.Element {
  const available = useAuthStore((state) => state.available)
  const identity = useAuthStore((state) => state.identity)
  const ai = useAuthStore((state) => state.ai)
  const hasRecoveryCode = useAuthStore((state) => state.hasRecoveryCode)
  const busy = useAuthStore((state) => state.busy)
  const error = useAuthStore((state) => state.error)
  const notice = useAuthStore((state) => state.notice)
  const dismissNotice = useAuthStore((state) => state.dismissNotice)
  const login = useAuthStore((state) => state.login)
  const register = useAuthStore((state) => state.register)
  const logout = useAuthStore((state) => state.logout)
  const deleteAccount = useAuthStore((state) => state.deleteAccount)
  const changePassword = useAuthStore((state) => state.changePassword)
  const resetPassword = useAuthStore((state) => state.resetPassword)
  const createRecoveryCode = useAuthStore((state) => state.createRecoveryCode)
  const claimRecoveryCode = useAuthStore((state) => state.claimRecoveryCode)

  const [searchParams] = useSearchParams()
  const initialModeParam = searchParams.get('mode')
  const [mode, setMode] = useState<'sign-in' | 'register' | 'reset'>(
    initialModeParam === 'register' || initialModeParam === 'reset' ? initialModeParam : 'sign-in'
  )
  const [message, setMessage] = useState('')
  const [justRegistered, setJustRegistered] = useState(false)
  const [editingPassword, setEditingPassword] = useState(false)
  const [recoveryCode, setRecoveryCode] = useState<RecoveryCodeResponse | null>(null)
  const [pendingDelete, setPendingDelete] = useState(false)

  const isGuest = identity?.kind === 'guest'

  // 手机上「我的」页的离线题包入口带着 ?section=offline 进来：离线题包排在身份与恢复码之后，直接滚过去
  useEffect(() => {
    if (searchParams.get('section') !== 'offline' || !available) return
    const timer = window.setTimeout(() => {
      document.getElementById('offline-packs')?.scrollIntoView({ block: 'start' })
    }, 60)
    return () => window.clearTimeout(timer)
  }, [searchParams, available])

  // 登录、注册、认领成功后：工作台数据会随会话事件自动重新加载，这里只负责提示
  async function signedIn(
    session: AuthSessionResponse,
    kind: 'login' | 'register' | 'reset' = 'login'
  ): Promise<AuthSessionResponse> {
    setRecoveryCode(null)
    setJustRegistered(kind === 'register')
    setEditingPassword(false)
    if (kind === 'reset') {
      setMessage('密码已重设并已自动登录，建议重新生成一枚新的备用恢复码。')
    } else if (kind === 'register') {
      setMessage(
        session.merged
          ? '注册成功，访客期间的学习记录已并入新账号。建议顺手生成一枚备用恢复码以防忘记密码。'
          : '注册成功！建议顺手生成一枚备用恢复码，忘记密码或换设备时可直接找回。'
      )
    } else {
      setMessage(
        session.merged
          ? '访客期间的学习记录已并入账号。'
          : '已登录。这个账号的学习记录已同步到本机。'
      )
    }
    return session
  }

  return (
    <div className="page account-page">
      <PageHeader
        eyebrow="系统 · 账号与云同步"
        title="账号与云同步"
        description="学习记录保存在你自己的账号里，可在网页端（电脑/手机/平板浏览器）与移动端 App 之间自动同步；Windows 桌面端为纯本机离线版，不参与云端同步。"
      />
      {notice && (
        <div className="answer-panel" role="status">
          <p>{notice}</p>
          <Button appearance="subtle" size="small" onClick={dismissNotice}>
            知道了
          </Button>
        </div>
      )}
      {/* 服务端拒绝（密码错误、邮箱已注册、限流）的提示：以警告方式即时播报 */}
      <div role="alert">{error && <ErrorState message={error} />}</div>
      {message && (
        <div className="answer-panel" role="status">
          <p className="positive">{message}</p>
          {justRegistered && !recoveryCode && !hasRecoveryCode && (
            <div className="button-row" style={{ marginTop: 8 }}>
              <Button
                type="button"
                size="small"
                appearance="primary"
                icon={<KeyIcon />}
                disabled={busy}
                onClick={() => {
                  void createRecoveryCode()
                    .then((created) => {
                      setRecoveryCode(created)
                      setJustRegistered(false)
                    })
                    .catch(() => undefined)
                }}
              >
                立即生成备用恢复码
              </Button>
            </div>
          )}
        </div>
      )}

      <div className="grid two">
        <Section title="当前身份">
          <div className="account-identity">
            <span className="account-identity-icon" aria-hidden>
              <UserCircleIcon weight={isGuest ? 'regular' : 'fill'} size={22} />
            </span>
            <div className="account-identity-body">
              <strong>
                {isGuest ? '访客' : (identity?.email ?? '已登录')}
                <span className={`account-badge${isGuest ? ' is-guest' : ''}`}>
                  {isGuest ? '匿名身份' : '已登录'}
                </span>
              </strong>
              {isGuest ? (
                <p>
                  无需注册就能开始刷题，学习记录已自动保存在这个匿名身份里。注册或登录后，匿名期间的学习记录会并入账号；
                  长期不使用的匿名身份会被清理。
                </p>
              ) : (
                <p>
                  可在其他浏览器或手机 App
                  登录同一账号，或用下方恢复码取回学习记录（不含纯本机存储的 Windows 桌面端）。
                </p>
              )}
            </div>
          </div>
          {ai && (
            <ul className="data-list" style={{ marginTop: 14 }}>
              <li className="data-row">
                <div>
                  <strong>AI 助教</strong>
                  <span>{describeAiPolicy(ai)}</span>
                </div>
                <span>
                  <StatusDot status={ai.keySource === 'none' ? 'warning' : 'ok'} />{' '}
                  {ai.keySource === 'none' ? '未配置' : '可用'}
                </span>
              </li>
            </ul>
          )}
        </Section>

        <Section
          title={isGuest ? '登录 / 注册' : '账号操作'}
          description={
            isGuest
              ? '注册或登录后，匿名期间的学习记录会并入账号，之后换设备也能继续。'
              : '退出后本机回到访客身份；注销会彻底删除这个账号的全部学习记录，无法恢复。'
          }
        >
          {isGuest ? (
            <>
              <div className="account-mode-switch" role="group" aria-label="选择登录或注册">
                <button
                  type="button"
                  className="account-mode-tab"
                  aria-pressed={mode === 'sign-in'}
                  onClick={() => setMode('sign-in')}
                >
                  登录
                </button>
                <button
                  type="button"
                  className="account-mode-tab"
                  aria-pressed={mode === 'register'}
                  onClick={() => setMode('register')}
                >
                  注册
                </button>
              </div>
              {mode === 'sign-in' ? (
                <SignInForm
                  busy={busy}
                  onSignIn={async (email, password) =>
                    signedIn(await login(email, password), 'login')
                  }
                  onSwitchToRegister={() => setMode('register')}
                  onSwitchToReset={() => setMode('reset')}
                />
              ) : mode === 'register' ? (
                <RegisterForm
                  busy={busy}
                  onRegister={async (email, password) =>
                    signedIn(await register(email, password), 'register')
                  }
                  onSwitchToSignIn={() => setMode('sign-in')}
                />
              ) : (
                <ResetPasswordForm
                  busy={busy}
                  onReset={async (email, code, newPassword) =>
                    signedIn(await resetPassword(email, code, newPassword), 'reset')
                  }
                  onBackToSignIn={() => setMode('sign-in')}
                />
              )}
            </>
          ) : (
            <>
              <div className="button-row">
                <Button
                  type="button"
                  icon={<KeyIcon />}
                  disabled={busy}
                  onClick={() => {
                    setMessage('')
                    setEditingPassword((current) => !current)
                  }}
                >
                  {editingPassword ? '收起改密码' : '修改密码'}
                </Button>
                <Button
                  type="button"
                  icon={<SignOutIcon />}
                  disabled={busy}
                  onClick={() => {
                    setMessage('')
                    setJustRegistered(false)
                    setEditingPassword(false)
                    void logout().then(
                      () => {
                        setMessage('已退出登录，本机回到访客身份。')
                        setRecoveryCode(null)
                      },
                      () => undefined
                    )
                  }}
                >
                  退出登录
                </Button>
                <Button
                  type="button"
                  className="btn-danger"
                  icon={<TrashIcon />}
                  disabled={busy}
                  onClick={() => {
                    setMessage('')
                    setPendingDelete(true)
                  }}
                >
                  注销账号
                </Button>
              </div>
              {editingPassword && (
                <ChangePasswordForm
                  busy={busy}
                  onChangePassword={async (currentPassword, newPassword) => {
                    await changePassword(currentPassword, newPassword)
                    setEditingPassword(false)
                    setMessage('密码已更新，其他设备上的旧登录会话已自动失效。')
                  }}
                  onCancel={() => setEditingPassword(false)}
                />
              )}
            </>
          )}
        </Section>
      </div>

      <Section
        title="恢复码"
        description="换设备时在新设备输入恢复码，就能接管这里的学习记录，不需要密码。"
        actions={
          <Button
            type="button"
            icon={<KeyIcon />}
            disabled={busy}
            onClick={() => {
              setMessage('')
              void createRecoveryCode()
                .then(setRecoveryCode)
                .catch(() => undefined)
            }}
          >
            {hasRecoveryCode ? '生成新码（旧码作废）' : '生成恢复码'}
          </Button>
        }
      >
        <div role="status" aria-live="polite">
          {recoveryCode ? (
            <>
              <p>
                你的恢复码（<strong>只显示这一次</strong>，请抄写在安全的地方）：
              </p>
              <code className="recovery-code">{recoveryCode.code}</code>
              <Button
                type="button"
                appearance="subtle"
                size="small"
                icon={<CopySimpleIcon />}
                onClick={() =>
                  void copyText(recoveryCode.code).then((copied) =>
                    setMessage(copied ? '恢复码已复制。' : '复制失败，请手动抄写。')
                  )
                }
              >
                复制
              </Button>
              <p className="account-hint">
                有效期至 {formatFullDate(recoveryCode.expiresAt)}，只能使用一次。
              </p>
            </>
          ) : hasRecoveryCode ? (
            <p className="account-hint">已有一个未使用的恢复码。生成新码会让它作废。</p>
          ) : (
            <p className="account-hint">还没有恢复码。</p>
          )}
        </div>
        <div style={{ marginTop: 18 }}>
          {isGuest ? (
            <RecoveryClaimForm
              busy={busy}
              onClaim={async (code) => {
                const session = await claimRecoveryCode(code)
                setMessage('已认领恢复码，这个设备现在使用恢复码所属账号的学习记录。')
                setRecoveryCode(null)
                return session
              }}
            />
          ) : (
            <p className="account-hint">
              换设备：在新设备上以访客身份打开应用，在这里输入恢复码即可接管这个账号的学习记录。
            </p>
          )}
        </div>
      </Section>

      {available && <OfflinePacksSection />}

      <ConfirmDialog
        open={pendingDelete && isGuest}
        title="清空这个匿名身份？"
        description="匿名身份和它的全部学习记录会被删除，无法恢复。如果想保留记录，请先注册账号或生成恢复码。"
        confirmLabel="删除匿名身份"
        confirmPhrase="注销"
        danger
        busy={busy}
        onCancel={() => setPendingDelete(false)}
        onConfirm={() =>
          deleteAccount().then(
            () => {
              setPendingDelete(false)
              setMessage('匿名身份已删除，本机已换一个新的匿名身份。')
            },
            () => undefined
          )
        }
      />
      <DeleteAccountDialog
        open={pendingDelete && !isGuest}
        busy={busy}
        onCancel={() => setPendingDelete(false)}
        onConfirm={(password) =>
          deleteAccount(password).then(
            () => {
              setPendingDelete(false)
              setMessage('账号已注销，全部学习记录已从服务端删除。')
            },
            () => undefined
          )
        }
      />
    </div>
  )
}

/** 注销账号的二次确认：注册用户必须输入密码。错误提示显示在页面上（对话框背后的 role="alert"） */
function DeleteAccountDialog(props: {
  open: boolean
  busy: boolean
  onCancel: () => void
  onConfirm: (password: string) => Promise<void>
}): React.JSX.Element {
  const [password, setPassword] = useState('')
  return (
    <Dialog
      open={props.open}
      onOpenChange={(_, data) => {
        if (!data.open && !props.busy) {
          setPassword('')
          props.onCancel()
        }
      }}
    >
      <DialogSurface>
        <DialogBody>
          <DialogTitle>注销账号？</DialogTitle>
          <DialogContent>
            <p className="confirm-dialog-desc">
              账号、全部学习记录和恢复码都会从服务端彻底删除，无法恢复。请输入密码确认。
            </p>
            <form
              id="account-delete-form"
              onSubmit={(event) => {
                event.preventDefault()
                void props.onConfirm(password).then(() => setPassword(''))
              }}
            >
              <Field label="密码">
                <Input
                  name="password"
                  type="password"
                  autoComplete="current-password"
                  required
                  value={password}
                  disabled={props.busy}
                  onChange={(_, data) => setPassword(data.value)}
                />
              </Field>
            </form>
          </DialogContent>
          <DialogActions>
            <Button appearance="subtle" disabled={props.busy} onClick={props.onCancel}>
              取消
            </Button>
            <Button
              type="submit"
              form="account-delete-form"
              appearance="primary"
              className="btn-danger is-primary"
              disabled={props.busy || password.length === 0}
            >
              {props.busy ? '注销中…' : '注销账号'}
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  )
}
