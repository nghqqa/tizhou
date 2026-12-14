// 平台托管模式下的模型信息：只读展示平台提供的模型与今日额度。个人不配置 Key，也没有 Key 可看
import type { AiPolicyView } from '@shared/server-protocol'

export function ManagedModelSummary(props: {
  model: string
  providerName?: string
  policy: AiPolicyView
}): React.JSX.Element {
  const { model, providerName, policy } = props
  const remaining =
    policy.dailyLimit === null ? null : Math.max(0, policy.dailyLimit - policy.usedToday)
  return (
    <ul className="data-list" data-testid="managed-model-summary">
      <li className="data-row">
        <div>
          <strong>当前模型</strong>
          <span>{providerName ? `${providerName} 提供` : '由平台统一提供'}</span>
        </div>
        <span>{model}</span>
      </li>
      <li className="data-row">
        <div>
          <strong>今日剩余次数</strong>
          <span>
            {policy.dailyLimit === null
              ? '平台未设置每日上限'
              : `每天 ${policy.dailyLimit} 次，已使用 ${policy.usedToday} 次`}
          </span>
        </div>
        <span>{remaining === null ? '不限' : remaining}</span>
      </li>
      <li className="data-row">
        <div>
          <strong>API Key</strong>
          <span>由平台统一持有，不需要也无法在此填写</span>
        </div>
        <span>平台提供</span>
      </li>
    </ul>
  )
}
