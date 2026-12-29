// Web / App RPC 访问策略单测：白名单与禁止列表互斥且覆盖全部方法，桌面高危接口绝不放行，
// 只读列表只收不写入的接口。策略总表的类型为 Record<WorkbenchMethod, …>，新增方法未归类时
// typecheck 直接失败，这里的断言守住归类本身不出错。
import { describe, expect, it } from 'vitest'
import {
  RPC_ACCESS_POLICY,
  WEB_ALLOWED_RPC_METHODS,
  WEB_FORBIDDEN_RPC_METHODS,
  WEB_READ_ONLY_RPC_METHODS,
  isWebRpcAllowed,
  isWebRpcReadOnly
} from '../src/shared/rpc-policy'

/** 方案第 4.2 节「明确禁止」清单的逐条抄录：与策略表相互独立，防止归类写错时自洽通过 */
const DESKTOP_ONLY_METHODS = [
  'folder.pick',
  'shell.openPath',
  'runtime.status',
  'integration.get',
  'integration.save',
  'integration.openObsidian',
  'obsidian.backups',
  'obsidian.backup',
  'obsidian.restore',
  'obsidian.safeMode',
  'backup.create',
  'backup.list',
  'backup.restore',
  'migration.export',
  'migration.import',
  'diagnostics.run',
  'diagnostics.export',
  'app.update.status',
  'app.update.check',
  'app.update.download',
  'app.update.install',
  'publicBank.status',
  'publicBank.import',
  'publicBank.cancel',
  'window.fullscreen.toggle',
  'window.fullscreen.get',
  'vault.choose',
  'vault.connect',
  'vault.reindex',
  'vault.switch',
  'vault.snapshots',
  'vault.rollback',
  'vault.normalizeRegions',
  'vault.clearWarnings',
  'questions.update',
  'questions.library.export',
  'reports.exportMarkdown',
  'reports.exportObsidian'
]

/** 整族禁止的前缀：本地文件系统、Python/OCR、Obsidian、更新、备份、诊断、窗口控制 */
const DESKTOP_ONLY_PREFIXES = [
  'knowledgeBuilder.',
  'obsidian.',
  'integration.',
  'app.update.',
  'publicBank.',
  'backup.',
  'migration.',
  'diagnostics.',
  'window.fullscreen.'
]

/** 明确会写入用户数据或配置的接口：绝不能被标成只读 */
const WRITE_METHODS = [
  'bootstrap',
  'settings.save',
  'user.resetLearningData',
  'wrongQuestion.setCause',
  'practice.session.start',
  'practice.session.update',
  'practice.session.complete',
  'attempt.submit',
  'favorite.set',
  'note.save',
  'review.rate',
  'review.enqueue',
  'snippets.save',
  'snippets.delete',
  'exam.create',
  'exam.save',
  'exam.finish',
  'exam.abandon',
  'exam.createPaper',
  'exam.createShenlunPaper',
  'draft.save',
  'constructed.evaluate',
  'constructed.saveSelfCheck',
  'plan.apply',
  'plan.item.complete',
  'plan.recordRead',
  'plan.cancel',
  'ai.config.save',
  'ai.config.clearCredential',
  'ai.test',
  'ai.ask',
  'ai.askStream',
  'ai.stream.cancel',
  'ai.conversations.save',
  'ai.conversations.delete',
  'agent.run',
  'agent.cancel',
  'agent.action.execute',
  'memory.save',
  'memory.toggle',
  'memory.delete',
  'aiTraining.record'
]

const allMethods = Object.keys(RPC_ACCESS_POLICY).sort()
const allowedSet = new Set<string>(WEB_ALLOWED_RPC_METHODS)
const forbiddenSet = new Set<string>(WEB_FORBIDDEN_RPC_METHODS)
const readOnlySet = new Set<string>(WEB_READ_ONLY_RPC_METHODS)

describe('RPC 访问策略总表', () => {
  it('每条归类都是合法的访问级别', () => {
    for (const method of allMethods) {
      expect(['web', 'web-readonly', 'desktop-only']).toContain(
        RPC_ACCESS_POLICY[method as keyof typeof RPC_ACCESS_POLICY]
      )
    }
  })

  it('白名单与禁止列表互斥，合起来正好覆盖全部方法', () => {
    const union = [...new Set([...WEB_ALLOWED_RPC_METHODS, ...WEB_FORBIDDEN_RPC_METHODS])].sort()
    expect(union).toEqual(allMethods)
    for (const method of allowedSet) expect(forbiddenSet.has(method)).toBe(false)
    for (const method of forbiddenSet) expect(allowedSet.has(method)).toBe(false)
  })

  it('三份列表内部无重复且已冻结', () => {
    for (const list of [
      WEB_ALLOWED_RPC_METHODS,
      WEB_FORBIDDEN_RPC_METHODS,
      WEB_READ_ONLY_RPC_METHODS
    ]) {
      expect(new Set(list).size).toBe(list.length)
      expect(Object.isFrozen(list)).toBe(true)
    }
    expect(Object.isFrozen(RPC_ACCESS_POLICY)).toBe(true)
  })
})

describe('桌面专属接口绝不放行到网络端', () => {
  it('方案列明的桌面专属方法全部在禁止列表', () => {
    for (const method of DESKTOP_ONLY_METHODS) {
      expect(forbiddenSet.has(method), `${method} 应被禁止`).toBe(true)
      expect(allowedSet.has(method), `${method} 不应在白名单`).toBe(false)
    }
  })

  it('桌面专属方法族没有任何成员进入白名单', () => {
    for (const prefix of DESKTOP_ONLY_PREFIXES) {
      const family = allMethods.filter((method) => method.startsWith(prefix))
      expect(family.length, `${prefix} 方法族不应为空`).toBeGreaterThan(0)
      for (const method of family) expect(forbiddenSet.has(method), `${method} 应被禁止`).toBe(true)
      expect(WEB_ALLOWED_RPC_METHODS.filter((method) => method.startsWith(prefix))).toEqual([])
    }
  })

  it('会暴露服务器路径或本机状态的读接口同样禁止', () => {
    // vault.list 带题库目录路径；vault.asset 在网页端由 /api/assets 取代；
    // ai.vlmConfig.* 只服务于知识库工坊
    for (const method of [
      'vault.list',
      'vault.asset',
      'ai.vlmConfig.get',
      'ai.vlmConfig.save',
      'ai.vlmConfig.clearCredential',
      'ai.vlmConfig.test'
    ]) {
      expect(forbiddenSet.has(method), `${method} 应被禁止`).toBe(true)
    }
  })
})

describe('只读列表', () => {
  it('是白名单的子集，且与策略表归类一致', () => {
    for (const method of readOnlySet) {
      expect(allowedSet.has(method), `${method} 应在白名单`).toBe(true)
      expect(RPC_ACCESS_POLICY[method as keyof typeof RPC_ACCESS_POLICY]).toBe('web-readonly')
    }
    const classified = allMethods.filter(
      (method) => RPC_ACCESS_POLICY[method as keyof typeof RPC_ACCESS_POLICY] === 'web-readonly'
    )
    expect([...readOnlySet].sort()).toEqual(classified)
  })

  it('只读题库、文档与抽题接口齐全', () => {
    for (const method of [
      'vault.active',
      'vault.search',
      'vault.listSummary',
      'vault.question',
      'vault.categories',
      'vault.facets',
      'documents.list',
      'practice.select',
      'plan.preview'
    ]) {
      expect(readOnlySet.has(method), `${method} 应为只读`).toBe(true)
    }
  })

  it('不含任何会写入的接口', () => {
    for (const method of WRITE_METHODS) {
      expect(readOnlySet.has(method), `${method} 不应标为只读`).toBe(false)
    }
  })
})

describe('白名单查询函数', () => {
  it('刷题、模考、申论、计划与 AI 接口对 Web 开放', () => {
    for (const method of [
      'bootstrap',
      'dashboard.get',
      'settings.get',
      'settings.save',
      'questions.get',
      'practice.select',
      'attempt.submit',
      'exam.create',
      'constructed.evaluate',
      'reports.get',
      'plan.apply',
      'ai.config.save',
      'ai.askStream',
      'agent.run',
      'memory.save'
    ]) {
      expect(isWebRpcAllowed(method), `${method} 应在白名单`).toBe(true)
    }
  })

  it('拒绝白名单之外、桌面专属与未知方法', () => {
    for (const method of [
      'vault.choose',
      'app.update.install',
      'shell.openPath',
      'not.a.method',
      ''
    ]) {
      expect(isWebRpcAllowed(method)).toBe(false)
    }
  })

  it('只读判定只对只读列表成员为真', () => {
    expect(isWebRpcReadOnly('vault.search')).toBe(true)
    expect(isWebRpcReadOnly('settings.get')).toBe(true)
    expect(isWebRpcReadOnly('attempt.submit')).toBe(false)
    expect(isWebRpcReadOnly('vault.choose')).toBe(false)
    expect(isWebRpcReadOnly('unknown')).toBe(false)
  })
})
