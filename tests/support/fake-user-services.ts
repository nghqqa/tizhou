// 服务端集成测试用的替身业务服务：AI 与 Agent 不发真实请求，流式输出同步产生，便于断言事件路由与调用次数。
// 学习、题库等服务用真实实现（绑定到该用户真实的学习库），这样测试走的是真实的隔离路径
import { vi } from 'vitest'
import type { AgentStreamEvent } from '../../src/shared/contracts'
import { StudyService } from '../../src/main/services/study'
import { VaultService } from '../../src/main/services/vault'
import type { UserServicesFactory } from '../../src/server/users/user-store'

export interface FakeUserServices {
  /** 传给服务端的装配函数 */
  factory: UserServicesFactory
  askStream: ReturnType<typeof vi.fn>
  ask: ReturnType<typeof vi.fn>
  agentRun: ReturnType<typeof vi.fn>
  cancelStream: ReturnType<typeof vi.fn>
  evaluateConstructed: ReturnType<typeof vi.spyOn>
  /** 保存个人模型配置时走的是真实 AiService；这里只记录 dispose 被调用的次数 */
  dispose: ReturnType<typeof vi.fn>
}

export function createFakeUserServices(
  database: ConstructorParameters<typeof StudyService>[0]
): FakeUserServices {
  const askStream = vi.fn(
    async (_params: { requestId?: string }, callbacks: { onChunk: (delta: string) => void }) => {
      callbacks.onChunk('你好')
      callbacks.onChunk('，世界')
      return { content: '你好，世界', provider: 'fake', model: 'fake-model' }
    }
  )
  const ask = vi.fn(async () => ({ content: 'OK', provider: 'fake', model: 'fake-model' }))
  const cancelStream = vi.fn(() => true)
  const dispose = vi.fn()
  const ai = {
    askStream,
    ask,
    cancelStream,
    dispose,
    getConfig: () => ({
      provider: 'openai',
      protocol: 'openai-chat',
      baseUrl: '',
      model: 'fake-model',
      temperature: 0.3,
      maxTokens: 1024,
      hasApiKey: false,
      verified: false
    })
  }
  const study = new StudyService(database, ai as never)
  const evaluateConstructed = vi
    .spyOn(study, 'evaluateConstructed')
    .mockImplementation(async (input: { promptId?: string; requestId?: string }, options) => {
      options?.onChunk?.('批改片段')
      return {
        id: 'eval-1',
        promptId: input.promptId ?? 'p',
        score: 8,
        dimensions: [],
        summary: '不错',
        suggestions: [],
        createdAt: '2026-12-14T00:00:00.000Z',
        provider: 'fake'
      }
    })
  const agentRun = vi.fn(
    async (input: { requestId: string }, emit: (event: AgentStreamEvent) => void) => {
      emit({ requestId: input.requestId, type: 'status', text: '开始分析' })
      emit({ requestId: input.requestId, type: 'chunk', delta: '结论' })
      return {
        content: '结论',
        toolSteps: [],
        proposals: [],
        provider: 'fake',
        model: 'fake-model'
      }
    }
  )
  const agent = { run: agentRun, cancel: vi.fn(() => true), executeAction: vi.fn() }
  return {
    factory: () =>
      ({
        vaults: new VaultService(database),
        ai,
        study,
        agent
      }) as unknown as ReturnType<UserServicesFactory>,
    askStream,
    ask,
    agentRun,
    cancelStream,
    evaluateConstructed,
    dispose
  }
}
