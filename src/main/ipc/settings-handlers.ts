import type { BusinessContext, IpcHandlerMap } from './types'

type SettingsHandlerKeys = 'settings.get' | 'settings.save' | 'user.resetLearningData'

/** 纯业务设置处理器：保存后的宿主副作用经 onSettingsSaved 钩子注入，
 *  Electron 桌面端与 Node 服务器均可直接复用 */
export function createSettingsHandlers(
  ctx: BusinessContext
): Pick<IpcHandlerMap, SettingsHandlerKeys> {
  const { database } = ctx
  return {
    'settings.get': () => database.getAppSettings(),
    'settings.save': (params) => {
      const saved = database.saveAppSettings(params)
      ctx.onSettingsSaved?.(saved)
      return saved
    },
    'user.resetLearningData': (params) => {
      if (params.confirmation !== '清空学习数据') throw new Error('确认文字不匹配')
      database.createBackup('pre-restore')
      database.resetLearningData()
      return database.getDashboard()
    }
  }
}
