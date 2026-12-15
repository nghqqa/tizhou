// 登录、注册与恢复码认领三个表单：各自是一个原生 <form>，靠浏览器原生约束校验，
// 输入法确认候选的回车不会被当成提交（没有自定义的回车处理）
import { useRef, useState } from 'react'
import { Button, Field, Input } from '@fluentui/react-components'
import { EyeIcon, EyeSlashIcon } from '@phosphor-icons/react'
import type { AuthSessionResponse } from '@shared/server-protocol'
import { useSyncValidationAria } from '../../services/form-validation'

/** 密码长度与服务端口径一致：服务端同样按 8 到 200 位校验 */
const PASSWORD_MIN = 8
const PASSWORD_MAX = 200

function PasswordField(props: {
  id: string
  autoComplete: 'current-password' | 'new-password'
  value: string
  errorId: string
  onChange: (value: string) => void
}): React.JSX.Element {
  const [visible, setVisible] = useState(false)
  return (
    <div className="account-field">
      <Field label="密码" hint={`${PASSWORD_MIN} 到 ${PASSWORD_MAX} 位，可以直接粘贴`}>
        {/* 显示密码的按钮收在输入框内部（contentAfter）：外框与上方邮箱框等宽 */}
        <Input
          id={props.id}
          name="password"
          type={visible ? 'text' : 'password'}
          autoComplete={props.autoComplete}
          required
          minLength={PASSWORD_MIN}
          maxLength={PASSWORD_MAX}
          value={props.value}
          data-error={props.errorId}
          className="account-password-input"
          onChange={(_, data) => props.onChange(data.value)}
          contentAfter={
            <Button
              type="button"
              size="small"
              appearance="subtle"
              aria-pressed={visible}
              aria-label={visible ? '隐藏密码' : '显示密码'}
              title={visible ? '隐藏密码' : '显示密码'}
              icon={visible ? <EyeSlashIcon /> : <EyeIcon />}
              onClick={() => setVisible((current) => !current)}
            />
          }
        />
      </Field>
      <p className="field-error" id={props.errorId}>
        请输入 {PASSWORD_MIN} 到 {PASSWORD_MAX} 位密码。
      </p>
    </div>
  )
}

export function SignInForm(props: {
  busy: boolean
  onSignIn: (email: string, password: string) => Promise<AuthSessionResponse>
  onSwitchToRegister: () => void
}): React.JSX.Element {
  const formRef = useRef<HTMLFormElement>(null)
  useSyncValidationAria(formRef)
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const errorId = 'account-signin-email-error'

  return (
    <form
      ref={formRef}
      aria-labelledby="account-signin-title"
      onSubmit={(event) => {
        event.preventDefault()
        void props.onSignIn(email, password)
      }}
    >
      <h3 id="account-signin-title" className="account-form-title">
        登录已有账号
      </h3>
      <div className="form-grid">
        <div className="account-field" style={{ gridColumn: '1 / -1' }}>
          <Field label="邮箱">
            <Input
              id="account-signin-email"
              name="email"
              type="email"
              autoComplete="username"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              enterKeyHint="next"
              required
              maxLength={254}
              value={email}
              data-error={errorId}
              onChange={(_, data) => setEmail(data.value)}
            />
          </Field>
          <p className="field-error" id={errorId}>
            请输入有效的邮箱地址，例如 you@example.com。
          </p>
        </div>
        <div style={{ gridColumn: '1 / -1' }}>
          <PasswordField
            id="account-signin-password"
            autoComplete="current-password"
            value={password}
            errorId="account-signin-password-error"
            onChange={setPassword}
          />
        </div>
      </div>
      <div className="button-row" style={{ marginTop: 16 }}>
        <Button type="submit" appearance="primary" disabled={props.busy}>
          {props.busy ? '登录中…' : '登录'}
        </Button>
        <Button
          type="button"
          appearance="transparent"
          disabled={props.busy}
          onClick={props.onSwitchToRegister}
        >
          没有账号？注册
        </Button>
      </div>
    </form>
  )
}

export function RegisterForm(props: {
  busy: boolean
  onRegister: (email: string, password: string) => Promise<AuthSessionResponse>
  onSwitchToSignIn: () => void
}): React.JSX.Element {
  const formRef = useRef<HTMLFormElement>(null)
  useSyncValidationAria(formRef)
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const errorId = 'account-register-email-error'

  return (
    <form
      ref={formRef}
      aria-labelledby="account-register-title"
      onSubmit={(event) => {
        event.preventDefault()
        void props.onRegister(email, password)
      }}
    >
      <h3 id="account-register-title" className="account-form-title">
        注册新账号
      </h3>
      <div className="form-grid">
        <div className="account-field" style={{ gridColumn: '1 / -1' }}>
          <Field label="邮箱">
            <Input
              id="account-register-email"
              name="email"
              type="email"
              autoComplete="username"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              enterKeyHint="next"
              required
              maxLength={254}
              value={email}
              data-error={errorId}
              onChange={(_, data) => setEmail(data.value)}
            />
          </Field>
          <p className="field-error" id={errorId}>
            请输入有效的邮箱地址，例如 you@example.com。
          </p>
        </div>
        <div style={{ gridColumn: '1 / -1' }}>
          <PasswordField
            id="account-register-password"
            autoComplete="new-password"
            value={password}
            errorId="account-register-password-error"
            onChange={setPassword}
          />
        </div>
      </div>
      <div className="button-row" style={{ marginTop: 16 }}>
        <Button type="submit" appearance="primary" disabled={props.busy}>
          {props.busy ? '注册中…' : '注册并同步'}
        </Button>
        <Button
          type="button"
          appearance="transparent"
          disabled={props.busy}
          onClick={props.onSwitchToSignIn}
        >
          已有账号？登录
        </Button>
      </div>
    </form>
  )
}

export function RecoveryClaimForm(props: {
  busy: boolean
  onClaim: (code: string) => Promise<AuthSessionResponse>
}): React.JSX.Element {
  const formRef = useRef<HTMLFormElement>(null)
  useSyncValidationAria(formRef)
  const [code, setCode] = useState('')
  const errorId = 'account-recovery-code-error'
  return (
    <form
      ref={formRef}
      aria-labelledby="account-recovery-claim-title"
      onSubmit={(event) => {
        event.preventDefault()
        void props.onClaim(code)
      }}
    >
      <h3 id="account-recovery-claim-title" className="account-form-title">
        有恢复码？换设备同步
      </h3>
      <div className="account-field">
        <Field
          label="恢复码"
          hint="12 位，字母与数字，分隔符可省略。认领后，本设备当前的学习记录会并入恢复码所属的账号"
        >
          <Input
            id="account-recovery-code"
            name="recovery-code"
            type="text"
            // 恢复码是一次性凭据：不让浏览器记住或自动填入
            autoComplete="off"
            autoCapitalize="characters"
            autoCorrect="off"
            spellCheck={false}
            placeholder="XXXX-XXXX-XXXX"
            required
            minLength={12}
            maxLength={14}
            value={code}
            data-error={errorId}
            onChange={(_, data) => setCode(data.value)}
          />
        </Field>
        <p className="field-error" id={errorId}>
          请输入完整的 12 位恢复码。
        </p>
      </div>
      <div className="button-row" style={{ marginTop: 16 }}>
        <Button type="submit" appearance="primary" disabled={props.busy}>
          {props.busy ? '认领中…' : '认领并同步'}
        </Button>
      </div>
    </form>
  )
}
