import { create } from 'zustand'
import type {
  AuthIdentity,
  AiPolicyView,
  AuthSessionResponse,
  RecoveryCodeResponse
} from '@shared/server-protocol'
import { getCapabilities, getTransport } from '../transport'
import type { SessionChangeEvent } from '../transport/types'
import { clearAccountScopedLocalStorage } from '../hooks/useLocalStorageState'
import { getOfflineStore, startOfflineStore } from './offline-store-client'
import { useAppStore } from '../store'

/** 登录失效被切回访客时给用户的提示：数据没有丢，重新登录就会回来 */
export const SESSION_EXPIRED_NOTICE =
  '登录已过期，已切换为访客身份。请重新登录，访客期间的学习记录会一并并入你的账号。'

interface AuthState {
  /** 当前端是否提供账号与云同步（桌面端为 false，界面不显示相关入口） */
  available: boolean
  identity: AuthIdentity | null
  expiresAt?: string
  ai: AiPolicyView | null
  hasRecoveryCode: boolean
  /** 是否已经向服务端核对过当前会话 */
  loaded: boolean
  /** 正在提交登录、注册、注销等请求 */
  busy: boolean
  error: string
  /** 需要用户知道的会话变化（如登录失效） */
  notice: string | null
  initialize: () => Promise<void>
  refresh: () => Promise<void>
  login: (email: string, password: string) => Promise<AuthSessionResponse>
  register: (email: string, password: string) => Promise<AuthSessionResponse>
  logout: () => Promise<void>
  deleteAccount: (password?: string) => Promise<void>
  changePassword: (currentPassword: string, newPassword: string) => Promise<AuthSessionResponse>
  resetPassword: (email: string, code: string, newPassword: string) => Promise<AuthSessionResponse>
  createRecoveryCode: () => Promise<RecoveryCodeResponse>
  claimRecoveryCode: (code: string) => Promise<AuthSessionResponse>
  dismissNotice: () => void
}

type AuthApi = AuthState & {
  /** 账号操作的统一收尾：期间标记忙碌，失败时把服务端提示留给界面 */
  run: <T>(operation: () => Promise<T>) => Promise<T>
}

let initialized = false
/** 上一次会话事件里的用户：用来判断「换人了」，换人就要重新加载工作台数据 */
let lastSeenUserId: string | null = null
/** 正在进行的 refresh()：合并并发刷新，避免会话事件与动作收尾重复请求 /api/auth/me */
let refreshInFlight: Promise<void> | null = null

export const useAuthStore = create<AuthApi>()((set, get) => ({
  available: false,
  identity: null,
  ai: null,
  hasRecoveryCode: false,
  loaded: false,
  busy: false,
  error: '',
  notice: null,

  async run<T>(operation: () => Promise<T>): Promise<T> {
    set({ busy: true, error: '' })
    try {
      return await operation()
    } catch (cause) {
      set({ error: cause instanceof Error ? cause.message : '操作失败，请稍后再试' })
      throw cause
    } finally {
      set({ busy: false })
    }
  },

  async initialize(): Promise<void> {
    if (initialized) return
    initialized = true
    if (!getCapabilities().accountSync) return
    set({ available: true })
    const account = getTransport().account
    if (!account) return
    account.onSessionChanged((event: SessionChangeEvent) => {
      const previousUserId = lastSeenUserId
      const nextUserId = event.identity?.userId ?? null
      lastSeenUserId = nextUserId
      set({
        identity: event.identity,
        // 退出或注销后原账号的恢复码已随之作废
        hasRecoveryCode:
          event.reason === 'sign-out' || event.reason === 'account-deleted'
            ? false
            : get().hasRecoveryCode,
        notice: event.reason === 'expired' ? SESSION_EXPIRED_NOTICE : get().notice
      })
      if (event.reason === 'sign-out' || event.reason === 'account-deleted') {
        clearAccountScopedLocalStorage()
      }
      // 换了身份（登录、退出、登录失效）：工作台数据属于另一个人，先清旧数据再整份重新加载。
      // 首次进入时的访客不算换人：紧接着的初始化请求本来就会建会话并加载数据
      if (previousUserId !== null && nextUserId !== previousUserId)
        void useAppStore.getState().initialize({ clearData: true })
      // 登录/退出等动作自身在 run() 内收尾会显式 await refresh()，避免重复打两次 /api/auth/me
      if (!get().busy) void get().refresh()
    })
    const [, store] = await Promise.all([get().refresh(), startOfflineStore()])
    const resolvedIdentity = get().identity
    if (store && resolvedIdentity) {
      store.setIdentity(resolvedIdentity)
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('online', () => {
        if (!get().ai) void get().refresh()
      })
    }
  },

  async refresh(): Promise<void> {
    if (refreshInFlight) return refreshInFlight
    const account = getTransport().account
    if (!account) return
    const task = (async () => {
      try {
        const me = await account.me()
        lastSeenUserId = me.identity.userId
        getOfflineStore()?.setIdentity(me.identity)
        set({
          identity: me.identity,
          expiresAt: me.expiresAt,
          ai: me.ai,
          hasRecoveryCode: me.hasRecoveryCode,
          loaded: true,
          error: ''
        })
      } catch (cause) {
        // 核对失败（断网、服务端重启）不清空本地状态：下一次会话事件或页面操作会再核对；
        // 断网冷启动时从本机记住的会话身份兜底，保证已缓存离线题包作答不因身份缺失而静默丢失
        let fallbackIdentity = get().identity
        if (!fallbackIdentity) {
          try {
            fallbackIdentity = (await account.peekCachedIdentity?.()) ?? null
            if (fallbackIdentity) {
              lastSeenUserId = fallbackIdentity.userId
              getOfflineStore()?.setIdentity(fallbackIdentity)
            }
          } catch {
            fallbackIdentity = null
          }
        }
        set({
          ...(fallbackIdentity ? { identity: fallbackIdentity } : {}),
          loaded: true,
          error: cause instanceof Error ? cause.message : '账号信息加载失败'
        })
      }
    })().finally(() => {
      if (refreshInFlight === task) refreshInFlight = null
    })
    refreshInFlight = task
    return task
  },

  login: (email, password) =>
    get().run(async () => {
      const account = getTransport().account
      if (!account) throw new Error('当前环境不支持账号登录')
      const session = await account.login(email, password)
      await get().refresh()
      return session
    }),

  register: (email, password) =>
    get().run(async () => {
      const account = getTransport().account
      if (!account) throw new Error('当前环境不支持注册账号')
      const session = await account.register(email, password)
      await get().refresh()
      return session
    }),

  logout: () =>
    get().run(async () => {
      const account = getTransport().account
      if (!account) return
      // 先把离线期间的作答回传完：退出后再回传会记到别的身份上
      await getOfflineStore()?.flush()
      await account.logout()
      await get().refresh()
    }),

  deleteAccount: (password) =>
    get().run(async () => {
      const account = getTransport().account
      if (!account) return
      await account.deleteAccount(password)
      await get().refresh()
    }),

  changePassword: (currentPassword, newPassword) =>
    get().run(async () => {
      const account = getTransport().account
      if (!account) throw new Error('当前环境不支持修改密码')
      const session = await account.changePassword(currentPassword, newPassword)
      await get().refresh()
      return session
    }),

  resetPassword: (email, code, newPassword) =>
    get().run(async () => {
      const account = getTransport().account
      if (!account) throw new Error('当前环境不支持重设密码')
      const session = await account.resetPassword(email, code, newPassword)
      await get().refresh()
      return session
    }),

  createRecoveryCode: () =>
    get().run(async () => {
      const account = getTransport().account
      if (!account) throw new Error('当前环境不支持恢复码')
      const created = await account.createRecoveryCode()
      set({ hasRecoveryCode: true })
      return created
    }),

  claimRecoveryCode: (code) =>
    get().run(async () => {
      const account = getTransport().account
      if (!account) throw new Error('当前环境不支持恢复码')
      const session = await account.claimRecoveryCode(code)
      await get().refresh()
      return session
    }),

  dismissNotice: () => set({ notice: null })
}))

/** 只读访问当前身份与 AI 策略（给不需要订阅的调用方） */
export function readAuthState(): Pick<AuthState, 'available' | 'identity' | 'ai'> {
  const { available, identity, ai } = useAuthStore.getState()
  return { available, identity, ai }
}
