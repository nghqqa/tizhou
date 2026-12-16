import type { BrowserWindow } from 'electron'
import type {
  AgentStreamEvent,
  AiStreamEvent,
  AppSettings,
  WorkbenchMethod,
  WorkbenchMethodMap
} from '../../shared/contracts'
import type { AgentRuntime } from '../services/agent-runtime'
import type { AiService } from '../services/ai'
import type { DatabaseService } from '../services/database'
import type { DiagnosticService } from '../services/diagnostics'
import type { IntegrationService } from '../services/integrations'
import type { KnowledgeBuilderService } from '../services/knowledge-builder'
import type { MigrationService } from '../services/migration'
import type { PublicBankImporter } from '../services/public-bank-import'
import type { StudyService } from '../services/study'
import type { UpdateManager } from '../services/updater'
import type { VaultService } from '../services/vault'

/** 业务处理器向「发起本次请求的客户端」推送的实时事件：
 *  桌面端转发到主窗口 webContents，Node 服务器转发到该会话的 SSE 流 */
export type WorkbenchPushEvent =
  | { channel: 'workbench:ai-stream'; payload: AiStreamEvent }
  | { channel: 'workbench:agent-event'; payload: AgentStreamEvent }

/** 宿主无关的业务上下文：纯业务处理器只依赖它，不出现任何 Electron 类型，
 *  Electron 桌面端与 Node 服务器都能各自构建一份 */
export interface BusinessContext {
  database: DatabaseService
  vaults: VaultService
  ai: AiService
  study: StudyService
  agent: AgentRuntime
  isE2EMode: boolean
  /** 把实时事件推送给发起本次请求的客户端（桌面端→主窗口；服务端→该会话 SSE） */
  pushEvent: (event: WorkbenchPushEvent) => void
  /** 设置保存后的宿主副作用（可选）：桌面端同步窗口缩放并取消定时更新检查，服务端没有 */
  onSettingsSaved?: (settings: AppSettings) => void
}

/** 桌面端完整上下文：在业务上下文之上叠加本机专属能力（窗口、对话框、迁移、更新器等） */
export interface IpcContext extends BusinessContext {
  migration: MigrationService
  integrations: IntegrationService
  knowledgeBuilder: KnowledgeBuilderService
  diagnostics: DiagnosticService
  updater: UpdateManager
  publicBank: PublicBankImporter
  dataDirectory: string
  getMainWindow: () => BrowserWindow | null
  applyWindowZoom: (uiScale: number) => void
  relaunchApp: () => void
}

export type IpcHandler<M extends WorkbenchMethod> = (
  params: WorkbenchMethodMap[M]['params']
) => Promise<WorkbenchMethodMap[M]['result']> | WorkbenchMethodMap[M]['result']

export type IpcHandlerMap = { [M in WorkbenchMethod]: IpcHandler<M> }
