import type { QuestionOption } from './vault'

export type AiProvider =
  | 'deepseek'
  | 'moonshot'
  | 'minimax'
  | 'qwen'
  | 'zhipu'
  | 'doubao'
  | 'openai'
  | 'anthropic'
  | 'google'
  | 'openrouter'
  | 'ollama'
  | 'lmstudio'
  | 'openai-compatible'

export type AiProtocol =
  | 'openai-chat'
  | 'openai-responses'
  | 'anthropic-messages'
  | 'google-generate-content'
  | 'ollama-openai'

export interface AiProviderInfo {
  id: AiProvider
  name: string
  protocol: AiProtocol
  defaultBaseUrl: string
  defaultModel: string
  local: boolean
  apiKeyRequired: boolean
}

export interface AiConfigInput {
  provider: AiProvider
  protocol: AiProtocol
  baseUrl: string
  model: string
  apiKey?: string
  temperature: number
  maxTokens: number
}

export interface AiConfigView extends Omit<AiConfigInput, 'apiKey'> {
  hasApiKey: boolean
  verified: boolean
  lastCheckedAt?: string
  lastError?: string
  /** Key 的来源（仅服务端返回）：platform 表示当前用的是平台配置的模型与 Key，个人配置不生效 */
  keySource?: 'user' | 'platform'
}

/** 多模态消息图片载荷：仅 VLM 按页精校等显式开启的功能使用；纯文本调用不传即完全兼容 */
export interface AiImageInput {
  mimeType: 'image/jpeg' | 'image/png'
  /** data URL（data:image/jpeg;base64,...），主进程按协议适配为各服务格式 */
  dataUrl: string
}

export interface LearnerMemory {
  id: string
  category: string
  content: string
  evidence: string
  source: 'agent' | 'user'
  enabled: boolean
  createdAt: string
  updatedAt: string
}

export interface AgentToolStep {
  id: string
  toolName: string
  label: string
  mode: 'read' | 'write'
  argsSummary: string
  status: 'running' | 'done' | 'error'
  resultSummary?: string
  durationMs?: number
}

export type AgentActionKind =
  'start_practice' | 'enqueue_review' | 'save_note' | 'save_memory' | 'apply_plan'

export interface AgentActionProposal {
  id: string
  kind: AgentActionKind
  title: string
  summary: string
  reason: string
  previewItems?: string[]
  payload: Record<string, unknown>
  status: 'pending' | 'approved' | 'rejected' | 'error'
  resultMessage?: string
  navigateTo?: string
}

export interface AiMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
  images?: AiImageInput[]
  toolSteps?: AgentToolStep[]
  proposals?: AgentActionProposal[]
}

export interface AiConversation {
  id: string
  title: string
  questionId?: string
  messages: AiMessage[]
  createdAt: string
  updatedAt: string
}

export interface AiAskInput {
  messages: AiMessage[]
  purpose: 'chat' | 'explain' | 'evaluate' | 'variant' | 'plan' | 'knowledge'
  requestId?: string
}

export interface AiAskResult {
  content: string
  provider: string
  model: string
  usage?: { promptTokens?: number; completionTokens?: number; totalTokens?: number }
  finishReason?: string
  aborted?: boolean
}

export interface AiStreamEvent {
  requestId: string
  type: 'chunk' | 'reset' | 'done' | 'error' | 'aborted'
  delta?: string
  content?: string
  error?: string
}

export interface AgentRunInput {
  requestId: string
  messages: Array<{ role: 'user' | 'assistant'; content: string }>
  questionId?: string
}

export interface AgentRunResult {
  content: string
  toolSteps: AgentToolStep[]
  proposals: AgentActionProposal[]
  provider: string
  model: string
  aborted?: boolean
}

export interface AgentActionExecuteResult {
  ok: boolean
  message: string
  navigateTo?: string
  savedMemory?: LearnerMemory
}

export interface AgentStreamEvent {
  requestId: string
  type:
    'status' | 'tool_start' | 'tool_result' | 'proposal' | 'chunk' | 'done' | 'aborted' | 'error'
  text?: string
  step?: AgentToolStep
  proposal?: AgentActionProposal
  delta?: string
  content?: string
  toolSteps?: AgentToolStep[]
  proposals?: AgentActionProposal[]
  error?: string
}

/** VLM 精校模型来源：reuse-main 直接复用全局 AI 配置；custom 单独配置视觉模型 */
export type VlmModelMode = 'reuse-main' | 'custom'

export interface VlmConfigInput {
  /** 总开关：关闭时 100% 本地离线，绝不发送任何图片到外部服务 */
  enabled: boolean
  mode: VlmModelMode
  /** mode='custom' 时的视觉模型配置（复用 AiProvider/AiProtocol 枚举与 SSRF 校验） */
  provider?: AiProvider
  protocol?: AiProtocol
  baseUrl?: string
  model?: string
  /** 仅在用户填写时更新；留空保持已保存凭据不变 */
  apiKey?: string
}

export interface VlmConfigView {
  enabled: boolean
  mode: VlmModelMode
  provider?: AiProvider
  protocol?: AiProtocol
  baseUrl?: string
  model?: string
  /** 只暴露是否存在，绝不回传明文密钥 */
  hasApiKey: boolean
  verified: boolean
  lastCheckedAt?: string
  lastError?: string
  /** 复用主模型时展示当前全局模型名（提示用户主模型是否适合看图） */
  mainProvider?: AiProvider
  mainModel?: string
}

/** 单产物按页 VLM 精校结果：只含建议，不落盘；由用户对比采纳后经 updateMarkdown 持久化 */
export interface VlmProofreadSuggestion {
  jobId: string
  artifactId: string
  /** 主进程重组后的完整 Markdown：YAML frontmatter（id/answer/options[].image 等）原样保留 */
  correctedMarkdown: string
  /** VLM 报告的变更说明（人工可读） */
  changes: string[]
  /** 存疑项（看不清/无法核对处，对应正文中的 [模糊待人工确认] 标记） */
  uncertainItems: string[]
  summary: string
  pages: Array<{ sourceId: string; pageNumber: number }>
}

export interface AiTrainingRecord {
  id: string
  sourceQuestionId: string
  stem: string
  options: QuestionOption[]
  answer: string[]
  explanation: string
  userAnswer: string[]
  correct: boolean
  createdAt: string
}
