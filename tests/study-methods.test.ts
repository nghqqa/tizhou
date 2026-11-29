import { describe, expect, it } from 'vitest'
import {
  composeChatPrompt,
  composeWrongQuestionPrompt,
  FEATURE_PROMPTS
} from '../src/shared/prompts'
import { XINGCE_MODULE_ORDER, XINGCE_ORDER_PRESETS } from '../src/shared/study-constants'
import {
  buildModuleExplainAddon,
  CHEAT_CARD_MODULES,
  lookupMethodGuide,
  METHOD_GUIDES,
  resolveMethodGuideTopic
} from '../src/shared/study-methods'

describe('原创备考方法库与按模块动态解题协议', () => {
  it('resolveMethodGuideTopic 精准覆盖全部七大模块与常见提问关键词', () => {
    expect(resolveMethodGuideTopic({ category: '资料分析-综合分析' })).toBe('data-analysis')
    expect(resolveMethodGuideTopic({ category: '数量关系-工程问题' })).toBe('quantity')
    expect(resolveMethodGuideTopic({ category: '言语理解与表达' })).toBe('verbal')
    expect(resolveMethodGuideTopic({ category: '判断推理-定义判断' })).toBe('reasoning')
    expect(resolveMethodGuideTopic({ category: '政治理论' })).toBe('common-sense')
    expect(resolveMethodGuideTopic({ subject: 'shenlun' })).toBe('shenlun')
    expect(resolveMethodGuideTopic({ subject: 'shenlun', category: '贯彻执行' })).toBe('shenlun')
    expect(resolveMethodGuideTopic({ subject: 'shenlun', query: '考场时间分配建议' })).toBe(
      'strategy'
    )

    expect(resolveMethodGuideTopic({ query: '截位直除和百化分怎么提速' })).toBe('data-analysis')
    expect(resolveMethodGuideTopic({ query: '行测做题顺序与时间分配怎么定' })).toBe('strategy')
    expect(resolveMethodGuideTopic({ query: '申论大作文怎么列分论点' })).toBe('shenlun')
    expect(resolveMethodGuideTopic({ query: '今天天气真不错' })).toBeNull()
  })

  it('buildModuleExplainAddon 与组合提示词注入对应模块解题规范且保持无命中干净', () => {
    const daPrompt = composeWrongQuestionPrompt({ subject: 'xingce', category: '资料分析' })
    expect(daPrompt).toContain('首次分叉')
    expect(daPrompt).toContain('截 2 位')
    expect(daPrompt).toContain('百化分')

    const logicPrompt = composeWrongQuestionPrompt({
      subject: 'xingce',
      category: '判断推理-定义判断'
    })
    expect(logicPrompt).toContain('定义判断')
    expect(logicPrompt).toContain('Markdown 表格')

    const essayChat = composeChatPrompt({ query: '申论大作文怎么写' })
    expect(essayChat).toContain('## 三、工作流程')
    expect(essayChat).toContain('引导考生自行下笔成文，避免直接代写长篇全文')

    const plainChat = composeChatPrompt({ query: '如何克服拖延症' })
    expect(plainChat).toBe(FEATURE_PROMPTS.chat)
    expect(buildModuleExplainAddon({ query: '无关闲聊' })).toBe('')
  })

  it('lookupMethodGuide 支持渐进披露目录与按主题详情检索，且零外部讲师或机构绑定', () => {
    const indexRes = lookupMethodGuide()
    expect(indexRes.mode).toBe('index')
    if (indexRes.mode === 'index') {
      expect(indexRes.guides).toHaveLength(7)
    }

    const daDetail = lookupMethodGuide('资料分析')
    expect(daDetail.mode).toBe('detail')
    if (daDetail.mode === 'detail') {
      expect(daDetail.guide.topic).toBe('data-analysis')
      expect(daDetail.guide.coreSteps.length).toBeGreaterThanOrEqual(3)
      expect(daDetail.guide.quickRules.some((r) => r.includes('截位直除'))).toBe(true)
    }

    const fallbackIndex = lookupMethodGuide('完全不存在的词条')
    expect(fallbackIndex.mode).toBe('index')
    if (fallbackIndex.mode === 'index') {
      expect(fallbackIndex.note).toBeTruthy()
      expect(fallbackIndex.guides).toHaveLength(7)
    }

    // 合规校验：原创重构内容不包含外部个人讲师或机构名号
    const serialized = JSON.stringify({ METHOD_GUIDES, CHEAT_CARD_MODULES })
    for (const forbidden of ['花生十三', '花生老师', '粉笔', '中公', '华图', '高照', '齐麟']) {
      expect(serialized).not.toContain(forbidden)
    }
  })

  it('CHEAT_CARD_MODULES 与 XINGCE_ORDER_PRESETS 结构完整且模块全覆盖', () => {
    expect(CHEAT_CARD_MODULES.map((m) => m.key)).toEqual([
      '资料分析',
      '数量关系',
      '判断推理',
      '言语理解'
    ])
    for (const mod of CHEAT_CARD_MODULES) {
      expect(mod.sections.length).toBeGreaterThanOrEqual(1)
      for (const sec of mod.sections) {
        expect(sec.items.length).toBeGreaterThanOrEqual(3)
      }
    }

    expect(XINGCE_ORDER_PRESETS).toHaveLength(3)
    const expectedSet = [...XINGCE_MODULE_ORDER].sort()
    for (const preset of XINGCE_ORDER_PRESETS) {
      expect([...preset.order].sort()).toEqual(expectedSet)
    }
  })
})
