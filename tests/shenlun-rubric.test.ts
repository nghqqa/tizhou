import { describe, expect, it } from 'vitest'
import type { Question } from '../src/shared/contracts'
import {
  calibrateConstructedEvaluation,
  computeShenlunTierLabel,
  convertToExamScore,
  evaluateShenlunLocally,
  extractReferencePoints,
  extractWordLimit,
  inspectShenlunAnswerMetrics,
  parseShenlunStemRubric
} from '../src/shared/shenlun-rubric'

function makeEssayPrompt(partial: Partial<Question> = {}): Question {
  return {
    id: 'sl-test-1',
    subject: 'shenlun',
    category: '单一题',
    type: 'essay',
    stem: '请根据给定资料1，概括S省在帮扶“新农人”工作中的主要做法。（15分）要求：全面、准确、有条理，不超过200字。',
    options: [],
    answer: [],
    explanation: '暂无参考答案',
    difficulty: 3,
    source: '测试',
    tags: [],
    contentHash: 'sl-hash-1',
    ...partial
  }
}

describe('shenlun-rubric 真考评分细则解析与校准', () => {
  it('parseShenlunStemRubric 准确识别题型细分、题面满分、字数、指定标题与公文四级格式', () => {
    const summarize = parseShenlunStemRubric(
      '请根据给定资料1，概括S省帮扶新农人的主要做法。（15分）不超过200字。',
      '单一题'
    )
    expect(summarize.questionType).toBe('单一题')
    expect(summarize.subType).toBe('归纳概括')
    expect(summarize.fullScore).toBe(15)
    expect(summarize.wordLimit?.max).toBe(200)
    expect(summarize.requiresTitle).toBe(false)

    const measure = parseShenlunStemRubric(
      '请先概括当地基层治理存在的突出问题，再提出具体整改对策。（20分）不超过350字。',
      '单一题'
    )
    expect(measure.subType).toBe('提出对策')
    expect(measure.requiresProblemBeforeMeasure).toBe(true)

    const fullDoc = parseShenlunStemRubric(
      '请以D市市场监管局的名义，向全市网络直播从业人员撰写一份倡议书。（25分）篇幅400字左右。',
      '公文题'
    )
    expect(fullDoc.docFormatLevel).toBe('full')
    expect(fullDoc.fullScore).toBe(25)
    expect(fullDoc.requiresTitle).toBe(true)

    const semiDoc = parseShenlunStemRubric(
      '请根据给定资料撰写一份在全市经验交流会上的讲话稿。（25分）不超过500字。',
      '公文题'
    )
    expect(semiDoc.docFormatLevel).toBe('semi')

    const titleOnlyDoc = parseShenlunStemRubric(
      '请以“乡村运营激活山乡经济”为题，撰写一份发言提纲。（25分）不超过400字。',
      '公文题'
    )
    expect(titleOnlyDoc.docFormatLevel).toBe('title-only')
    expect(titleOnlyDoc.requiredTitle).toBe('乡村运营激活山乡经济')

    const exemptDoc = parseShenlunStemRubric(
      '请起草一份倡议书，不写抬头和落款，字数不超过300字。（20分）',
      '公文题'
    )
    expect(exemptDoc.docFormatLevel).toBe('none')
    expect(exemptDoc.requiresTitle).toBe(false)

    const essay = parseShenlunStemRubric(
      '请围绕“投入与反哺应该是聚力融合的一场双向奔赴”这一主题，自拟题目，写一篇文章。（40分）字数800-1000字。',
      '作文题'
    )
    expect(essay.questionType).toBe('作文题')
    expect(essay.subType).toBe('文章写作')
    expect(essay.fullScore).toBe(40)
    expect(essay.requiredTitle).toBeUndefined()
    expect(essay.requiresTitle).toBe(true)
  })

  it('inspectShenlunAnswerMetrics 核查实考占格、公文格式、指定标题与材料照搬度', () => {
    const fullDocRubric = parseShenlunStemRubric(
      '请撰写一份倡议书。（25分）不超过300字。',
      '公文题'
    )
    const missingDocMetrics = inspectShenlunAnswerMetrics(
      '1. 严守底线规范经营。2. 坚持诚信带货。',
      fullDocRubric
    )
    expect(missingDocMetrics.hasTitle).toBe(false)
    expect(missingDocMetrics.hasSalutation).toBe(false)
    expect(missingDocMetrics.hasSignOff).toBe(false)
    expect(missingDocMetrics.hardPenalties.some((p) => p.includes('标题'))).toBe(true)
    expect(missingDocMetrics.hardPenalties.some((p) => p.includes('称谓'))).toBe(true)
    expect(missingDocMetrics.hardPenalties.some((p) => p.includes('落款'))).toBe(true)

    const completeFullDoc = inspectShenlunAnswerMetrics(
      [
        '规范网络直播行为倡议书',
        '全市网络直播从业人员：',
        '一、坚持合法合规经营，严格履行资质审核义务。',
        '二、守牢食品安全底线，杜绝虚假宣传行为。',
        'D市市场监管局',
        '2026年11月28日'
      ].join('\n'),
      fullDocRubric
    )
    expect(completeFullDoc.hasTitle).toBe(true)
    expect(completeFullDoc.hasSalutation).toBe(true)
    expect(completeFullDoc.hasSignOff).toBe(true)
    expect(completeFullDoc.hardPenalties).toEqual([])

    const material =
      '近年来，某市持续深化基层网格化治理改革，推动公安交警、城管执法、市场监管力量下沉社区一线。' +
      '依托智慧城市运行管理中心，打通视频监控、工单派发、群众随手拍等十二类数据接口，实现问题五分钟内响应、两小时内处置。' +
      '同时建立“吹哨报到”考核机制与群众满意度评价台账，完善网格员激励补贴与社区微更新专项资金制度，引入社会组织和专业社工协同参与社区协商议事与矛盾调解，让群众真正参与到日常监督和共建共治中，显著提升了公共服务效能。'
    const copiedAnswer = '关于城市治理\n\n' + material + material
    const essayRubric = parseShenlunStemRubric(
      '结合给定资料，自拟题目，写一篇议论文。（40分）800-1000字。',
      '作文题'
    )
    const copiedMetrics = inspectShenlunAnswerMetrics(copiedAnswer, essayRubric, material)
    expect(copiedMetrics.materialCopyRatio).toBeGreaterThanOrEqual(0.65)
    expect(copiedMetrics.residualEssay).toBe(true)
    expect(copiedMetrics.hardPenalties.some((p) => p.includes('残文'))).toBe(true)
    expect(copiedMetrics.hardPenalties.some((p) => p.includes('照搬材料'))).toBe(true)
  })

  it('calibrateConstructedEvaluation 对残文与过度照搬硬封顶，折算题面分但不误伤单维度 mock', () => {
    const essayRubric = parseShenlunStemRubric(
      '结合给定资料，自拟题目写一篇文章。（40分）字数800-1000字。',
      '作文题'
    )
    const shortMetrics = inspectShenlunAnswerMetrics(
      '标题\n\n只写了寥寥三十余字作为残文示例内容。',
      essayRubric
    )
    const calibratedShort = calibrateConstructedEvaluation(
      {
        score: 82,
        dimensions: [
          { name: '要点覆盖', score: 80, comment: '有观点' },
          { name: '结构组织', score: 84, comment: '清晰' },
          { name: '表达规范', score: 82, comment: '通顺' }
        ],
        summary: '立意不错。',
        suggestions: ['补充论证']
      },
      essayRubric,
      shortMetrics
    )
    expect(calibratedShort.score).toBe(28)
    expect(calibratedShort.summary).toContain('封顶')
    expect(calibratedShort.summary).toContain('/40')
    expect(calibratedShort.rubricMeta.tierLabel).toBe('四类文')
    expect(calibratedShort.rubricMeta.convertedScore).toBe(convertToExamScore(28, 40))

    // 单维度短内容 mock 不被误校准或误封顶
    const simpleRubric = parseShenlunStemRubric('流式降级测试', undefined)
    const simpleMetrics = inspectShenlunAnswerMetrics(
      '这是一段超过二十个字的申论作答内容用于验证重试重置流式预览行为。',
      simpleRubric
    )
    const untouched = calibrateConstructedEvaluation(
      {
        score: 86,
        dimensions: [{ name: '要点覆盖', score: 86, comment: '完整' }],
        summary: '总体良好',
        suggestions: ['继续保持']
      },
      simpleRubric,
      simpleMetrics
    )
    expect(untouched.score).toBe(86)
    expect(untouched.summary).toBe('总体良好')
    expect(computeShenlunTierLabel(80, '作文题')).toBe('一类文')
  })

  it('evaluateShenlunLocally 支持 1000 字大作文不误扣且可从解析提取要点进行词元比对', () => {
    const essayPrompt = makeEssayPrompt({
      category: '作文题',
      stem: '结合给定资料，自拟题目，写一篇议论性文章。（40分）要求：观点明确，结构完整，字数800-1000字。',
      material:
        '推动高质量发展既要靠技术创新驱动产业升级，也要依托完善的人才培养机制、营商环境优化与公共服务均衡化协同发力，形成持久内生动力。' +
        '只有让基层治理更加精细、法治保障更加有力、社会参与更加广泛，发展的成果才能真正惠及人民群众。'.repeat(
          2
        )
    })
    const paragraph =
      '当前推动高质量发展正处在转型升级的关键阶段，必须坚持创新驱动与制度供给双轮协同，破除制约要素流动的体制障碍，激发各类经营主体的内生动力与创造活力。' +
      '一方面，要紧扣科技自立自强这一战略基点，完善产学研协同转化平台，让科研成果顺畅落地产业链一线；' +
      '另一方面，要把优化营商环境作为持久抓手，健全公平竞争与法治保障体系，增强企业长期投资的稳定预期，让群众在高质量发展中共享更加普惠均衡的公共服务成果。'
    const fullEssay = [
      '以系统思维筑牢高质量发展根基',
      paragraph,
      `首先，必须强化核心技术攻关与人才梯队支撑。${paragraph}`,
      `其次，必须持续深化政务服务改革与法治保障。${paragraph}`,
      `再次，必须着眼基层精细化治理与社会多元共治协同发力，完善公共服务均衡供给机制。${paragraph.slice(0, 140)}`,
      '综上所述，唯有统筹技术创新、制度改革与民生保障协同推进，方能筑牢高质量发展根基并实现行稳致远。'
    ].join('\n')

    const evalEssay = evaluateShenlunLocally('p-essay', fullEssay, essayPrompt)
    expect(evalEssay.provider).toBe('local-rubric')
    expect(evalEssay.rubricMeta?.wordCount).toBeGreaterThanOrEqual(750)
    expect(evalEssay.dimensions.find((d) => d.name === '表达规范')?.score).toBeGreaterThanOrEqual(
      80
    )
    expect(evalEssay.rubricMeta?.fullScore).toBe(40)

    const expPrompt = makeEssayPrompt({
      category: '单一题',
      stem: '根据给定资料1，概括该市推进数字治理的主要做法。（15分）不超过200字。',
      explanation: [
        '参考要点：',
        '1. 搭建智慧平台，打通多部门数据共享接口。',
        '2. 实行网格化管理，推动执法力量下沉社区。',
        '3. 建立考核评价机制，引入群众监督反馈。'
      ].join('\n')
    })
    const goodDraft =
      '1. 搭建智慧管理平台，打通多部门数据接口实现共享。\n2. 推进网格化服务，组织执法力量下沉社区一线。\n3. 健全考核台账，吸纳群众监督评价反馈。'
    const weakDraft = '我们要高度重视，不断加大力度，进一步推进相关工作，努力取得更好的发展成效。'
    const goodEval = evaluateShenlunLocally('p-exp', goodDraft, expPrompt)
    const weakEval = evaluateShenlunLocally('p-exp', weakDraft, expPrompt)
    expect(goodEval.score).toBeGreaterThan(weakEval.score + 15)
    expect(goodEval.dimensions[0]?.comment).toContain('等效命中')
  })

  it('extractWordLimit 不把「字数在1000字以上」锁成 1000 至 1000，并支持「800字至1000字」与双破折号区间', () => {
    expect(extractWordLimit('要求：观点明确，见解深刻，字数在1000字以上。')).toEqual({
      min: 1000,
      label: '≥ 1000 字'
    })
    expect(extractWordLimit('写一篇文章，字数在800字以上。')).toEqual({
      min: 800,
      label: '≥ 800 字'
    })
    expect(extractWordLimit('写一篇文章，字数在800字至1000字之间。')).toEqual({
      min: 800,
      max: 1000,
      label: '800–1000 字'
    })
    expect(extractWordLimit('写一篇文章，800字至1000字。')).toEqual({
      min: 800,
      max: 1000,
      label: '800–1000 字'
    })
    expect(extractWordLimit('写一篇文章，800——1000字。')).toEqual({
      min: 800,
      max: 1000,
      label: '800–1000 字'
    })
    expect(extractWordLimit('写一篇文章，篇幅控制在 800——1000 字之间。')).toEqual({
      min: 800,
      max: 1000,
      label: '800–1000 字'
    })
    expect(extractWordLimit('写一篇文章，字数在800字以上，不超过1000字。')).toEqual({
      min: 800,
      max: 1000,
      label: '800–1000 字'
    })

    // 既有已支持的写法不得回归
    expect(extractWordLimit('不超过1000字')).toEqual({ max: 1000, label: '≤ 1000 字' })
    expect(extractWordLimit('1000字左右')).toEqual({
      min: 900,
      max: 1100,
      label: '约 1000 字'
    })
    expect(extractWordLimit('800-1000字')).toEqual({
      min: 800,
      max: 1000,
      label: '800–1000 字'
    })
    expect(extractWordLimit('不少于800字')).toEqual({ min: 800, label: '≥ 800 字' })
    expect(extractWordLimit('字数在1000字左右')).toEqual({
      min: 900,
      max: 1100,
      label: '约 1000 字'
    })
    expect(extractWordLimit('字数控制在1000字以内')).toEqual({
      max: 1000,
      label: '≤ 1000 字'
    })
    expect(extractWordLimit('字数在1000字以下')).toEqual({ max: 1000, label: '≤ 1000 字' })
  })

  it('parseShenlunStemRubric 按免格式、半/全格式、弱格式的顺序判定文种，背景词「要点/方案/报道/评论」不再抢判', () => {
    // 全格式「通知」与半格式「讲话稿」不再被作答要求里的「要点」或背景里的「报道」抢判为弱格式
    const notice = parseShenlunStemRubric(
      '假如你是某市文明办工作人员，请根据给定资料，撰写一份面向全体市民的通知。要求：要点齐全，条理清晰，不超过400字。',
      '公文题'
    )
    expect(notice.docFormatLevel).toBe('full')
    expect(notice.docFormatHint).toContain('全格式')

    const speech = parseShenlunStemRubric(
      '某市做法经媒体报道后引发热议，请根据给定资料，为市领导撰写一份在全市经验交流会上的讲话稿。不超过500字。',
      '公文题'
    )
    expect(speech.docFormatLevel).toBe('semi')

    // 免格式仍然优先于一切文种词
    const exempt = parseShenlunStemRubric('请撰写一份讲话稿，格式不限，不超过300字。', '公文题')
    expect(exempt.docFormatLevel).toBe('none')
    expect(exempt.requiresTitle).toBe(false)

    // 明确的弱格式文种表达（含「发言提纲」）仍判为弱格式
    for (const stem of [
      '请根据给定资料，为市领导写一份关于夜间经济发展的工作方案。不超过400字。',
      '假如你是某报记者，请根据给定资料写一篇关于本市优化营商环境的新闻报道。不超过500字。',
      '请针对给定资料中反映的现象，撰写一篇评论文章。不超过400字。',
      '请以“乡村运营激活山乡经济”为题，撰写一份发言提纲。（25分）不超过400字。',
      '请根据给定资料，撰写一份发言稿提纲。不超过400字。'
    ]) {
      const rubric = parseShenlunStemRubric(stem, '公文题')
      expect(rubric.docFormatLevel, stem).toBe('title-only')
      expect(rubric.docFormatHint, stem).toContain('弱格式')
    }

    // 仅作背景出现的裸词「方案」「报道」「评论」「要点」不再被当作弱格式文种
    for (const stem of [
      '假如你是某街道办事处工作人员，请按照上级印发的改造方案，根据给定资料拟写一份供领导决策参阅的材料。不超过500字。',
      '某市经验做法被媒体报道后引发关注，请根据给定资料，整理一份供市领导参阅的情况汇报。不超过500字。',
      '针对给定资料中网友的评论，请梳理主要观点，整理成一份供领导参阅的材料。不超过300字。',
      '请就给定资料反映的问题提出解决思路，分条作答，要点明确，不超过300字。'
    ]) {
      const rubric = parseShenlunStemRubric(stem, '公文题')
      expect(rubric.docFormatLevel, stem).toBe('title-only')
      expect(rubric.docFormatHint, stem).not.toContain('弱格式')
      expect(rubric.docFormatHint, stem).toContain('常规事务文书')
    }
  })

  it('extractReferencePoints 不吃掉开头真实数字（2025年/15分钟/5G/100%），且保留合法编号识别', () => {
    // 修复前：被裸数字前缀吞成「年全市…」「分钟便民…」「G基站…」「%的社区…」
    expect(
      extractReferencePoints(['2025年全市新建改造便民市场120个', '15分钟便民生活圈基本形成'], '')
    ).toEqual(['2025年全市新建改造便民市场120个', '15分钟便民生活圈基本形成'])
    expect(
      extractReferencePoints(['5G基站实现乡镇全覆盖', '100%的社区建成便民服务站'], '')
    ).toEqual(['5G基站实现乡镇全覆盖', '100%的社区建成便民服务站'])
    // 分号切分后的后半段同样受保护
    expect(extractReferencePoints(['建成市级智慧平台；2025年实现市域全覆盖'], '')).toEqual([
      '建成市级智慧平台',
      '2025年实现市域全覆盖'
    ])
    // 小数开头的真实数字不被当作「数字.」编号
    expect(extractReferencePoints(['18.5%的群众表示满意'], '')).toEqual(['18.5%的群众表示满意'])

    // 既有合法编号照常剥离：「1.要点」「（1）要点」「1、要点」「1)要点」
    expect(
      extractReferencePoints(
        [
          '1. 搭建智慧平台，打通数据接口',
          '（1）实行网格化管理',
          '1、强化监督考核',
          '1)健全长效机制'
        ],
        ''
      )
    ).toEqual(['搭建智慧平台，打通数据接口', '实行网格化管理', '强化监督考核', '健全长效机制'])
  })

  it('inspectShenlunAnswerMetrics 支持 2 至 3 字的指定标题，且不放宽长指定标题的首行长度要求', () => {
    const twoChar = parseShenlunStemRubric(
      '请以“清单”为题，写一份发言稿。（20分）不超过300字。',
      '公文题'
    )
    expect(twoChar.requiredTitle).toBe('清单')
    const twoCharMetrics = inspectShenlunAnswerMetrics(
      '清单\n各位领导：\n一、明确任务。\n二、压实责任。',
      twoChar
    )
    expect(twoCharMetrics.hasTitle).toBe(true)
    expect(twoCharMetrics.matchesRequiredTitle).toBe(true)
    expect(twoCharMetrics.hardPenalties.some((p) => p.includes('未严格使用给定标题'))).toBe(false)

    const threeChar = parseShenlunStemRubric(
      '请以“赶考路”为题，写一份发言稿。（20分）不超过300字。',
      '公文题'
    )
    expect(
      inspectShenlunAnswerMetrics('赶考路\n各位领导：\n一、明确任务。', threeChar)
        .matchesRequiredTitle
    ).toBe(true)

    // 指定标题不少于 4 字时，2 字首行仍不算匹配（保持既有严格度）
    const longTitle = parseShenlunStemRubric(
      '请以“数字赋能基层治理”为题，写一份发言稿。（20分）不超过300字。',
      '公文题'
    )
    const longTitleMetrics = inspectShenlunAnswerMetrics(
      '数字\n各位领导：\n一、明确任务。\n二、压实责任。',
      longTitle
    )
    expect(longTitleMetrics.hasTitle).toBe(true)
    expect(longTitleMetrics.matchesRequiredTitle).toBe(false)
    expect(longTitleMetrics.hardPenalties.some((p) => p.includes('未严格使用给定标题'))).toBe(true)
  })

  it('inspectShenlunAnswerMetrics 不把「（一）」「(1)」「①」小标题与「谢谢大家」类结语当作落款', () => {
    const fullDocRubric = parseShenlunStemRubric(
      '请撰写一份倡议书。（25分）不超过300字。',
      '公文题'
    )
    const head = '关于开展志愿服务的倡议书\n全市居民：\n一、弘扬奉献精神。\n二、参与社区服务。\n'
    for (const tail of [
      '（一）',
      '(1)',
      '①加强宣传引导',
      '（二）强化宣传引导',
      '谢谢大家',
      '敬请批评指正',
      '我的发言完毕，谢谢大家'
    ]) {
      const metrics = inspectShenlunAnswerMetrics(head + tail, fullDocRubric)
      expect(metrics.hasSignOff, tail).toBe(false)
      expect(
        metrics.hardPenalties.some((p) => p.includes('缺少落款')),
        tail
      ).toBe(true)
    }

    // 真实落款（发文机关 / 成文日期）仍被识别
    expect(inspectShenlunAnswerMetrics(`${head}团市委`, fullDocRubric).hasSignOff).toBe(true)
    expect(inspectShenlunAnswerMetrics(`${head}2026年11月28日`, fullDocRubric).hasSignOff).toBe(
      true
    )

    // 半格式讲话稿以「谢谢大家」收尾时，不再被误扣「多余落款」
    const speechRubric = parseShenlunStemRubric(
      '请根据给定资料撰写一份在全市经验交流会上的讲话稿。（25分）不超过500字。',
      '公文题'
    )
    const speechMetrics = inspectShenlunAnswerMetrics(
      [
        '在全市经验交流会上的讲话',
        '各位领导：',
        '一、坚持规划先行，完善基础设施体系。',
        '二、强化要素保障，激发经营主体活力。',
        '三、注重宣传推广，营造良好发展氛围。',
        '谢谢大家'
      ].join('\n'),
      speechRubric
    )
    expect(speechMetrics.hasSignOff).toBe(false)
    expect(speechMetrics.hardPenalties.some((p) => p.includes('多余'))).toBe(false)
  })

  it('inspectShenlunAnswerMetrics 的字数下限硬扣分与答题卡、本地评分统一使用实考占格口径', () => {
    const minOnlyRubric = parseShenlunStemRubric(
      '请根据给定资料，概括该市推进数字治理的主要做法。（20分）要求：全面准确，不少于300字。',
      '单一题'
    )
    expect(minOnlyRubric.wordLimit).toEqual({ min: 300, label: '≥ 300 字' })

    // 数字每 2 位占 1 格：字符数 310 达标，但末字仅落在第 280 格，答题卡判为不足
    const digitHeavy = '甲'.repeat(250) + '2025'.repeat(15)
    const underByCells = inspectShenlunAnswerMetrics(digitHeavy, minOnlyRubric)
    expect(underByCells.wordCount).toBe(310)
    expect(underByCells.sheetCellCount).toBe(280)
    expect(underByCells.hardPenalties.some((p) => p.includes('字数低于下限'))).toBe(true)
    expect(underByCells.hardPenalties.find((p) => p.includes('字数低于下限'))).toContain(
      '占格 280 格'
    )

    // 换行留白使占格大于字符数：实写 277 字但末字落在第 300 格，答题卡不判不足，硬扣分同样不触发
    const withLineBreaks = inspectShenlunAnswerMetrics(`标题\n${'甲'.repeat(275)}`, minOnlyRubric)
    expect(withLineBreaks.wordCount).toBe(277)
    expect(withLineBreaks.sheetCellCount).toBe(300)
    expect(withLineBreaks.hardPenalties.some((p) => p.includes('字数低于下限'))).toBe(false)
  })

  it('calibrateConstructedEvaluation 硬封顶或大幅纠偏后同步追加校准后的折算分，不沿用摘要旧分', () => {
    const essayRubric = parseShenlunStemRubric(
      '结合给定资料，自拟题目写一篇文章。（40分）字数800-1000字。',
      '作文题'
    )
    const shortMetrics = inspectShenlunAnswerMetrics(
      '标题\n\n只写了寥寥三十余字作为残文示例内容。',
      essayRubric
    )
    const capped = calibrateConstructedEvaluation(
      {
        score: 82,
        dimensions: [
          { name: '要点覆盖', score: 80, comment: '有观点' },
          { name: '结构组织', score: 84, comment: '清晰' },
          { name: '表达规范', score: 82, comment: '通顺' }
        ],
        summary: '立意不错，折合题面约 33/40 分，属一类文。',
        suggestions: []
      },
      essayRubric,
      shortMetrics
    )
    expect(capped.score).toBe(28)
    expect(capped.rubricMeta.convertedScore).toBe(11)
    expect(capped.summary).toContain('校准后折合题面约 11/40 分')
    expect(capped.summary).toContain('四类文')
    expect(capped.summary).toContain('封顶')

    const singleRubric = parseShenlunStemRubric(
      '请根据给定资料，概括该市推进数字治理的主要做法。（20分）不超过200字。',
      '单一题'
    )
    const normalMetrics = inspectShenlunAnswerMetrics('甲'.repeat(150), singleRubric)
    const shifted = calibrateConstructedEvaluation(
      {
        score: 95,
        dimensions: [
          { name: '要点覆盖', score: 50, comment: '缺' },
          { name: '结构组织', score: 52, comment: '乱' },
          { name: '表达规范', score: 48, comment: '差' }
        ],
        summary: '折合题面约 19/20 分。',
        suggestions: []
      },
      singleRubric,
      normalMetrics
    )
    expect(shifted.score).toBe(73)
    expect(shifted.rubricMeta.convertedScore).toBe(14.5)
    expect(shifted.summary).toContain('校准后折合题面约 14.5/20 分')

    // 未触发校准时，摘要保持原样（不重复追加折算分）
    const untouched = calibrateConstructedEvaluation(
      {
        score: 76,
        dimensions: [
          { name: '要点覆盖', score: 76, comment: '齐' },
          { name: '结构组织', score: 78, comment: '清' },
          { name: '表达规范', score: 76, comment: '顺' }
        ],
        summary: '折合题面约 15/20 分。',
        suggestions: []
      },
      singleRubric,
      normalMetrics
    )
    expect(untouched.score).toBe(76)
    expect(untouched.summary).toBe('折合题面约 15/20 分。')
  })
})
