import { useEffect, useState } from 'react'
import { Button, Field, Input, Select, Slider } from '@fluentui/react-components'
import { ArrowRightIcon, WarningCircleIcon } from '@phosphor-icons/react'
import type {
  AiConfigInput,
  AiConfigView,
  AiProviderInfo,
  VlmConfigInput,
  VlmConfigView
} from '@shared/contracts'
import { formatFullDate, invoke } from '../../api'
import { ConfirmDialog, ErrorState, PageHeader, Section, StatusDot } from '../../components/ui'
import { useAppStore } from '../../store'
import { getCapabilities } from '../../transport'
import { VlmSettingsSection } from './VlmSettingsSection'
import { ManagedModelSummary } from './ManagedModelSummary'

export function ModelSettingsPage(): React.JSX.Element {
  const initial = useAppStore((state) => state.data!.ai)
  const initialize = useAppStore((state) => state.initialize)
  const showToast = useAppStore((state) => state.showToast)
  // VLM 按页精校只服务于知识库工坊，随工坊留在桌面端；网页端整块隐藏且不发起相关 RPC
  const vlmAvailable = getCapabilities().knowledgeBuilder
  // 服务端的 AI 策略（桌面端没有）：决定这里能不能配置自己的模型与 Key
  const policy = useAppStore((state) => state.data?.runtime?.ai)
  const managed = policy?.mode === 'managed'
  const [config, setConfig] = useState<AiConfigView>(initial)
  const [maxTokensInput, setMaxTokensInput] = useState(() => String(initial.maxTokens))
  const [providers, setProviders] = useState<AiProviderInfo[]>([])
  const [models, setModels] = useState<string[]>([])
  const [apiKey, setApiKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  // VLM 按页精校配置（默认关闭；reuse-main 复用主模型，custom 单独配置视觉模型）
  const [vlm, setVlm] = useState<VlmConfigView>()
  const [vlmMode, setVlmMode] = useState<VlmConfigView['mode']>('reuse-main')
  const [vlmProvider, setVlmProvider] = useState('qwen')
  const [vlmProtocol, setVlmProtocol] = useState('openai-chat')
  const [vlmBaseUrl, setVlmBaseUrl] = useState('')
  const [vlmModel, setVlmModel] = useState('')
  const [vlmApiKey, setVlmApiKey] = useState('')
  const [vlmBusy, setVlmBusy] = useState(false)
  const [pendingClearKind, setPendingClearKind] = useState<'main' | 'vlm' | null>(null)

  useEffect(() => {
    void invoke<AiProviderInfo[]>({ method: 'ai.providers' })
      .then(setProviders)
      .catch((cause) => setError(cause instanceof Error ? cause.message : '提供商列表加载失败'))
  }, [])

  useEffect(() => {
    // ai.vlmConfig.get 是桌面专属方法，网页端服务端会拒绝：跳过加载，避免未处理的 rejection
    if (!vlmAvailable) return
    void invoke<VlmConfigView>({ method: 'ai.vlmConfig.get' })
      .then((view) => {
        setVlm(view)
        setVlmMode(view.mode)
        if (view.provider) setVlmProvider(view.provider)
        if (view.protocol) setVlmProtocol(view.protocol)
        if (view.baseUrl) setVlmBaseUrl(view.baseUrl)
        if (view.model) setVlmModel(view.model)
      })
      .catch(() => undefined)
  }, [vlmAvailable])

  // 本机模型服务（Ollama、LM Studio）只允许回环地址：服务器不会替用户访问自己的端口，网页端不提供
  const selectableProviders = policy ? providers.filter((provider) => !provider.local) : providers
  const selectedProvider = selectableProviders.find((provider) => provider.id === config.provider)

  function inputConfig(): AiConfigInput {
    return {
      provider: config.provider,
      protocol: config.protocol,
      baseUrl: config.baseUrl,
      model: config.model,
      temperature: config.temperature,
      maxTokens: config.maxTokens,
      apiKey: apiKey || undefined
    }
  }

  async function save(): Promise<void> {
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const saved = await invoke<AiConfigView>({ method: 'ai.config.save', params: inputConfig() })
      setConfig(saved)
      setMaxTokensInput(String(saved.maxTokens))
      await initialize()
      setApiKey('')
      setMessage('配置已保存，请继续测试连接。')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '配置保存失败')
    } finally {
      setBusy(false)
    }
  }

  async function test(): Promise<void> {
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const result = await invoke<AiConfigView>({ method: 'ai.test' })
      setConfig(result)
      await initialize()
      if (result.verified) setMessage('连接测试通过。')
      else setError(result.lastError ?? '连接测试失败')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '连接测试失败')
    } finally {
      setBusy(false)
    }
  }

  async function discoverModels(): Promise<void> {
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const saved = await invoke<AiConfigView>({
        method: 'ai.config.save',
        params: inputConfig()
      })
      setConfig(saved)
      setApiKey('')
      const available = await invoke<string[]>({ method: 'ai.models.discover' })
      setModels(available)
      setMessage(
        available.length ? `已发现 ${available.length} 个可用模型。` : '服务未返回可选模型。'
      )
      await initialize()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '模型列表获取失败')
    } finally {
      setBusy(false)
    }
  }

  async function performClearCredential(): Promise<void> {
    setBusy(true)
    setError('')
    setMessage('')
    try {
      setConfig(await invoke<AiConfigView>({ method: 'ai.config.clearCredential' }))
      setApiKey('')
      setMessage('已删除本机加密凭据。')
      setPendingClearKind(null)
      showToast('已删除工作台模型凭据')
      await initialize()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '凭据删除失败')
    } finally {
      setBusy(false)
    }
  }

  function buildVlmParams(): VlmConfigInput {
    return {
      enabled: vlm?.enabled ?? false,
      mode: vlmMode,
      provider: vlmMode === 'custom' ? (vlmProvider as VlmConfigInput['provider']) : undefined,
      protocol: vlmMode === 'custom' ? (vlmProtocol as VlmConfigInput['protocol']) : undefined,
      baseUrl: vlmMode === 'custom' ? vlmBaseUrl : undefined,
      model: vlmMode === 'custom' ? vlmModel : undefined,
      apiKey: vlmApiKey || undefined
    }
  }

  async function saveVlmConfig(): Promise<void> {
    setVlmBusy(true)
    setError('')
    setMessage('')
    try {
      const view = await invoke<VlmConfigView>({
        method: 'ai.vlmConfig.save',
        params: buildVlmParams()
      })
      setVlm(view)
      setVlmApiKey('')
      setMessage('VLM 精校配置已保存。请点「测试视觉模型」验证图片输入可用。')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'VLM 配置保存失败')
    } finally {
      setVlmBusy(false)
    }
  }

  async function testVlm(): Promise<void> {
    setVlmBusy(true)
    setError('')
    setMessage('')
    try {
      const view = await invoke<VlmConfigView>({ method: 'ai.vlmConfig.test' })
      setVlm(view)
      if (view.verified) setMessage('视觉模型探活通过：图片输入可用。')
      else setError(view.lastError ?? '探活失败')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '探活失败')
    } finally {
      setVlmBusy(false)
    }
  }

  async function toggleVlmEnabled(checked: boolean): Promise<void> {
    setVlmBusy(true)
    setError('')
    setMessage('')
    try {
      const saveParams: VlmConfigInput =
        vlmMode === 'custom'
          ? { ...buildVlmParams(), enabled: checked }
          : { enabled: checked, mode: vlmMode }
      const view = await invoke<VlmConfigView>({
        method: 'ai.vlmConfig.save',
        params: saveParams
      })
      setVlm(view)
      setVlmMode(view.mode)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '开关保存失败')
    } finally {
      setVlmBusy(false)
    }
  }

  async function performClearVlmCredential(): Promise<void> {
    setVlmBusy(true)
    setError('')
    setMessage('')
    try {
      const view = await invoke<VlmConfigView>({ method: 'ai.vlmConfig.clearCredential' })
      setVlm(view)
      setVlmApiKey('')
      setMessage('已删除视觉模型的加密凭据。')
      setPendingClearKind(null)
      showToast('已删除视觉模型加密凭据')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '凭据删除失败')
    } finally {
      setVlmBusy(false)
    }
  }

  function handleVlmModeChange(nextMode: VlmConfigView['mode']): void {
    setVlmMode(nextMode)
    if (nextMode !== 'custom') return
    if (vlm?.baseUrl && !vlmBaseUrl.trim()) {
      setVlmProvider(vlm.provider ?? vlmProvider)
      setVlmProtocol(vlm.protocol ?? vlmProtocol)
      setVlmBaseUrl(vlm.baseUrl)
      setVlmModel(vlm.model ?? vlmModel)
      return
    }
    if (!vlmBaseUrl.trim() || !vlmModel.trim()) {
      const provider = providers.find((item) => item.id === vlmProvider)
      if (provider) {
        setVlmProtocol(provider.protocol)
        if (!vlmBaseUrl.trim()) setVlmBaseUrl(provider.defaultBaseUrl)
        if (!vlmModel.trim()) setVlmModel(provider.defaultModel)
      }
    }
  }

  function handleVlmProviderChange(providerId: string): void {
    setVlmProvider(providerId)
    const provider = providers.find((item) => item.id === providerId)
    if (provider) {
      setVlmProtocol(provider.protocol)
      setVlmBaseUrl(provider.defaultBaseUrl)
      setVlmModel(provider.defaultModel)
    }
  }

  return (
    <div className="page">
      <PageHeader
        eyebrow="系统 · 模型设置"
        title="模型设置"
        description={
          managed
            ? '模型由平台统一提供，无需配置 API Key。这里显示当前可用的模型与今日剩余次数。'
            : policy
              ? 'API Key 经服务端加密后保存在你自己的账号里，明文不会回传。保存状态和验证状态分开显示。'
              : 'API Key 使用操作系统加密存储。保存状态和验证状态分开显示，避免把“写入成功”误认为“连接可用”。'
        }
      />
      {error && <ErrorState message={error} />}
      {message && (
        <div className="answer-panel">
          <p className="positive">{message}</p>
        </div>
      )}
      <div className="grid two">
        <Section
          title={managed ? '平台提供的模型' : '连接配置'}
          description={
            managed
              ? '由平台统一配置并承担费用，按天限量。'
              : policy
                ? '填写你自己的 API Key 后不限制次数；留空则使用平台提供的模型并按天限量。'
                : '内置国内外主流服务与本地模型适配，端点和模型名称仍可按账户实际情况调整。'
          }
        >
          {managed && policy && (
            <ManagedModelSummary
              model={config.model}
              providerName={selectedProvider?.name}
              policy={policy}
            />
          )}
          {!managed && (
            <>
              <div className="form-grid">
                <Field label="服务类型">
                  <Select
                    value={config.provider}
                    onChange={(_, data) => {
                      const provider = selectableProviders.find((item) => item.id === data.value)
                      if (!provider) return
                      setModels([])
                      setConfig({
                        ...config,
                        provider: provider.id,
                        protocol: provider.protocol,
                        baseUrl: provider.defaultBaseUrl,
                        model: provider.defaultModel,
                        verified: false,
                        lastError: undefined
                      })
                    }}
                  >
                    {selectableProviders.map((provider) => (
                      <option key={provider.id} value={provider.id}>
                        {provider.name}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field label="接口协议">
                  <Select
                    value={config.protocol}
                    disabled={config.provider !== 'openai-compatible'}
                    onChange={(_, data) =>
                      setConfig({ ...config, protocol: data.value as AiConfigView['protocol'] })
                    }
                  >
                    <option value="openai-chat">OpenAI Chat Completions</option>
                    <option value="openai-responses">OpenAI Responses</option>
                    <option value="anthropic-messages">Anthropic Messages</option>
                    <option value="google-generate-content">Google generateContent</option>
                    <option value="ollama-openai">Ollama OpenAI</option>
                  </Select>
                </Field>
                <Field label="模型名称">
                  <Input
                    value={config.model}
                    onChange={(_, data) => setConfig({ ...config, model: data.value })}
                  />
                </Field>
                {models.length > 0 && (
                  <Field label="发现的模型">
                    <Select
                      value={models.includes(config.model) ? config.model : ''}
                      onChange={(_, data) => setConfig({ ...config, model: data.value })}
                    >
                      <option value="">选择服务返回的模型</option>
                      {models.map((model) => (
                        <option key={model} value={model}>
                          {model}
                        </option>
                      ))}
                    </Select>
                  </Field>
                )}
                <Field className="full" label="服务地址">
                  <Input
                    value={config.baseUrl}
                    onChange={(_, data) => setConfig({ ...config, baseUrl: data.value })}
                  />
                </Field>
                <Field
                  className="full"
                  label={
                    config.hasApiKey &&
                    config.provider === initial.provider &&
                    config.baseUrl.trim() === initial.baseUrl.trim()
                      ? 'API Key（已保存，留空保持不变）'
                      : 'API Key（切换服务或地址后需重新填写）'
                  }
                >
                  <Input
                    type="password"
                    value={apiKey}
                    autoComplete="off"
                    onChange={(_, data) => setApiKey(data.value)}
                    placeholder={
                      selectedProvider && !selectedProvider.apiKeyRequired
                        ? '本地服务通常无需填写'
                        : '输入完整 API Key'
                    }
                  />
                </Field>
                <Field label={`温度 ${config.temperature.toFixed(1)}`}>
                  <Slider
                    min={0}
                    max={2}
                    step={0.1}
                    value={config.temperature}
                    onChange={(_, data) => setConfig({ ...config, temperature: data.value })}
                  />
                </Field>
                <Field label="最大输出 Token">
                  <Input
                    type="number"
                    min={256}
                    max={32768}
                    value={maxTokensInput}
                    onChange={(_, data) => {
                      setMaxTokensInput(data.value)
                      const parsed = Number(data.value.trim())
                      if (
                        data.value.trim() &&
                        Number.isFinite(parsed) &&
                        parsed >= 256 &&
                        parsed <= 32768
                      ) {
                        setConfig((prev) => ({ ...prev, maxTokens: Math.round(parsed) }))
                      }
                    }}
                    onBlur={() => {
                      const parsed = Number(maxTokensInput.trim())
                      const clamped = Number.isFinite(parsed)
                        ? Math.min(32768, Math.max(256, Math.round(parsed)))
                        : config.maxTokens
                      setMaxTokensInput(String(clamped))
                      setConfig((prev) => ({ ...prev, maxTokens: clamped }))
                    }}
                  />
                </Field>
              </div>
              <div className="button-row" style={{ marginTop: 18 }}>
                <Button appearance="primary" disabled={busy} onClick={() => void save()}>
                  保存配置
                </Button>
                <Button disabled={busy} onClick={() => void discoverModels()}>
                  获取模型列表
                </Button>
                <Button
                  disabled={
                    busy || (selectedProvider?.apiKeyRequired !== false && !config.hasApiKey)
                  }
                  onClick={() => void test()}
                >
                  测试连接
                </Button>
                {config.hasApiKey && config.keySource !== 'platform' && (
                  <Button
                    className="btn-danger"
                    disabled={busy}
                    onClick={() => setPendingClearKind('main')}
                  >
                    删除凭据
                  </Button>
                )}
              </div>
            </>
          )}
        </Section>
        <Section title="当前状态">
          <ul className="data-list">
            <li className="data-row">
              <div>
                <strong>凭据</strong>
                <span>只显示是否存在，不回传密文</span>
              </div>
              <span>
                <StatusDot
                  status={
                    config.hasApiKey || selectedProvider?.apiKeyRequired === false
                      ? 'ok'
                      : 'warning'
                  }
                />{' '}
                {config.keySource === 'platform'
                  ? '平台提供'
                  : config.hasApiKey
                    ? '已保存'
                    : selectedProvider?.apiKeyRequired === false
                      ? '无需凭据'
                      : '未配置'}
              </span>
            </li>
            <li className="data-row">
              <div>
                <strong>连接验证</strong>
                <span>
                  {config.keySource === 'platform'
                    ? '平台模型的可用性由平台维护'
                    : config.lastCheckedAt
                      ? formatFullDate(config.lastCheckedAt)
                      : '尚未测试'}
                </span>
              </div>
              <span>
                <StatusDot
                  status={config.keySource === 'platform' || config.verified ? 'ok' : 'warning'}
                />{' '}
                {config.keySource === 'platform'
                  ? '平台维护'
                  : config.verified
                    ? '已通过'
                    : '待验证'}
              </span>
            </li>
            <li className="data-row">
              <div>
                <strong>协议端点</strong>
                <span>
                  {policy ? '由服务端发起请求，Key 不经过浏览器' : '主进程请求，不经过渲染端'}
                </span>
              </div>
              <span>{config.protocol}</span>
            </li>
          </ul>
          {config.lastError && (
            <div className="answer-panel">
              <WarningCircleIcon className="warning" />
              <p>{config.lastError}</p>
            </div>
          )}
          <Button
            appearance="subtle"
            icon={<ArrowRightIcon />}
            style={{ marginTop: 14 }}
            onClick={() => (window.location.hash = '#/ai')}
          >
            打开 AI 助教
          </Button>
        </Section>
      </div>
      {vlmAvailable && (
        <VlmSettingsSection
          providers={providers}
          vlm={vlm}
          vlmMode={vlmMode}
          vlmProvider={vlmProvider}
          vlmProtocol={vlmProtocol}
          vlmBaseUrl={vlmBaseUrl}
          vlmModel={vlmModel}
          vlmApiKey={vlmApiKey}
          vlmBusy={vlmBusy}
          onToggleEnabled={(checked) => void toggleVlmEnabled(checked)}
          onModeChange={handleVlmModeChange}
          onProviderChange={handleVlmProviderChange}
          onProtocolChange={setVlmProtocol}
          onBaseUrlChange={setVlmBaseUrl}
          onModelChange={setVlmModel}
          onApiKeyChange={setVlmApiKey}
          onSave={() => void saveVlmConfig()}
          onTest={() => void testVlm()}
          onRequestClearCredential={() => setPendingClearKind('vlm')}
        />
      )}
      <ConfirmDialog
        open={Boolean(pendingClearKind)}
        title={pendingClearKind === 'main' ? '删除主模型加密凭据？' : '删除视觉模型加密凭据？'}
        description={
          pendingClearKind === 'main'
            ? '确认删除此工作台保存的主模型 API 凭据？此操作不会影响提供商账户，也不会影响本地训练。'
            : '确认删除视觉模型（VLM）的本地加密凭据？'
        }
        confirmLabel="确认删除"
        danger
        busy={pendingClearKind === 'main' ? busy : vlmBusy}
        onCancel={() => setPendingClearKind(null)}
        onConfirm={() => {
          if (pendingClearKind === 'main') return performClearCredential()
          // VLM 区块未渲染时 pendingClearKind 不会被置为 'vlm'，这里再兜底挡一层
          if (pendingClearKind === 'vlm' && vlmAvailable) return performClearVlmCredential()
        }}
      />
    </div>
  )
}
