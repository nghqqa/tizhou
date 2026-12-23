import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dialog } from 'electron'
import type { BrowserWindow } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import { createBuilderHandlers } from '../src/main/ipc/builder-handlers'
import { createDesktopHandlers } from '../src/main/ipc/desktop-handlers'
import { createExamHandlers } from '../src/main/ipc/exam-handlers'
import { createInsightsAiHandlers } from '../src/main/ipc/insights-ai-handlers'
import { createSettingsHandlers } from '../src/main/ipc/settings-handlers'
import { createStudyHandlers } from '../src/main/ipc/study-handlers'
import { createSystemHandlers } from '../src/main/ipc/system-handlers'
import type { BusinessContext, IpcContext } from '../src/main/ipc/types'
import { createVaultHandlers } from '../src/main/ipc/vault-handlers'
import type {
  AiAskInput,
  AgentRunInput,
  AgentStreamEvent,
  AppSettings
} from '../src/shared/contracts'
import { RPC_ACCESS_POLICY } from '../src/shared/rpc-policy'

// Node 环境导入桌面宿主模块（desktop/system/builder、pdf-export）的前提：electron 打桩
vi.mock('electron', () => ({
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
  shell: {},
  BrowserWindow: class {},
  ipcMain: { handle: () => {} }
}))
// desktop-handlers 里的写盘打桩：便于断言「取消导出时不落盘」，其余 fs 能力保持真实实现
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return { ...actual, writeFileSync: vi.fn() }
})

const here = dirname(fileURLToPath(import.meta.url))

function makeBusinessContext(overrides: Partial<BusinessContext> = {}): BusinessContext {
  return {
    database: {} as BusinessContext['database'],
    vaults: {} as BusinessContext['vaults'],
    ai: {} as BusinessContext['ai'],
    study: {} as BusinessContext['study'],
    agent: {} as BusinessContext['agent'],
    isE2EMode: false,
    pushEvent: vi.fn(),
    ...overrides
  } as unknown as BusinessContext
}

function makeIpcContext(overrides: Partial<IpcContext> = {}): IpcContext {
  return {
    ...makeBusinessContext(),
    migration: {} as IpcContext['migration'],
    integrations: {} as IpcContext['integrations'],
    knowledgeBuilder: {} as IpcContext['knowledgeBuilder'],
    diagnostics: {} as IpcContext['diagnostics'],
    updater: {} as IpcContext['updater'],
    publicBank: {} as IpcContext['publicBank'],
    dataDirectory: '/tmp/tizhou-test',
    getMainWindow: () => null,
    applyWindowZoom: vi.fn(),
    relaunchApp: vi.fn(),
    ...overrides
  } as unknown as IpcContext
}

function makeSettings(overrides: Partial<AppSettings> = {}): AppSettings {
  return {
    theme: 'dark',
    uiScale: 1,
    dailyTarget: 20,
    defaultPracticeCount: 10,
    defaultExamMinutes: 120,
    reduceMotion: false,
    autoBackup: true,
    backupRetention: 10,
    autoCheckUpdates: true,
    hapticsEnabled: true,
    ...overrides
  }
}

describe('IPC 路由边界', () => {
  it('八个工厂注册的并集恰好覆盖全部 RPC 方法，且任一方法不出现在两个工厂里', () => {
    const business = makeBusinessContext()
    const desktop = makeIpcContext()
    const groups = [
      createSettingsHandlers(business),
      createVaultHandlers(business),
      createStudyHandlers(business),
      createExamHandlers(business),
      createInsightsAiHandlers(business),
      createBuilderHandlers(desktop),
      createDesktopHandlers(desktop),
      createSystemHandlers(desktop)
    ]
    // 任意两组之间的方法键不得相交，防止对象展开时静默覆盖另一个处理器
    for (let i = 0; i < groups.length; i++) {
      for (let j = i + 1; j < groups.length; j++) {
        const overlap = Object.keys(groups[i]!).filter((key) => Object.hasOwn(groups[j]!, key))
        expect(overlap).toEqual([])
      }
    }
    const allKeys = groups.flatMap((group) => Object.keys(group)).sort()
    expect(allKeys).toEqual(Object.keys(RPC_ACCESS_POLICY).sort())
  })

  it('纯业务处理器源码不依赖 electron 也不引用 getMainWindow，签名为 BusinessContext', () => {
    const pureFiles: Array<[file: string, factory: string]> = [
      ['settings-handlers.ts', 'createSettingsHandlers'],
      ['vault-handlers.ts', 'createVaultHandlers'],
      ['study-handlers.ts', 'createStudyHandlers'],
      ['exam-handlers.ts', 'createExamHandlers'],
      ['insights-ai-handlers.ts', 'createInsightsAiHandlers']
    ]
    for (const [file, factory] of pureFiles) {
      const source = readFileSync(resolve(here, '../src/main/ipc', file), 'utf8')
      expect(source, file).not.toContain("from 'electron'")
      expect(source, file).not.toContain("require('electron')")
      expect(source, file).not.toContain('getMainWindow')
      expect(source, file).toContain(factory)
      expect(source, file).toContain('ctx: BusinessContext')
    }
  })

  it('constructed.evaluate：带 requestId 时转发 chunk/reset 事件，无 requestId 时不推送', async () => {
    const pushEvent = vi.fn()
    const evaluation = {
      id: 'eval-1',
      promptId: 'q-1',
      score: 6,
      dimensions: [],
      summary: '尚可',
      suggestions: [],
      createdAt: '2026-01-01T00:00:00.000Z',
      provider: 'openai'
    }
    const study = {
      evaluateConstructed: vi.fn(
        async (
          _input: unknown,
          options?: { onChunk?: (delta: string) => void; onReset?: () => void }
        ) => {
          options?.onChunk?.('第一段')
          options?.onReset?.()
          return evaluation
        }
      )
    }
    const ctx = makeBusinessContext({
      study: study as unknown as BusinessContext['study'],
      pushEvent
    })
    const handlers = createStudyHandlers(ctx)

    await handlers['constructed.evaluate']({
      promptId: 'q-1',
      title: '大作文',
      content: '正文内容',
      requestId: 'req-eval'
    })
    expect(pushEvent).toHaveBeenCalledTimes(2)
    expect(pushEvent).toHaveBeenNthCalledWith(1, {
      channel: 'workbench:ai-stream',
      payload: { requestId: 'req-eval', type: 'chunk', delta: '第一段' }
    })
    expect(pushEvent).toHaveBeenNthCalledWith(2, {
      channel: 'workbench:ai-stream',
      payload: { requestId: 'req-eval', type: 'reset' }
    })

    pushEvent.mockClear()
    await handlers['constructed.evaluate']({
      promptId: 'q-1',
      title: '大作文',
      content: '正文内容'
    })
    expect(study.evaluateConstructed).toHaveBeenLastCalledWith(expect.anything(), undefined)
    expect(pushEvent).not.toHaveBeenCalled()
  })

  it('ai.askStream：转发每个 chunk，随后发 done（aborted 时为 aborted）事件并返回结果', async () => {
    const pushEvent = vi.fn()
    const ai = {
      askStream: vi.fn(
        async (
          _input: AiAskInput & { requestId: string },
          callbacks: { onChunk: (delta: string) => void }
        ) => {
          callbacks.onChunk('甲')
          callbacks.onChunk('乙')
          return { content: '甲乙', provider: 'openai', model: 'gpt' }
        }
      )
    }
    const handlers = createInsightsAiHandlers(
      makeBusinessContext({ ai: ai as unknown as BusinessContext['ai'], pushEvent })
    )
    const params = { requestId: 'req-ai', purpose: 'chat' } as AiAskInput & { requestId: string }

    await expect(handlers['ai.askStream'](params)).resolves.toEqual({
      content: '甲乙',
      provider: 'openai',
      model: 'gpt'
    })
    expect(pushEvent).toHaveBeenCalledTimes(3)
    expect(pushEvent).toHaveBeenNthCalledWith(1, {
      channel: 'workbench:ai-stream',
      payload: { requestId: 'req-ai', type: 'chunk', delta: '甲' }
    })
    expect(pushEvent).toHaveBeenNthCalledWith(2, {
      channel: 'workbench:ai-stream',
      payload: { requestId: 'req-ai', type: 'chunk', delta: '乙' }
    })
    expect(pushEvent).toHaveBeenNthCalledWith(3, {
      channel: 'workbench:ai-stream',
      payload: { requestId: 'req-ai', type: 'done', content: '甲乙' }
    })
  })

  it('ai.askStream：stub 以 aborted 结束时发 aborted 事件', async () => {
    const pushEvent = vi.fn()
    const ai = {
      askStream: vi.fn(async () => ({
        content: '部分内容',
        provider: 'openai',
        model: 'gpt',
        aborted: true
      }))
    }
    const handlers = createInsightsAiHandlers(
      makeBusinessContext({ ai: ai as unknown as BusinessContext['ai'], pushEvent })
    )
    const params = { requestId: 'req-stop', purpose: 'chat' } as AiAskInput & { requestId: string }
    await handlers['ai.askStream'](params)
    expect(pushEvent).toHaveBeenCalledTimes(1)
    expect(pushEvent).toHaveBeenCalledWith({
      channel: 'workbench:ai-stream',
      payload: { requestId: 'req-stop', type: 'aborted', content: '部分内容' }
    })
  })

  it('ai.askStream：stub 拒绝时发 error 事件并原样抛出', async () => {
    const pushEvent = vi.fn()
    const failure = new Error('网络中断')
    const ai = {
      askStream: vi.fn(async () => {
        throw failure
      })
    }
    const handlers = createInsightsAiHandlers(
      makeBusinessContext({ ai: ai as unknown as BusinessContext['ai'], pushEvent })
    )
    const params = { requestId: 'req-err', purpose: 'chat' } as AiAskInput & { requestId: string }
    await expect(handlers['ai.askStream'](params)).rejects.toBe(failure)
    expect(pushEvent).toHaveBeenCalledTimes(1)
    expect(pushEvent).toHaveBeenCalledWith({
      channel: 'workbench:ai-stream',
      payload: { requestId: 'req-err', type: 'error', error: '网络中断' }
    })
  })

  it('agent.run：把 stub 发出的每个事件原样转发到 workbench:agent-event', async () => {
    const pushEvent = vi.fn()
    const emitted: AgentStreamEvent[] = [
      { requestId: 'req-agent', type: 'status', text: '开始分析' },
      { requestId: 'req-agent', type: 'chunk', delta: '部分' },
      { requestId: 'req-agent', type: 'done', content: '结论' }
    ]
    const agent = {
      run: vi.fn(async (_input: AgentRunInput, emit: (event: AgentStreamEvent) => void) => {
        for (const event of emitted) emit(event)
        return { content: '结论', toolSteps: [], proposals: [], provider: 'openai', model: 'gpt' }
      })
    }
    const handlers = createInsightsAiHandlers(
      makeBusinessContext({ agent: agent as unknown as BusinessContext['agent'], pushEvent })
    )

    await handlers['agent.run']({
      requestId: 'req-agent',
      messages: [{ role: 'user', content: '帮我诊断' }]
    })
    expect(pushEvent).toHaveBeenCalledTimes(3)
    emitted.forEach((event, index) => {
      expect(pushEvent).toHaveBeenNthCalledWith(index + 1, {
        channel: 'workbench:agent-event',
        payload: event
      })
    })
  })

  it('settings.save：返回保存结果并在有钩子时回调，无钩子时同样可用', async () => {
    const saved = makeSettings({ uiScale: 1.25, autoCheckUpdates: false })
    const database = { saveAppSettings: vi.fn(() => saved) }
    const onSettingsSaved = vi.fn()
    const withHook = createSettingsHandlers(
      makeBusinessContext({
        database: database as unknown as BusinessContext['database'],
        onSettingsSaved
      })
    )
    const params = { uiScale: 1.25 }
    expect(withHook['settings.save'](params)).toBe(saved)
    expect(database.saveAppSettings).toHaveBeenCalledWith(params)
    expect(onSettingsSaved).toHaveBeenCalledTimes(1)
    expect(onSettingsSaved).toHaveBeenCalledWith(saved)

    const withoutHook = createSettingsHandlers(
      makeBusinessContext({ database: database as unknown as BusinessContext['database'] })
    )
    expect(withoutHook['settings.save']({ uiScale: 1 })).toBe(saved)
    expect(onSettingsSaved).toHaveBeenCalledTimes(1)
  })

  it('vault.choose：按主窗口有无分别带/不带父窗口调对话框，取消时返回 undefined', async () => {
    const showOpenDialog = vi.mocked(dialog.showOpenDialog)
    showOpenDialog.mockClear()

    const withoutWin = createDesktopHandlers(makeIpcContext({ getMainWindow: () => null }))
    showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: ['E:/笔记库'] })
    await expect(withoutWin['vault.choose'](undefined)).resolves.toBe('E:/笔记库')
    expect(showOpenDialog.mock.calls[0] as unknown[]).toHaveLength(1)

    const win = { isDestroyed: () => false } as unknown as BrowserWindow
    const withWin = createDesktopHandlers(makeIpcContext({ getMainWindow: () => win }))
    showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: ['E:/另一个库'] })
    await expect(withWin['vault.choose'](undefined)).resolves.toBe('E:/另一个库')
    const call = showOpenDialog.mock.calls[1] as unknown[]
    expect(call).toHaveLength(2)
    expect(call[0]).toBe(win)

    showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] })
    await expect(withWin['vault.choose'](undefined)).resolves.toBeUndefined()
  })

  it('questions.library.export：保存对话框取消时返回 undefined 且不写任何文件', async () => {
    const showSaveDialog = vi.mocked(dialog.showSaveDialog)
    vi.mocked(writeFileSync).mockClear()
    const database = { listQuestionLibrary: vi.fn(() => [{ id: 'q-1' }]) }
    const handlers = createDesktopHandlers(
      makeIpcContext({ database: database as unknown as IpcContext['database'] })
    )
    showSaveDialog.mockResolvedValueOnce({ canceled: true, filePath: '' })
    const params = { tab: 'wrong', format: 'markdown' } as unknown as Parameters<
      (typeof handlers)['questions.library.export']
    >[0]
    await expect(handlers['questions.library.export'](params)).resolves.toBeUndefined()
    expect(database.listQuestionLibrary).toHaveBeenCalledTimes(1)
    expect(writeFileSync).not.toHaveBeenCalled()
  })

  it('questions.library.export：HTML 导出优先异步补取未落盘配图并内嵌', async () => {
    const showSaveDialog = vi.mocked(dialog.showSaveDialog)
    vi.mocked(writeFileSync).mockClear()
    const database = {
      listQuestionLibrary: vi.fn(() => [
        {
          question: {
            id: 'bank:q-1',
            vaultId: 'bank',
            subject: 'xingce',
            category: '判断推理',
            type: 'single',
            stem: '题干 ![图](../attachments/q1.png)',
            options: [{ key: 'A', text: '甲', image: '../attachments/a.png' }],
            answer: ['A'],
            explanation: '解析',
            difficulty: 2,
            tags: [],
            filePath: 'xingce/q1.md'
          },
          wrongCount: 1,
          isFavorite: false,
          note: ''
        }
      ])
    }
    const readAssetDataUrlAsync = vi.fn(
      async (_source: string, assetPath: string) =>
        `data:image/png;base64,${Buffer.from(assetPath).toString('base64')}`
    )
    const readAssetDataUrl = vi.fn(() => {
      throw new Error('不应在预取命中时退回同步读盘')
    })
    const handlers = createDesktopHandlers(
      makeIpcContext({
        database: database as unknown as IpcContext['database'],
        vaults: {
          readAssetDataUrlAsync,
          readAssetDataUrl
        } as unknown as IpcContext['vaults']
      })
    )
    showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: 'E:/tmp/export.html' })
    const params = {
      tab: 'wrong',
      format: 'html',
      includeAnswers: true,
      includeNotes: false
    } as unknown as Parameters<(typeof handlers)['questions.library.export']>[0]
    await expect(handlers['questions.library.export'](params)).resolves.toBe('E:/tmp/export.html')
    expect(readAssetDataUrlAsync).toHaveBeenCalledTimes(2)
    expect(readAssetDataUrl).not.toHaveBeenCalled()
    const html = vi.mocked(writeFileSync).mock.calls[0]?.[1] as string
    expect(html).toContain('data:image/png;base64,')
  })
})
