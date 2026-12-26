import { describe, expect, it } from 'vitest'
import { escapeSqlLike, matchesSearchTerms, splitSearchTerms } from '../src/shared/search'
import { UNLABELED_REGION_FILTER } from '../src/shared/region'
import { isEventComposing } from '../src/renderer/src/services/search-input'
import {
  classifyDocumentFilters,
  computeExamCountdown,
  extractSearchSnippet,
  extractWordLimit,
  filterDocumentsByCategory,
  formatMaterialSource,
  formatRegionPaperScopeLabel,
  isDataAnalysisCategory,
  isMaterialFragmentDoc,
  reconcileCategory,
  reconcilePaper,
  reconcileRegion,
  reconcileYear,
  resolvePracticeEntryCount,
  resolvePracticeEntryRegion,
  runFilterCascade,
  snapDataAnalysisCount,
  sortDocumentsForReading,
  withCurrentCategoryOption
} from '../src/renderer/src/services/study-helpers'

describe('study-helpers（申论字数识别、正文检索、考试倒计时）', () => {
  it('extractWordLimit 准确识别常见申论字数要求格式', () => {
    expect(extractWordLimit('要求：全面、准确、有条理。不超过200字。')).toEqual({
      max: 200,
      label: '≤ 200 字'
    })
    expect(extractWordLimit('请写一篇文章，字数在 800—1000 字。')).toEqual({
      min: 800,
      max: 1000,
      label: '800–1000 字'
    })
    expect(extractWordLimit('请写一篇文章，字数 800–1000 字。')).toEqual({
      min: 800,
      max: 1000,
      label: '800–1000 字'
    })
    expect(extractWordLimit('自拟题目写一篇议论文，不少于1000字，不超过1200字。')).toEqual({
      min: 1000,
      max: 1200,
      label: '1000–1200 字'
    })
    expect(extractWordLimit('要求：不超过1200字，不少于800字。')).toEqual({
      min: 800,
      max: 1200,
      label: '800–1200 字'
    })
    expect(extractWordLimit('要求：300字以上，500字以内。')).toEqual({
      min: 300,
      max: 500,
      label: '300–500 字'
    })
    expect(extractWordLimit('自拟题目写一篇议论文，不少于1000字。')).toEqual({
      min: 1000,
      label: '≥ 1000 字'
    })
    expect(extractWordLimit('简明扼要，350字以内。')).toEqual({
      max: 350,
      label: '≤ 350 字'
    })
    expect(extractWordLimit('请谈谈你的理解，约 500 字左右。')).toEqual({
      min: 450,
      max: 550,
      label: '约 500 字'
    })
    expect(extractWordLimit('请概括该社区治理做法的主要特点。')).toBeNull()
  })

  it('extractSearchSnippet 返回正文命中上下文片段（含多词回退）', () => {
    const doc =
      '# 标题\n\n在资料分析中，遇到基期比重变化问题，可以先判断部分增长率与整体增长率的大小关系。'
    const snippet = extractSearchSnippet(doc, '基期比重')
    expect(snippet).toContain('基期比重')
    const multiSnippet = extractSearchSnippet(doc, '资料分析 整体增长率')
    expect(multiSnippet).toContain('整体增长率')
    expect(extractSearchSnippet(doc, '不存在的词')).toBeNull()
  })

  it('splitSearchTerms / escapeSqlLike / matchesSearchTerms 与 IME 组合态检测准确工作', () => {
    expect(splitSearchTerms('  2024\u3000法治   法治  营商环境 ')).toEqual([
      '2024',
      '法治',
      '营商环境'
    ])
    expect(splitSearchTerms('a b c d e f g h i j', 4)).toEqual(['a', 'b', 'c', 'd'])
    expect(escapeSqlLike('100%_a\\b')).toBe('100\\%\\_a\\\\b')
    expect(matchesSearchTerms('2024年国考副省级申论：优化营商环境', '2024 营商')).toBe(true)
    expect(matchesSearchTerms('2024年国考副省级申论：优化营商环境', '2024 乡村振兴')).toBe(false)

    expect(isEventComposing({ isComposing: true } as unknown as Event)).toBe(true)
    expect(isEventComposing({ keyCode: 229 } as unknown as Event)).toBe(true)
    expect(isEventComposing({ isComposing: false, keyCode: 13 } as unknown as Event)).toBe(false)
    expect(isEventComposing(undefined)).toBe(false)
  })

  it('computeExamCountdown 按本地自然日精确计算倒计时并拦截非法日期', () => {
    const base = new Date(2026, 10, 20, 16, 30, 0) // 2026-11-20
    expect(computeExamCountdown('2026-12-01', base)).toEqual({ daysLeft: 11, status: 'upcoming' })
    expect(computeExamCountdown('2026-11-20', base)).toEqual({ daysLeft: 0, status: 'today' })
    expect(computeExamCountdown('2026-11-15', base)).toEqual({ daysLeft: -5, status: 'passed' })
    expect(computeExamCountdown('2026-02-31', base)).toBeNull()
    expect(computeExamCountdown('not-a-date', base)).toBeNull()
    expect(computeExamCountdown('', base)).toBeNull()
  })

  it('formatMaterialSource 清洗本地资料前缀与文件扩展名', () => {
    expect(formatMaterialSource('本地资料/2027申论-专项提升夸夸刷.pdf')).toBe(
      '2027申论-专项提升夸夸刷'
    )
    expect(formatMaterialSource('本地资料/kaogong-bank-20260907')).toBe('kaogong-bank-20260907')
    expect(formatMaterialSource('题舟内置示例')).toBe('题舟内置示例')
    expect(formatMaterialSource('')).toBe('')
  })

  it('classifyShenlunType 准确归类单一题/综合题/公文题/作文题', async () => {
    const { classifyShenlunType } = await import('../src/shared/shenlun')
    expect(classifyShenlunType('申论-归纳概括', '概括做法')).toBe('单一题')
    expect(classifyShenlunType('申论-提出对策', '提出建议')).toBe('单一题')
    expect(classifyShenlunType('申论-综合分析', '谈谈理解')).toBe('综合题')
    expect(classifyShenlunType('申论-贯彻执行', '写一份发言稿')).toBe('公文题')
    expect(classifyShenlunType('应用文', '写一封公开信')).toBe('公文题')
    expect(classifyShenlunType('申论-大作文', '写一篇文章')).toBe('作文题')

    // 书名或默认兜底分类时按题干特征自动识别
    expect(
      classifyShenlunType(
        '申论-夸夸刷申论',
        '请结合给定资料，以“绿色发展”为主题，自拟题目写一篇文章，800—1000字。'
      )
    ).toBe('作文题')
    expect(
      classifyShenlunType(
        '申论综合',
        '假如你是某市商务局工作人员，请起草一份关于夜经济发展的倡议书。'
      )
    ).toBe('公文题')
    expect(
      classifyShenlunType('申论-酷酷刷申论', '结合给定资料，谈谈你对“电力自由”这句话的理解。')
    ).toBe('综合题')
    expect(classifyShenlunType('申论综合', '根据给定资料2，概括W市社区治理的主要做法。')).toBe(
      '单一题'
    )
  })

  it('知识中心文档分类、排序与过滤函数准确归类手册与碎片素材', () => {
    const docs = [
      { id: 'v1:kg-sc-02', title: '金句：基层治理微创新', tags: ['申论', '金句'] },
      { id: 'v1:handbook-a', title: '申论大作文高分体系手册', tags: ['申论', '申论知识'] },
      { id: 'kg-sc-01', title: '案例：数字政务改革', tags: ['申论知识', '政策理论'] },
      { id: 'v1:handbook-b', title: '行政执法公文写作汇编', tags: ['申论'] }
    ]

    expect(isMaterialFragmentDoc(docs[0]!)).toBe(true)
    expect(isMaterialFragmentDoc(docs[2]!)).toBe(true)
    expect(isMaterialFragmentDoc(docs[1]!)).toBe(false)

    const sorted = sortDocumentsForReading(docs)
    expect(sorted.map((d) => d.id)).toEqual([
      'v1:handbook-a',
      'v1:handbook-b',
      'kg-sc-01',
      'v1:kg-sc-02'
    ])

    const shenlunBuckets = classifyDocumentFilters(sorted, 'shenlun', 'knowledge')
    expect(shenlunBuckets).toEqual([
      { key: 'all', label: '全部', count: 4 },
      { key: 'handbook', label: '手册与汇编', count: 2 },
      { key: '政策理论', label: '政策理论', count: 1 },
      { key: '金句', label: '金句', count: 1 }
    ])
    expect(
      filterDocumentsByCategory(sorted, 'handbook', 'shenlun', 'knowledge').map((d) => d.id)
    ).toEqual(['v1:handbook-a', 'v1:handbook-b'])
    expect(
      filterDocumentsByCategory(sorted, '金句', 'shenlun', 'knowledge').map((d) => d.id)
    ).toEqual(['v1:kg-sc-02'])

    const methodDocs = [
      { id: 'm1', title: '增长率速算口诀', tags: ['行测方法', '资料分析', '速算'] },
      { id: 'm2', title: '两期比重差对比', tags: ['行测', '资料分析'] },
      { id: 'm3', title: '图形对称性归纳', tags: ['行测方法', '判断推理'] }
    ]
    const methodBuckets = classifyDocumentFilters(methodDocs, 'xingce', 'method')
    expect(methodBuckets).toEqual([
      { key: 'all', label: '全部', count: 3 },
      { key: 'tag:资料分析', label: '资料分析', count: 2 }
    ])
    expect(
      filterDocumentsByCategory(methodDocs, 'tag:资料分析', 'xingce', 'method').map((d) => d.id)
    ).toEqual(['m1', 'm2'])
  })
})

describe('study-helpers（专项练习 / 模考筛选联动）', () => {
  const regions = ['国考', '江苏', '浙江']

  it('reconcileRegion：失效地区回退为空，空值与哨兵放行，同义旧写法仍可用', () => {
    // 记住的地区已不在当前题库：回退为全部地区
    expect(reconcileRegion('山东', regions)).toBe('')
    expect(reconcileRegion('', regions)).toBe('')
    // 「专项教材 / 未标注」哨兵不在 facets.regions 里属正常，不得被清空
    expect(reconcileRegion(UNLABELED_REGION_FILTER, regions)).toBe(UNLABELED_REGION_FILTER)
    expect(reconcileRegion(UNLABELED_REGION_FILTER, [])).toBe(UNLABELED_REGION_FILTER)
    // 有效地区原样保留
    expect(reconcileRegion('江苏', regions)).toBe('江苏')
    // 旧库未重索引前的「江苏省」仍能被主进程按别名识别，不误清
    expect(reconcileRegion('江苏省', regions)).toBe('江苏省')
    // 题库没有任何已标注地区时，已记住的地区回退为空
    expect(reconcileRegion('国考', [])).toBe('')
  })

  it('resolvePracticeEntryRegion：深链入口不套用上次记住的地区与默认考区，普通入口保持现状', () => {
    // 深链带的是明确意图（如只练错题 / 收藏 / 学习计划直达）：记住的地区与默认考区均不得静默过滤进来
    expect(
      resolvePracticeEntryRegion({
        review: false,
        deepLink: true,
        defaultRegion: '国考',
        storedRegion: '浙江'
      })
    ).toBe('')
    expect(
      resolvePracticeEntryRegion({
        review: false,
        deepLink: true,
        defaultRegion: '',
        storedRegion: '浙江'
      })
    ).toBe('')
    // 普通入口沿用上次记住的地区，未记住时回落默认考区
    expect(
      resolvePracticeEntryRegion({
        review: false,
        deepLink: false,
        defaultRegion: '国考',
        storedRegion: '浙江'
      })
    ).toBe('浙江')
    expect(
      resolvePracticeEntryRegion({
        review: false,
        deepLink: false,
        defaultRegion: '国考',
        storedRegion: ''
      })
    ).toBe('国考')
    // 错题复习不带地区
    expect(
      resolvePracticeEntryRegion({
        review: true,
        deepLink: false,
        defaultRegion: '国考',
        storedRegion: '浙江'
      })
    ).toBe('')
  })

  it('reconcileYear / reconcilePaper：当前值不在最新候选列表中时清空', () => {
    expect(reconcileYear('2024', [2025, 2023])).toBe('')
    expect(reconcileYear('2023', [2025, 2023])).toBe('2023')
    expect(reconcileYear('', [2025])).toBe('')
    expect(reconcilePaper('2024年国考行测', ['2025年国考行测'])).toBe('')
    expect(reconcilePaper('2025年国考行测', ['2025年国考行测'])).toBe('2025年国考行测')
    expect(reconcilePaper('', [])).toBe('')
  })

  it('reconcileCategory：父模块在列表里的二级分类保留，其余失效模块照旧清空', () => {
    const names = ['言语理解与表达', '判断推理', '资料分析']
    // 主进程 selectPractice 会按父模块取池再按标签过滤，不能被前端清空架空
    expect(reconcileCategory('判断推理-图形推理', names)).toBe('判断推理-图形推理')
    // 父模块别名（言语理解 对应 言语理解与表达）
    expect(reconcileCategory('言语理解-逻辑填空', names)).toBe('言语理解-逻辑填空')
    // 资料分析在主进程不走标签回退（tests/study.test.ts 断言返回空），保留只会得到空池，仍按失效清空
    expect(reconcileCategory('资料分析-综合分析', names)).toBe('')
    // 父模块不在列表里、缺少父模块、普通失效值：清空
    expect(reconcileCategory('数量关系-数学运算', names)).toBe('')
    expect(reconcileCategory('-图形推理', names)).toBe('')
    expect(reconcileCategory('不存在的模块', names)).toBe('')
    expect(reconcileCategory('', names)).toBe('')
    // 过期筛选返回空列表时，二级分类同样失去父模块支撑
    expect(reconcileCategory('判断推理-图形推理', [])).toBe('')
    // 既有行为：精确命中保留，别名切换为列表里的写法；政治理论独立为一级模块，不再退回常识判断
    expect(reconcileCategory('判断推理', names)).toBe('判断推理')
    expect(reconcileCategory('言语理解', names)).toBe('言语理解与表达')
    expect(reconcileCategory('政治理论', ['政治理论', '常识判断'])).toBe('政治理论')
    expect(reconcileCategory('政治理论', ['常识判断'])).toBe('')
  })

  it('withCurrentCategoryOption：当前模块不在列表里时补临时项，保证受控 select 有对应 option', () => {
    const categories = [
      { name: '言语理解与表达', count: 40 },
      { name: '判断推理', count: 60 }
    ]
    const next = withCurrentCategoryOption(categories, '判断推理-图形推理')
    expect(next).toEqual([
      { name: '言语理解与表达', count: 40 },
      { name: '判断推理', count: 60 },
      { name: '判断推理-图形推理', count: 0 }
    ])
    // 临时项不重复计数，「全部模块」合计不变
    expect(next.reduce((sum, item) => sum + item.count, 0)).toBe(100)
    // 已在列表里或未选模块时原样返回
    expect(withCurrentCategoryOption(categories, '判断推理')).toBe(categories)
    expect(withCurrentCategoryOption(categories, '')).toBe(categories)
  })

  it('runFilterCascade：切换地区后模块列表只用校正过的年份 / 试卷请求，不被过期值清空', async () => {
    // 地区「江苏」下选了 2024 年与某份江苏试卷，切到「浙江」后两者都不存在
    const zhejiangFacets = { years: [2025], regions, papers: ['2025年浙江行测'] }
    const categoryCalls: Array<{ year: string; paper: string }> = []
    const reset = await runFilterCascade({
      region: '浙江',
      year: '2024',
      paper: '2024年江苏行测',
      loadFacets: async () => zhejiangFacets,
      loadCategories: async (valid) => {
        categoryCalls.push(valid)
        return []
      }
    })
    expect(reset).toEqual({
      kind: 'reset',
      facets: zhejiangFacets,
      region: '浙江',
      year: '',
      paper: ''
    })
    // 关键断言：没有带着过期的 2024 / 2024年江苏行测 请求模块列表
    expect(categoryCalls).toEqual([])

    // 以校正后的值重跑才会请求模块列表
    const settled = await runFilterCascade({
      region: '浙江',
      year: '',
      paper: '',
      loadFacets: async () => zhejiangFacets,
      loadCategories: async (valid) => {
        categoryCalls.push(valid)
        return [{ name: '判断推理', count: 12 }]
      }
    })
    expect(settled).toEqual({
      kind: 'ready',
      facets: zhejiangFacets,
      region: '浙江',
      year: '',
      paper: '',
      categories: [{ name: '判断推理', count: 12 }]
    })
    expect(categoryCalls).toEqual([{ year: '', paper: '' }])

    // 年份 / 试卷在新地区下仍有效：一次通过，直接用有效值请求
    const directCalls: Array<{ year: string; paper: string }> = []
    const direct = await runFilterCascade({
      region: '浙江',
      year: '2025',
      paper: '2025年浙江行测',
      loadFacets: async () => zhejiangFacets,
      loadCategories: async (valid) => {
        directCalls.push(valid)
        return [{ name: '判断推理', count: 12 }]
      }
    })
    expect(direct.kind).toBe('ready')
    expect(directCalls).toEqual([{ year: '2025', paper: '2025年浙江行测' }])

    // 已记住的地区不在题库：先只重置地区，年份 / 试卷不拿失效地区的 facets 误清，也不请求模块列表
    const resetRegion = await runFilterCascade({
      region: '山东',
      year: '2025',
      paper: '2025年浙江行测',
      loadFacets: async () => ({ years: [], regions, papers: [] }),
      loadCategories: async () => {
        throw new Error('筛选值被校正时不应请求模块列表')
      }
    })
    expect(resetRegion).toEqual({
      kind: 'reset',
      facets: { years: [], regions, papers: [] },
      region: '',
      year: '2025',
      paper: '2025年浙江行测'
    })
  })

  it('runFilterCascade：facets 失败不阻断模块列表请求，模块列表失败单独上报', async () => {
    const calls: Array<{ year: string; paper: string }> = []
    const facetsFailed = await runFilterCascade({
      region: '浙江',
      year: '2025',
      paper: '2025年浙江行测',
      loadFacets: async () => {
        throw new Error('facets 不可用')
      },
      loadCategories: async (valid) => {
        calls.push(valid)
        return [{ name: '判断推理', count: 12 }]
      }
    })
    // facets 失败时无法校正，沿用原筛选值继续请求
    expect(facetsFailed).toEqual({
      kind: 'ready',
      facets: undefined,
      region: '浙江',
      year: '2025',
      paper: '2025年浙江行测',
      categories: [{ name: '判断推理', count: 12 }]
    })
    expect(calls).toEqual([{ year: '2025', paper: '2025年浙江行测' }])

    const categoriesFailed = await runFilterCascade({
      region: '浙江',
      year: '',
      paper: '',
      loadFacets: async () => ({ years: [], regions, papers: [] }),
      loadCategories: async () => {
        throw new Error('模块列表不可用')
      }
    })
    expect(categoriesFailed).toEqual({
      kind: 'categories-failed',
      facets: { years: [], regions, papers: [] },
      region: '浙江',
      year: '',
      paper: ''
    })
  })

  it('resolvePracticeEntryCount：只练未做时资料分析题数不再强制按 5 取整', () => {
    // 只练未做凑不齐整套 5 题，不应取整
    expect(
      resolvePracticeEntryCount({ category: '资料分析', count: 12, onlyUnattempted: true })
    ).toBe(12)
    expect(resolvePracticeEntryCount({ category: '资料分析', count: 12, onlyWrong: true })).toBe(12)
    expect(resolvePracticeEntryCount({ category: '资料分析', count: 12, onlyFavorite: true })).toBe(
      12
    )
    // 整组资料分析训练仍按整套取整
    expect(resolvePracticeEntryCount({ category: '资料分析', count: 12 })).toBe(10)
    expect(resolvePracticeEntryCount({ category: '资料分析-综合分析', count: 12 })).toBe(10)
    // 其它模块与无初始配置保持原题数
    expect(resolvePracticeEntryCount({ category: '判断推理', count: 12 })).toBe(12)
    expect(resolvePracticeEntryCount({ count: 12 })).toBe(12)
    expect(resolvePracticeEntryCount()).toBe(10)
    expect(snapDataAnalysisCount(3)).toBe(5)
    expect(snapDataAnalysisCount(104)).toBe(100)
  })

  it('isDataAnalysisCategory：与主进程同口径，覆盖二级前缀与独立子类目', () => {
    // 渲染层与主进程必须一致：主进程把「表格资料」5 题套锁成整组时，题数取整也要按整套处理
    for (const category of [
      '资料分析',
      '资料分析-综合分析',
      '文字资料',
      '表格资料',
      '图形资料',
      '综合资料',
      '行测-资料分析'
    ]) {
      expect(isDataAnalysisCategory(category)).toBe(true)
    }
    for (const category of ['判断推理', '图形推理', '言语理解', '数量关系', '资料', '', '其他']) {
      expect(isDataAnalysisCategory(category)).toBe(false)
    }
  })

  it('formatRegionPaperScopeLabel：哨兵值不出现在可见文案里', () => {
    expect(formatRegionPaperScopeLabel(UNLABELED_REGION_FILTER)).toBe(
      '专项教材 / 未标注 · 全部试卷'
    )
    expect(formatRegionPaperScopeLabel(UNLABELED_REGION_FILTER)).not.toContain('__NONE__')
    expect(formatRegionPaperScopeLabel('国考')).toBe('国考 · 全部试卷')
    expect(formatRegionPaperScopeLabel('')).toBe('全部试卷')
  })

  it('reconcileCategory：题库仅存二级子类时仍保留父模块深链筛选值', () => {
    const subOnly = ['判断推理-图形推理', '判断推理-逻辑判断', '常识判断-法律常识']
    expect(reconcileCategory('判断推理', subOnly)).toBe('判断推理')
    expect(reconcileCategory('常识判断', subOnly)).toBe('常识判断')
    expect(reconcileCategory('数量关系', subOnly)).toBe('')
  })
})
