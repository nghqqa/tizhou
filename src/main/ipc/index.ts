import { ipcMain } from 'electron'
import type { WorkbenchRequest } from '../../shared/contracts'
import { createBuilderHandlers } from './builder-handlers'
import { createDesktopHandlers } from './desktop-handlers'
import { createExamHandlers } from './exam-handlers'
import { createInsightsAiHandlers } from './insights-ai-handlers'
import { createSettingsHandlers } from './settings-handlers'
import { createStudyHandlers } from './study-handlers'
import { createSystemHandlers } from './system-handlers'
import type { BusinessContext, IpcContext, IpcHandlerMap, WorkbenchPushEvent } from './types'
import { createVaultHandlers } from './vault-handlers'

export type {
  BusinessContext,
  IpcContext,
  IpcHandler,
  IpcHandlerMap,
  WorkbenchPushEvent
} from './types'

export function registerIpcHandlers(ctx: IpcContext): void {
  // 路由分两组：business 是宿主无关的纯业务处理器（Node 服务器可复用），
  // desktop/system/builder 承载 Electron 宿主专属能力（对话框、窗口、本机文件）
  const business: BusinessContext = {
    ...ctx,
    onSettingsSaved: (saved) => {
      ctx.applyWindowZoom(saved.uiScale)
      if (!saved.autoCheckUpdates) ctx.updater.cancelScheduledCheck()
    }
  }
  const handlers: IpcHandlerMap = {
    ...createSettingsHandlers(business),
    ...createVaultHandlers(business),
    ...createStudyHandlers(business),
    ...createExamHandlers(business),
    ...createInsightsAiHandlers(business),
    ...createBuilderHandlers(ctx),
    ...createDesktopHandlers(ctx),
    ...createSystemHandlers(ctx)
  }

  ipcMain.handle('workbench:invoke', async (event, request: WorkbenchRequest) => {
    if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame)
      throw new Error('拒绝来自子框架的请求')
    if (
      !request ||
      typeof request !== 'object' ||
      typeof request.method !== 'string' ||
      !Object.hasOwn(handlers, request.method)
    ) {
      throw new Error(`未知或不支持的 IPC 方法：${String(request?.method ?? '')}`)
    }
    const handler = handlers[request.method] as (params: unknown) => unknown
    return handler('params' in request ? request.params : undefined)
  })
}
