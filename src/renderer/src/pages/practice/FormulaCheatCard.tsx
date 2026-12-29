import { useEffect, useState } from 'react'
import { normalizeXingceModule } from '@shared/study-constants'
import { CHEAT_CARD_MODULES, type CheatCardModule } from '@shared/study-methods'
import { BAIGUAFEN_TABLE, FORMULA_HINTS } from './constants'

export type CheatCardTabKey = CheatCardModule['key']

export function resolveCheatCardTab(category?: string): CheatCardTabKey {
  const mod = normalizeXingceModule(category ?? '')
  if (mod === '数量关系' || mod === '判断推理' || mod === '政治理论' || mod === '常识判断') {
    return mod
  }
  if (mod === '言语理解与表达') return '言语理解'
  return '资料分析'
}

interface FormulaCheatCardProps {
  category?: string
}

export function FormulaCheatCard({ category }: FormulaCheatCardProps): React.JSX.Element {
  const defaultTab = resolveCheatCardTab(category)
  const [activeTab, setActiveTab] = useState<CheatCardTabKey>(defaultTab)

  useEffect(() => {
    setActiveTab(defaultTab)
  }, [defaultTab])

  const activeModule =
    CHEAT_CARD_MODULES.find((mod) => mod.key === activeTab) ?? CHEAT_CARD_MODULES[0]!

  return (
    <div className="formula-cheat-card">
      <div className="formula-cheat-tabs" role="tablist" aria-label="行测模块速查切换">
        {CHEAT_CARD_MODULES.map((mod) => (
          <button
            key={mod.key}
            type="button"
            role="tab"
            aria-selected={activeTab === mod.key}
            className={`formula-cheat-tab${activeTab === mod.key ? ' is-active' : ''}`}
            onClick={(event) => {
              setActiveTab(mod.key)
              // 指针点击后释放焦点：焦点滞留在 Tab 按钮上会让刷题全局快捷键失效；
              // 键盘触发（detail 为 0）时保留焦点，避免键盘用户丢失定位
              if (event.detail > 0) event.currentTarget.blur()
            }}
          >
            {mod.label}
          </button>
        ))}
      </div>

      {activeTab === '资料分析' ? (
        <div className="formula-cheat-body" role="tabpanel">
          <div className="formula-cheat-col">
            <strong>常用百化分速查</strong>
            <div className="baiguafen-grid">
              {BAIGUAFEN_TABLE.map(([frac, pct]) => (
                <span key={frac} className="baiguafen-chip">
                  <b>{frac}</b> = {pct}
                </span>
              ))}
            </div>
            {activeModule.sections[0] && (
              <div className="formula-cheat-sub">
                <strong>{activeModule.sections[0].title}</strong>
                <ul className="formula-list">
                  {activeModule.sections[0].items.map((item) => (
                    <li key={item.label}>
                      <b>{item.label}：</b>
                      <span>{item.detail}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
          <div className="formula-cheat-col">
            <strong>资料分析高频公式</strong>
            <ul className="formula-list">
              {FORMULA_HINTS.map((item) => (
                <li key={item.name}>
                  <b>{item.name}：</b>
                  <span>{item.expr}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      ) : (
        <div className="formula-cheat-body" role="tabpanel">
          {activeModule.sections.map((section) => (
            <div key={section.title} className="formula-cheat-col">
              <strong>{section.title}</strong>
              <ul className="formula-list">
                {section.items.map((item) => (
                  <li key={item.label}>
                    <b>{item.label}：</b>
                    <span>{item.detail}</span>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
