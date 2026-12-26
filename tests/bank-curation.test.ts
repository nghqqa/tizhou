import { describe, expect, it } from 'vitest'
import {
  calibrateVaultPapers,
  canonicalPaperTitle,
  classifyXingceSubcategory,
  cleanAdWatermarks,
  computeObjectiveDifficulty,
  curateXingceBankItems,
  repairVaultGroups
} from '../tools/lib/bank-curation.mjs'

describe('tools/lib/bank-curation 零成本扩容精修逻辑', () => {
  it('cleanAdWatermarks 清除引流广告水印但不误伤以微信/公众号为考点的新媒体真题', () => {
    expect(
      cleanAdWatermarks(
        '某日，未取得驾驶证的甲 1 线下上课养家，线上分享求夸 更多免费资料领取+微信：Gkhzw01 急之下紧急制动'
      )
    ).toBe('某日，未取得驾驶证的甲 急之下紧急制动')

    expect(cleanAdWatermarks('微信：QQ：MSN')).toBe('微信：QQ：MSN')
    expect(cleanAdWatermarks('【文段出处】微信公众号：中国战略新兴产业')).toBe(
      '【文段出处】微信公众号：中国战略新兴产业'
    )
  })

  it('repairVaultGroups 拆解粘滞独立题组、保护真一拖五与文章阅读、隔离跨模块碰撞并剥离混入资料分析的数量题', () => {
    const items = [
      // 1) 真一拖五 2 题 + 粘滞的类比/图推/定义 3 题 + 同 groupId 碰撞的资料分析 5 题
      {
        id: 'xz-yt-1',
        subject: 'xingce',
        category: '判断推理',
        groupId: 'xz-mat-collide',
        groupOrder: 1,
        material: '甲、乙、丙、丁四人分住1-4号楼。已知：（1）甲不在1号；（2）乙在2号。',
        stem: '若丙在3号，则丁在几号？',
        explanation: '由条件（1）（2）可知丁在4号。',
        options: [{ key: 'A', text: '4' }],
        answer: ['A'],
        source: '开源真题/xingcezhenti/test',
        difficulty: 3
      },
      {
        id: 'xz-yt-2',
        subject: 'xingce',
        category: '判断推理',
        groupId: 'xz-mat-collide',
        groupOrder: 2,
        material: '甲、乙、丙、丁四人分住1-4号楼。已知：（1）甲不在1号；（2）乙在2号。',
        stem: '根据上述信息，以下哪项可能为真？',
        explanation: '结合条件（1）分析。',
        options: [{ key: 'A', text: '丙在1号' }],
        answer: ['A'],
        source: '开源真题/xingcezhenti/test',
        difficulty: 3
      },
      {
        id: 'xz-yt-3',
        subject: 'xingce',
        category: '判断推理',
        groupId: 'xz-mat-collide',
        groupOrder: 3,
        material: '甲、乙、丙、丁四人分住1-4号楼。已知：（1）甲不在1号；（2）乙在2号。',
        stem: '地球：行星',
        explanation: '第一步：判断题干词语间逻辑关系。地球是行星。',
        options: [{ key: 'A', text: '英国：国家' }],
        answer: ['A'],
        source: '开源真题/xingcezhenti/test',
        difficulty: 3
      },
      {
        id: 'xz-yt-4',
        subject: 'xingce',
        category: '判断推理',
        groupId: 'xz-mat-collide',
        groupOrder: 4,
        material: '甲、乙、丙、丁四人分住1-4号楼。已知：（1）甲不在1号；（2）乙在2号。',
        stem: '从所给的四个选项中，选择最合适的一个填入问号处，使之呈现一定的规律性：',
        explanation: '元素组成不同，优先考虑属性规律。',
        options: [{ key: 'A', text: 'A' }],
        answer: ['A'],
        source: '开源真题/xingcezhenti/test',
        difficulty: 3
      },
      // 同 groupId 碰撞的资料分析 5 题 + 第 6 题混入数量关系
      ...[1, 2, 3, 4, 5].map((i) => ({
        id: `xz-da-${i}`,
        subject: 'xingce',
        category: '资料分析',
        groupId: 'xz-mat-collide',
        groupOrder: i,
        material: '2025年某省GDP为5万亿元，同比增长5%。',
        stem: `2024年某省GDP同比增速约为多少？(${i})`,
        explanation: '定位表格材料可知。',
        options: [{ key: 'A', text: '5%' }],
        answer: ['A'],
        source: '开源真题/xingcezhenti/test',
        difficulty: 3
      })),
      {
        id: 'xz-da-6',
        subject: 'xingce',
        category: '资料分析',
        groupId: 'xz-mat-collide',
        groupOrder: 6,
        material: '2025年某省GDP为5万亿元，同比增长5%。',
        stem: '某企业去年获得碳配额100万吨，实际排放115万吨，缺口按梯级购买，共需花费多少元？',
        explanation: '设未知数为x，根据等差计算利润。',
        options: [{ key: 'A', text: '100' }],
        answer: ['A'],
        source: '开源真题/xingcezhenti/test',
        difficulty: 3
      }
    ]

    const { items: out, stats } = repairVaultGroups(items)
    const byId = new Map<string, any>(out.map((x: any) => [x.id, x]))

    expect(stats.collisionSplitGroups).toBe(1)
    expect(stats.nonDaPollutedGroupsFixed).toBe(1)
    expect(stats.nonDaStrippedItems).toBe(2)
    expect(stats.daLeakedItemsStripped).toBe(1)

    // 真一拖五 2 题保留连续 groupId & material
    expect(byId.get('xz-yt-1').groupId).toBeTruthy()
    expect(byId.get('xz-yt-2').groupId).toBe(byId.get('xz-yt-1').groupId)
    expect(byId.get('xz-yt-2').groupOrder).toBe(2)
    expect(byId.get('xz-yt-1').material).toContain('1-4号楼')

    // 粘滞类比/图推脱离 groupId & material
    expect(byId.get('xz-yt-3').groupId).toBeUndefined()
    expect(byId.get('xz-yt-3').material).toBeUndefined()
    expect(byId.get('xz-yt-4').groupId).toBeUndefined()
    expect(byId.get('xz-yt-4').material).toBeUndefined()

    // 资料分析与判断推理使用隔离后的不同 groupId，第 6 题被剥离并归类到数量关系
    expect(byId.get('xz-da-1').groupId).toBeTruthy()
    expect(byId.get('xz-da-1').groupId).not.toBe(byId.get('xz-yt-1').groupId)
    expect(byId.get('xz-da-5').groupId).toBe(byId.get('xz-da-1').groupId)
    expect(byId.get('xz-da-6').groupId).toBeUndefined()
    expect(byId.get('xz-da-6').material).toBeUndefined()
    expect(byId.get('xz-da-6').category).toBe('数量关系-数学运算')
  })

  it('canonicalPaperTitle 归并同卷变体名称且严格保留副省级/地市级/A类/B类差异，自身幂等', () => {
    const cases = [
      [
        '2024年黑龙江省公务员录用考试《行测》题（网友回忆版）',
        '2024年黑龙江公务员录用考试《行测》'
      ],
      ['2024年黑龙江公务员录用考试《行测》', '2024年黑龙江公务员录用考试《行测》'],
      [
        '2026年国家公务员录用考试《行测》题（副省级网友回忆版）',
        '2026年国家公务员录用考试《行测》（副省级）'
      ],
      ['2026年国家公务员录用考试《行测》（地市级）', '2026年国家公务员录用考试《行测》（地市级）'],
      [
        '2022年国家公务员录用考试《行测》题（行政执法卷网友回忆版）',
        '2022年国家公务员录用考试《行测》（行政执法）'
      ],
      [
        '2024年江苏省公务员录用考试《行测》题（A类）（网友回忆版）',
        '2024年江苏公务员录用考试《行测》（A类）'
      ],
      [
        '2024年江苏省公务员录用考试《行测》题（B类）（网友回忆版）',
        '2024年江苏公务员录用考试《行测》（B类）'
      ]
    ]
    for (const [raw, expected] of cases) {
      const c = canonicalPaperTitle(raw)
      expect(c).toBe(expected)
      expect(canonicalPaperTitle(c)).toBe(c)
    }
    expect(canonicalPaperTitle(cases[2]![0])).not.toBe(canonicalPaperTitle(cases[3]![0]))
    expect(canonicalPaperTitle(cases[5]![0])).not.toBe(canonicalPaperTitle(cases[6]![0]))
  })

  it('calibrateVaultPapers 去重单题双条目、脱离跨源同卷重叠题、并消除同卷题号冲突', () => {
    const sharedPaper = '2026年国家公务员录用考试《行测》（副省级）'
    const baseItems = []
    // OpenExam 前 10 题 + 第 45 题（与下方 xz-dup-45 同题）
    for (let i = 1; i <= 10; i += 1) {
      baseItems.push({
        id: `oe-paper_saduck_19463_q${i}`,
        subject: 'xingce',
        category: '常识判断-政治常识',
        source: '本地资料/OpenExam',
        stem: `第${i}题习近平总书记强调推进国家治理体系和治理能力现代化的重大意义关于此下列表述正确的是`,
        options: [{ key: 'A', text: `正确表述${i}` }],
        answer: ['A'],
        explanation: '详细官方解析',
        difficulty: 2,
        papers: [
          { paper: '2026年国家公务员录用考试《行测》（副省级）', order: i },
          { paper: '2026年国家公务员录用考试《行测》题（副省级网友回忆版）', order: i }
        ]
      })
    }
    // 1 道跨源重复题（同时挂着模块局部题号 5 与全卷题号 45）
    baseItems.push({
      id: 'xz-dup-1',
      subject: 'xingce',
      category: '言语理解与表达-片段阅读',
      source: '开源真题/xingcezhenti/2026国考',
      paper: '2026年国家公务员录用考试《行测》题（副省级网友回忆版）',
      stem: '第1题习近平总书记强调推进国家治理体系和治理能力现代化的重大意义关于此下列表述正确的是：',
      options: [{ key: 'A', text: '正确表述1' }],
      answer: ['A'],
      explanation: '简短解析',
      difficulty: 3,
      papers: [{ paper: '2026年国家公务员录用考试《行测》题（副省级网友回忆版）', order: 1 }]
    })
    // 1 道仅在 xz 中有的真题，既带局部号 7 又带全卷号 122
    baseItems.push({
      id: 'xz-only-122',
      subject: 'xingce',
      category: '资料分析',
      source: '开源真题/xingcezhenti/2026国考',
      paper: '2026年国家公务员录用考试《行测》题（副省级网友回忆版）',
      stem: '2024年全国基本医疗保险统筹基金累计收入第一次超过1.5万亿元是在几月？',
      options: [{ key: 'A', text: '10月' }],
      answer: ['A'],
      explanation: '定位表格可知',
      difficulty: 3,
      papers: [
        { paper: '2026年国家公务员录用考试《行测》题（副省级网友回忆版）', order: 7 },
        { paper: '2026年国家公务员录用考试《行测》题（副省级网友回忆版）', order: 122 }
      ]
    })

    const { items: res, stats } = calibrateVaultPapers(baseItems)
    const byId = new Map<string, any>(res.map((x: any) => [x.id, x]))

    expect(stats.singleQuestionDupRefsRemoved).toBeGreaterThanOrEqual(11)
    expect(stats.crossSourcePaperDupsDetached).toBe(1)

    // oe-q1 只留 1 条规范卷且 order=1
    expect(byId.get('oe-paper_saduck_19463_q1').papers).toEqual([{ paper: sharedPaper, order: 1 }])
    // 冗余副本题从该卷脱离（保留本身）
    expect(byId.get('xz-dup-1').papers).toBeUndefined()
    expect(byId.get('xz-dup-1').paper).toBeUndefined()
    // 资料题只留全卷号 122，删掉模块局部号 7
    expect(byId.get('xz-only-122').papers).toEqual([{ paper: sharedPaper, order: 122 }])
  })

  it('classifyXingceSubcategory 与 computeObjectiveDifficulty 精准覆盖主流细分题型并实现客观梯度、且两次执行完全幂等', () => {
    const samples = [
      {
        id: 'c1',
        subject: 'xingce',
        category: '判断推理',
        stem: '趋同进化：指不同生物物种在进化过程中呈现出外形上的相似性。下列属于趋同进化的是：',
        explanation: '第一步：查找关键词。',
        options: [{ key: 'A', text: '甲' }],
        answer: ['A'],
        source: '开源真题/gwy-zhenti',
        difficulty: 2
      },
      {
        id: 'c2',
        subject: 'xingce',
        category: '判断推理',
        stem: '请从四个选项中选出恰当的一项，其特征或规律与题干给出的一串符号的特征或规律最为相符：\n&aa& αAαAa',
        explanation: '从相同符号位置入手。',
        options: [{ key: 'A', text: 'β' }],
        answer: ['A'],
        source: '开源真题/gwy-zhenti',
        difficulty: 2
      },
      {
        id: 'c3',
        subject: 'xingce',
        category: '言语理解与表达',
        stem: '下列各句中，括号内成语使用恰当的一项是：',
        explanation: '本题考查辨析成语使用对错的能力。',
        options: [{ key: 'A', text: '水涨船高' }],
        answer: ['A'],
        source: '开源真题/gwy-zhenti',
        difficulty: 2
      },
      {
        id: 'c4',
        subject: 'xingce',
        category: '数量关系-计算问题',
        stem: '1， 3， 7， 15， 31， （ ）',
        explanation: '数列逐差为 2、4、8、16。',
        options: [{ key: 'A', text: '63' }],
        answer: ['A'],
        source: '开源真题/gwy-zhenti',
        difficulty: 2
      },
      {
        id: 'oe-keep',
        subject: 'xingce',
        category: '资料分析-综合分析',
        stem: '能够从上述资料推出的是：',
        explanation: '定位材料。',
        options: [{ key: 'A', text: 'A' }],
        answer: ['A'],
        source: '本地资料/OpenExam',
        difficulty: 1
      },
      {
        id: 'cs-1',
        subject: 'xingce',
        category: '常识判断',
        stem: '关于《中华人民共和国民法典》，下列说法不正确的是：①；②；③；④',
        explanation: '本题考查法律常识。',
        options: [{ key: 'A', text: '①②' }],
        answer: ['A'],
        source: '开源真题/gwy-zhenti',
        difficulty: 2
      }
    ]

    const first = curateXingceBankItems(samples)
    expect(first.items.map((x: any) => x.category)).toEqual([
      '判断推理-定义判断',
      '判断推理-类比推理',
      '言语理解与表达-语句表达',
      '数量关系-数字推理',
      '资料分析',
      '常识判断-法律常识'
    ])
    // OpenExam 实测难度保留原值 1
    expect(first.items[4].difficulty).toBe(1)
    expect(computeObjectiveDifficulty(first.items[4])).toBe(1)
    // 常识法律复合项难度提升至 4
    expect(first.items[5].difficulty).toBe(4)

    // 幂等性校验：再跑一次零改动
    const second = curateXingceBankItems(first.items)
    expect(second.items).toEqual(first.items)
    expect(second.stats.categoryUpdated).toBe(0)
    expect(second.stats.difficultyUpdated).toBe(0)
  })

  it('classifyXingceSubcategory 按国考新大纲将 2025+ 政治常识升级为独立政治理论，保留 2024 及以前旧分类', () => {
    expect(
      classifyXingceSubcategory({
        subject: 'xingce',
        year: 2026,
        category: '常识判断-政治常识',
        stem: '习近平总书记强调，必须坚持自信自立。',
        explanation: '本题考查政治常识。'
      })
    ).toBe('政治理论')
    expect(
      classifyXingceSubcategory({
        subject: 'xingce',
        year: 2025,
        category: '常识判断',
        stem: '关于马克思主义政治经济学，下列说法正确的是：',
        explanation: '本题考查政治常识。'
      })
    ).toBe('政治理论')
    expect(
      classifyXingceSubcategory({
        subject: 'xingce',
        year: 2024,
        category: '常识判断-政治常识',
        stem: '习近平总书记强调推进中国式现代化。',
        explanation: '本题考查政治常识。'
      })
    ).toBe('常识判断-政治常识')
  })
})
