import { describe, expect, it } from 'vitest'
import {
  composeChatPrompt,
  composeWrongQuestionPrompt,
  FEATURE_PROMPTS
} from '../src/shared/prompts'
import { XINGCE_MODULE_ORDER, XINGCE_ORDER_PRESETS } from '../src/shared/study-constants'
import { resolveCheatCardTab } from '../src/renderer/src/pages/practice/FormulaCheatCard'
import {
  buildModuleExplainAddon,
  CHEAT_CARD_MODULES,
  lookupMethodGuide,
  METHOD_GUIDES,
  resolveChatFallbackQuery,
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
      '言语理解',
      '政治理论',
      '常识判断'
    ])
    expect(resolveCheatCardTab('政治理论')).toBe('政治理论')
    expect(resolveCheatCardTab('马克思主义哲学')).toBe('政治理论')
    expect(resolveCheatCardTab('法律常识')).toBe('常识判断')
    expect(resolveCheatCardTab('逻辑填空')).toBe('言语理解')
    expect(resolveCheatCardTab('判断推理-图形推理')).toBe('判断推理')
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

  it('lookupMethodGuide 多阶段匹配不再被短别名劫持，资料类查询仍归资料分析', () => {
    const topicOf = (query: string): string | undefined => {
      const res = lookupMethodGuide(query)
      return res.mode === 'detail' ? res.guide.topic : undefined
    }
    // 修复前被 reasoning 的 2 字别名「判断」劫持
    expect(topicOf('常识判断')).toBe('common-sense')
    expect(topicOf('意图判断')).toBe('verbal')
    // 修复前被 data-analysis 的「综合分析」「资料」劫持
    expect(topicOf('申论综合分析')).toBe('shenlun')
    expect(topicOf('申论给定资料')).toBe('shenlun')
    // 资料类查询仍归 data-analysis：「资料」靠标题包含命中，其余靠别名精确/包含命中
    expect(topicOf('资料')).toBe('data-analysis')
    expect(topicOf('资料分析')).toBe('data-analysis')
    expect(topicOf('资料综合分析')).toBe('data-analysis')
    // 最特异匹配取候选词最长者；并列时取 METHOD_GUIDES 中靠前的 entry
    expect(topicOf('资料分析-综合分析')).toBe('data-analysis')
    expect(topicOf('数量关系综合题')).toBe('quantity')
    // shenlun 补齐的别名
    for (const alias of ['应用文', '作文题', '申发论述', '综合题', '公文题']) {
      expect(topicOf(alias)).toBe('shenlun')
    }
    // 仍无命中时保持目录兜底
    expect(lookupMethodGuide('完全不存在的词条').mode).toBe('index')
  })

  it('resolveMethodGuideTopic 按科目隔离申论与行测规则，不再跨模块误路由', () => {
    // 行测科目：category 含「综合分析」属于资料分析题型，不能被申论规则抢走
    expect(resolveMethodGuideTopic({ subject: 'xingce', category: '综合分析' })).toBe(
      'data-analysis'
    )
    // 行测已命中其他模块的 category 保持原结果
    expect(resolveMethodGuideTopic({ subject: 'xingce', category: '判断推理-逻辑判断' })).toBe(
      'reasoning'
    )
    expect(resolveMethodGuideTopic({ subject: 'xingce', category: '资料分析-综合分析' })).toBe(
      'data-analysis'
    )
    // 行测科目下跳过申论 query 规则
    expect(resolveMethodGuideTopic({ subject: 'xingce', query: '申论大作文怎么写' })).toBeNull()
    // 申论科目：category 先命中行测词条也一律归申论
    expect(resolveMethodGuideTopic({ subject: 'shenlun', category: '言语理解' })).toBe('shenlun')
    expect(
      resolveMethodGuideTopic({ subject: 'shenlun', category: '言语理解', query: '时间分配' })
    ).toBe('strategy')
    expect(
      resolveMethodGuideTopic({ subject: 'shenlun', category: '言语理解', query: '怎么加强论证' })
    ).toBe('shenlun')
    // 未带科目时保持原行为
    expect(resolveMethodGuideTopic({ category: '综合分析' })).toBe('shenlun')
    expect(resolveMethodGuideTopic({ category: '言语理解与表达' })).toBe('verbal')
  })

  it('resolveMethodGuideTopic 的 query 规则让强意图与显式申论词优先于 reasoning 泛用词', () => {
    expect(resolveMethodGuideTopic({ query: '申论论证怎么加强' })).toBe('shenlun')
    expect(resolveMethodGuideTopic({ query: '削弱题太多，做题顺序怎么安排' })).toBe('strategy')
    // 显式申论词优先于 strategy 强意图：strategy 指南是行测考场策略，
    // 申论/大作文提问即使带「做题顺序」「时间分配」也仍归申论，保住大作文防代写边界
    expect(resolveMethodGuideTopic({ query: '大作文写作顺序怎么安排' })).toBe('shenlun')
    expect(composeChatPrompt({ query: '大作文写作顺序怎么安排，给篇范文' })).toContain(
      '引导考生自行下笔成文，避免直接代写长篇全文'
    )
    expect(resolveMethodGuideTopic({ query: '申论考试时间分配怎么定' })).toBe('shenlun')
    expect(resolveMethodGuideTopic({ subject: 'shenlun', query: '大作文时间分配怎么安排' })).toBe(
      'shenlun'
    )
    expect(resolveMethodGuideTopic({ query: '行测和申论的时间分配怎么定' })).toBe('strategy')
    // 无边界的 415 收紧为 415份数法|415法
    expect(resolveMethodGuideTopic({ query: '415联考' })).toBeNull()
    expect(resolveMethodGuideTopic({ query: '415份数法' })).toBe('data-analysis')
    expect(resolveMethodGuideTopic({ query: '415法怎么用' })).toBe('data-analysis')
    // common-sense 补 政治理论|常识
    expect(resolveMethodGuideTopic({ query: '政治理论怎么复习' })).toBe('common-sense')
    // 泛用词自身仍归 reasoning；strategy / shenlun 余下词保持原相对位置
    expect(resolveMethodGuideTopic({ query: '削弱题怎么做' })).toBe('reasoning')
    expect(resolveMethodGuideTopic({ query: '归纳概括怎么写' })).toBe('shenlun')
    expect(resolveMethodGuideTopic({ query: '涂卡怎么安排' })).toBe('strategy')
  })

  it('resolveChatFallbackQuery 倒序回退历史提问，纯问答第 2 轮起仍保留模块协议', () => {
    // 第 1 轮自身命中
    const round1 = [{ role: 'user' as const, content: '申论大作文怎么列分论点' }]
    expect(resolveChatFallbackQuery(round1)).toBe('申论大作文怎么列分论点')
    // 第 2 轮追问本身不含模块词，应回退到最近一条命中的历史提问，并保住申论大作文防代写边界
    const round2 = [
      ...round1,
      { role: 'assistant' as const, content: '……' },
      { role: 'user' as const, content: '再详细讲讲第二个分论点' }
    ]
    expect(resolveMethodGuideTopic({ query: '再详细讲讲第二个分论点' })).toBeNull()
    expect(resolveChatFallbackQuery(round2)).toBe('申论大作文怎么列分论点')
    expect(composeChatPrompt({ query: resolveChatFallbackQuery(round2) ?? '' })).toContain(
      '引导考生自行下笔成文，避免直接代写长篇全文'
    )
    // 历史全无关时返回空，系统提示保持通用 chat
    const unrelated = [
      { role: 'user' as const, content: '今天天气真不错' },
      { role: 'assistant' as const, content: '晴。' },
      { role: 'user' as const, content: '再详细点' }
    ]
    expect(resolveChatFallbackQuery(unrelated)).toBeNull()
    // 当前轮自身命中时优先用当前轮
    const switched = [
      { role: 'user' as const, content: '申论大作文怎么列分论点' },
      { role: 'assistant' as const, content: '……' },
      { role: 'user' as const, content: '工程问题怎么赋值' }
    ]
    expect(resolveChatFallbackQuery(switched)).toBe('工程问题怎么赋值')
    // 只看 user 消息：assistant 消息里的模块词不参与回退
    const assistantOnly = [
      { role: 'user' as const, content: '今天天气真不错' },
      { role: 'assistant' as const, content: '资料分析要先看选项差距' },
      { role: 'user' as const, content: '再详细点' }
    ]
    expect(resolveChatFallbackQuery(assistantOnly)).toBeNull()
    // 中间穿插无关轮次时，越过无关提问回退到更早的命中；多条命中时取最近一条
    const interleaved = [
      { role: 'user' as const, content: '申论大作文怎么列分论点' },
      { role: 'assistant' as const, content: '……' },
      { role: 'user' as const, content: '谢谢' },
      { role: 'assistant' as const, content: '不客气' },
      { role: 'user' as const, content: '那第二点再展开说说' }
    ]
    expect(resolveChatFallbackQuery(interleaved)).toBe('申论大作文怎么列分论点')
    const twoHits = [
      ...switched,
      { role: 'assistant' as const, content: '……' },
      { role: 'user' as const, content: '再详细点' }
    ]
    expect(resolveChatFallbackQuery(twoHits)).toBe('工程问题怎么赋值')
    expect(resolveChatFallbackQuery([])).toBeNull()
  })

  it('METHOD_GUIDES 的 promptAddon 不含 LaTeX 源码，资料分析公式用纯文本写法', () => {
    for (const entry of METHOD_GUIDES) {
      expect(entry.promptAddon).not.toMatch(/\$[^$\n]+\$/)
    }
    const daEntry = METHOD_GUIDES.find((entry) => entry.topic === 'data-analysis')
    expect(daEntry?.promptAddon).toContain('现期 / (n + 1)')
    expect(daEntry?.promptAddon).toContain('现期 / (n - 1)')
  })
})
