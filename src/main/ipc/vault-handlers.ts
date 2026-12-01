import { dialog } from 'electron'
import type { IpcContext, IpcHandlerMap } from './types'

type VaultHandlerKeys =
  | 'bootstrap'
  | 'dashboard.get'
  | 'vault.choose'
  | 'vault.connect'
  | 'vault.reindex'
  | 'vault.list'
  | 'vault.active'
  | 'vault.switch'
  | 'vault.clearWarnings'
  | 'vault.snapshots'
  | 'vault.rollback'
  | 'vault.search'
  | 'vault.listSummary'
  | 'vault.question'
  | 'questions.update'
  | 'vault.normalizeRegions'
  | 'vault.categories'
  | 'vault.facets'
  | 'vault.asset'
  | 'documents.list'

export function createVaultHandlers(ctx: IpcContext): Pick<IpcHandlerMap, VaultHandlerKeys> {
  const { database, vaults, ai, knowledgeBuilder } = ctx
  return {
    bootstrap: () => {
      // 解析规则升级后（如地区推导去污染）：活动库在本版本首次使用前强制重新解析一次，
      // 使引导数据里的计数与筛选候选直接是修正后的；内置库与版本已对齐的库为空操作。
      // 重新解析失败时沿用库中现有数据继续引导（下次引导会再试），不阻塞应用启动
      try {
        vaults.reindexIfParseVersionStale()
      } catch {
        /* 目录暂时不可读等失败与自动重索引一致：静默忽略 */
      }
      return {
        dashboard: database.getDashboard(),
        settings: database.getAppSettings(),
        vault: database.getActiveVault()!,
        ai: ai.getConfig()
      }
    },
    'dashboard.get': () => database.getDashboard(),
    'vault.choose': async () => {
      const win = ctx.getMainWindow()
      const options = {
        title: '选择 Markdown 知识库目录',
        properties: ['openDirectory'] as Array<'openDirectory'>
      }
      const selected = win
        ? await dialog.showOpenDialog(win, options)
        : await dialog.showOpenDialog(options)
      return selected.canceled ? undefined : selected.filePaths[0]
    },
    'vault.connect': (params) => {
      const connected = vaults.connect(params.path)
      vaults.startWatching()
      return connected
    },
    'vault.reindex': () => vaults.reindex(),
    'vault.list': () => database.listVaults(),
    // 渲染层在窗口重新获得焦点时拉取，反映磁盘监听触发的自动重索引结果
    'vault.active': () => database.getActiveVault(),
    'vault.switch': (params) => {
      const switched = database.switchVault(params.id)
      // 切换到解析版本落后的历史题库时同样执行一次全量重解析，与 bootstrap 对齐
      try {
        vaults.reindexIfParseVersionStale()
      } catch {
        /* 目录暂时不可读等失败与 bootstrap 一致：静默忽略 */
      }
      vaults.startWatching()
      return database.getActiveVault() ?? switched
    },
    'vault.clearWarnings': () => {
      database.clearActiveVaultWarnings()
      return database.getActiveVault()
    },
    'vault.snapshots': (params) => database.listVaultSnapshots(params.vaultId),
    'vault.rollback': (params) => {
      const rolledBack = database.rollbackVaultSnapshot(params.snapshotId)
      vaults.startWatching()
      return rolledBack
    },
    'vault.search': (params) => database.listQuestions(params),
    'vault.listSummary': (params) => database.listQuestionSummaries(params),
    'vault.question': (params) => database.getQuestion(params.id),
    'questions.update': (params) => vaults.updateQuestion(params),
    'vault.normalizeRegions': () => database.normalizeActiveVaultRegions(),
    'vault.categories': (params) => database.listCategories(params),
    'vault.facets': (params) => database.getQuestionFacets(params?.subject, params?.region),
    'vault.asset': (params) => {
      try {
        return vaults.readAssetDataUrl(params.sourceFilePath, params.assetPath)
      } catch {
        // 暂存产物（任务 raw 目录）不在知识库内——回退到任务目录校验读取
        return knowledgeBuilder.readJobAssetDataUrl(params.sourceFilePath, params.assetPath)
      }
    },
    'documents.list': (params) => database.listDocuments(params)
  }
}
