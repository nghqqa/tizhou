import type { WorkbenchMethod } from './contracts'

/** 单个 RPC 方法在 Web / App 端的访问级别：
 *  - web：允许调用（含读写当前用户数据）
 *  - web-readonly：允许调用且只读（不写入任何数据、无外部副作用），属于 web 的子集
 *  - desktop-only：仅桌面端可用，服务端一律拒绝 */
export type RpcAccessLevel = 'web' | 'web-readonly' | 'desktop-only'

/** Web / App 访问策略总表。
 *  类型为 Record<WorkbenchMethod, …>：contracts.ts 新增方法后必须在此归类，否则 typecheck 失败，
 *  不会因为遗漏而意外暴露到网络端（默认拒绝）。归类口径见 docs/multiplatform-plan.md 第 4.2 节。 */
export const RPC_ACCESS_POLICY: Readonly<Record<WorkbenchMethod, RpcAccessLevel>> = Object.freeze({
  // ---- 初始化与工作台 ----
  bootstrap: 'web',
  'dashboard.get': 'web-readonly',
  'settings.get': 'web-readonly',
  'settings.save': 'web',
  'user.resetLearningData': 'web',

  // ---- 只读题库与文档（服务端题库为只读公共库，仅开放读接口） ----
  'vault.active': 'web-readonly',
  'vault.search': 'web-readonly',
  'vault.listSummary': 'web-readonly',
  'vault.question': 'web-readonly',
  'vault.categories': 'web-readonly',
  'vault.facets': 'web-readonly',
  'documents.list': 'web-readonly',
  // 本地目录管理、重建索引与快照回滚仅桌面端可用；vault.list 会带出题库在服务器上的目录路径；
  // vault.asset（data URL）在网页端由 GET /api/assets 取代
  'vault.choose': 'desktop-only',
  'vault.connect': 'desktop-only',
  'vault.reindex': 'desktop-only',
  'vault.list': 'desktop-only',
  'vault.switch': 'desktop-only',
  'vault.clearWarnings': 'desktop-only',
  'vault.snapshots': 'desktop-only',
  'vault.rollback': 'desktop-only',
  'vault.normalizeRegions': 'desktop-only',
  'vault.asset': 'desktop-only',
  // 原地改写题库文件仅桌面端可用
  'questions.update': 'desktop-only',

  // ---- 刷题与错题复习（读写当前用户的独立数据库） ----
  'questions.get': 'web-readonly',
  'questions.userMeta': 'web-readonly',
  'questions.library': 'web-readonly',
  'questions.similar': 'web-readonly',
  'wrongQuestion.setCause': 'web',
  // 抽题全在内存完成（adaptive / review 模式只读取作答与复习数据），不建会话、不落库
  'practice.select': 'web-readonly',
  'practice.session.start': 'web',
  'practice.session.active': 'web-readonly',
  'practice.session.results': 'web-readonly',
  'practice.session.update': 'web',
  'practice.session.complete': 'web',
  'attempt.submit': 'web',
  'favorite.set': 'web',
  'favorite.get': 'web-readonly',
  'note.save': 'web',
  'note.get': 'web-readonly',
  'review.due': 'web-readonly',
  'review.rate': 'web',
  'review.enqueue': 'web',
  'snippets.list': 'web-readonly',
  'snippets.save': 'web',
  'snippets.delete': 'web',
  // 写本地磁盘文件的导出仅桌面端可用（网页端在前端生成下载内容）
  'questions.library.export': 'desktop-only',

  // ---- 模考与申论 ----
  'exam.create': 'web',
  'exam.active': 'web-readonly',
  'exam.save': 'web',
  'exam.finish': 'web',
  'exam.abandon': 'web',
  'exam.history': 'web-readonly',
  'exam.get': 'web-readonly',
  'exam.papers': 'web-readonly',
  'exam.createPaper': 'web',
  'exam.shenlunPapers': 'web-readonly',
  'exam.createShenlunPaper': 'web',
  'exam.paperMatrix': 'web-readonly',
  'draft.save': 'web',
  'draft.get': 'web-readonly',
  'constructed.evaluate': 'web',
  'constructed.saveSelfCheck': 'web',
  'constructed.history': 'web-readonly',

  // ---- 报告与计划 ----
  'reports.get': 'web-readonly',
  'diagnosis.get': 'web-readonly',
  'plan.preview': 'web-readonly',
  'plan.apply': 'web',
  'plan.active': 'web-readonly',
  'plan.item.complete': 'web',
  'plan.recordRead': 'web',
  'plan.cancel': 'web',
  // 写本地磁盘或 Obsidian 库的导出仅桌面端可用
  'reports.exportMarkdown': 'desktop-only',
  'reports.exportObsidian': 'desktop-only',

  // ---- AI 助教与记忆（受服务端 AI 模式策略约束） ----
  'ai.config.get': 'web-readonly',
  'ai.config.save': 'web',
  'ai.config.clearCredential': 'web',
  'ai.providers': 'web-readonly',
  'ai.models.discover': 'web',
  'ai.test': 'web',
  'ai.ask': 'web',
  'ai.askStream': 'web',
  'ai.stream.cancel': 'web',
  'ai.conversations.list': 'web-readonly',
  'ai.conversations.save': 'web',
  'ai.conversations.delete': 'web',
  'agent.run': 'web',
  'agent.cancel': 'web',
  'agent.action.execute': 'web',
  'memory.list': 'web-readonly',
  'memory.save': 'web',
  'memory.toggle': 'web',
  'memory.delete': 'web',
  'aiTraining.record': 'web',
  'aiTraining.history': 'web-readonly',
  // 视觉模型按页精校只服务于知识库工坊，随工坊一并留在桌面端
  'ai.vlmConfig.get': 'desktop-only',
  'ai.vlmConfig.save': 'desktop-only',
  'ai.vlmConfig.clearCredential': 'desktop-only',
  'ai.vlmConfig.test': 'desktop-only',

  // ---- 明确禁止（桌面专属，服务端不可达） ----
  // 本地 Python / OCR 知识工坊
  'knowledgeBuilder.source.choose': 'desktop-only',
  'knowledgeBuilder.source.scan': 'desktop-only',
  'knowledgeBuilder.engine.status': 'desktop-only',
  'knowledgeBuilder.engine.install': 'desktop-only',
  'knowledgeBuilder.engine.gpu.install': 'desktop-only',
  'knowledgeBuilder.engine.gpu.remove': 'desktop-only',
  'knowledgeBuilder.engine.mirror.set': 'desktop-only',
  'knowledgeBuilder.job.start': 'desktop-only',
  'knowledgeBuilder.job.latest': 'desktop-only',
  'knowledgeBuilder.job.get': 'desktop-only',
  'knowledgeBuilder.job.cancel': 'desktop-only',
  'knowledgeBuilder.job.retry': 'desktop-only',
  'knowledgeBuilder.job.revert': 'desktop-only',
  'knowledgeBuilder.artifact.get': 'desktop-only',
  'knowledgeBuilder.artifact.updateMarkdown': 'desktop-only',
  'knowledgeBuilder.artifact.vlmProofread': 'desktop-only',
  'knowledgeBuilder.artifact.review': 'desktop-only',
  'knowledgeBuilder.artifacts.reviewMany': 'desktop-only',
  'knowledgeBuilder.evidence.get': 'desktop-only',
  'knowledgeBuilder.cache.stats': 'desktop-only',
  'knowledgeBuilder.cache.clear': 'desktop-only',
  'knowledgeBuilder.publish': 'desktop-only',
  // Obsidian 联动
  'integration.get': 'desktop-only',
  'integration.save': 'desktop-only',
  'integration.openObsidian': 'desktop-only',
  'obsidian.backups': 'desktop-only',
  'obsidian.backup': 'desktop-only',
  'obsidian.restore': 'desktop-only',
  'obsidian.safeMode': 'desktop-only',
  // 应用内自动更新
  'app.update.status': 'desktop-only',
  'app.update.check': 'desktop-only',
  'app.update.download': 'desktop-only',
  'app.update.install': 'desktop-only',
  // 线上公共题库一键导入（下载并写入本机题库目录与本地数据库）
  'publicBank.status': 'desktop-only',
  'publicBank.import': 'desktop-only',
  'publicBank.cancel': 'desktop-only',
  // 系统对话框与本地路径
  'folder.pick': 'desktop-only',
  'shell.openPath': 'desktop-only',
  // 本地数据备份与迁移包
  'backup.create': 'desktop-only',
  'backup.list': 'desktop-only',
  'backup.restore': 'desktop-only',
  'migration.export': 'desktop-only',
  'migration.import': 'desktop-only',
  // 本机运行时诊断（数据目录、可执行文件路径等）
  'diagnostics.run': 'desktop-only',
  'diagnostics.export': 'desktop-only',
  'runtime.status': 'desktop-only',
  // 窗口控制
  'window.fullscreen.toggle': 'desktop-only',
  'window.fullscreen.get': 'desktop-only'
})

function methodsWithLevel(level: RpcAccessLevel): WorkbenchMethod[] {
  return (Object.keys(RPC_ACCESS_POLICY) as WorkbenchMethod[]).filter(
    (method) => RPC_ACCESS_POLICY[method] === level
  )
}

/** Web / App 允许调用的 RPC 白名单（含只读） */
export const WEB_ALLOWED_RPC_METHODS: readonly WorkbenchMethod[] = Object.freeze(
  (Object.keys(RPC_ACCESS_POLICY) as WorkbenchMethod[]).filter(
    (method) => RPC_ACCESS_POLICY[method] !== 'desktop-only'
  )
)

/** 白名单中只读、不产生任何写入的接口（是 WEB_ALLOWED_RPC_METHODS 的子集） */
export const WEB_READ_ONLY_RPC_METHODS: readonly WorkbenchMethod[] = Object.freeze(
  methodsWithLevel('web-readonly')
)

/** 仅桌面端可用、服务端必须拒绝的接口 */
export const WEB_FORBIDDEN_RPC_METHODS: readonly WorkbenchMethod[] = Object.freeze(
  methodsWithLevel('desktop-only')
)

const allowedMethodSet: ReadonlySet<string> = new Set(WEB_ALLOWED_RPC_METHODS)
const readOnlyMethodSet: ReadonlySet<string> = new Set(WEB_READ_ONLY_RPC_METHODS)

export function isWebRpcAllowed(method: string): method is WorkbenchMethod {
  return allowedMethodSet.has(method)
}

export function isWebRpcReadOnly(method: string): boolean {
  return readOnlyMethodSet.has(method)
}
