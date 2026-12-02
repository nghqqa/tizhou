import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import matter from 'gray-matter'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { OcrQualityReport } from '../src/shared/contracts'
import { inspectShenlunMaterialQuality } from '../src/shared/shenlun'
import type { AiService } from '../src/main/services/ai'
import { DatabaseService } from '../src/main/services/database'
import { KnowledgeBuilderService } from '../src/main/services/knowledge-builder'
import {
  parseEssayBook,
  parseEssayPaper,
  toLines,
  toLinesWithPageMap
} from '../src/main/services/question-import'
import { buildSourceEvidence, parsePageManifest } from '../src/main/services/source-evidence'
import { VaultService } from '../src/main/services/vault'
import { formatOcrQualityParts } from '../src/renderer/src/pages/knowledge-builder/helpers'

const temporaryDirectories: string[] = []
const openDatabases: Array<{ db: DatabaseService; vaults: VaultService }> = []

function temporaryDirectory(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temporaryDirectories.push(dir)
  return dir
}

afterEach(() => {
  for (const item of openDatabases.splice(0)) {
    item.vaults.stopWatching()
    item.db.close()
  }
  for (const dir of temporaryDirectories.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

/** 构造贴近真实粉笔导出版的「2026年广东省公考《申论》题（行政执法）」10 页文本与逐页清单 */
function buildGuangdongFenbiPages(): Array<{ pageNumber: number; lines: string[] }> {
  const header = '2026年广东省公考《申论》题（行政执法）'
  const footer = (n: number): string => `· 本试卷由粉笔用户用户07ZRtD生成 第 ${n} 页，共 10 页`
  return [
    {
      pageNumber: 1,
      lines: [
        header,
        'Fb 粉笔',
        '2026年广东省公考《申论》题（行政执法）',
        '![](images/qrcode.png)',
        '扫描二维码 下载「粉笔」APP',
        '听课刷题 · 就用粉笔',
        '![](images/mascot.png)',
        footer(1)
      ]
    },
    {
      pageNumber: 2,
      lines: [
        header,
        'Fb 粉笔',
        '给定材料',
        '材料1',
        '近年来，我国微短剧市场发展迅猛，微短剧的健康发展，既是文化繁荣的缩影，也是法治进步的试金石。然而，部分微短剧为追求流量，刻意渲染低俗内容，甚至宣扬扭曲价值观。',
        '有的微短剧平台利用网络广告进行虚假宣传，宣称9.9元解锁全集，可用户看到中途就被要求继续充值。同时，部分平台未严格落实未成年人保护模式，盗版搬运侵权现象也屡见不鲜。',
        '从“野蛮生长”到“精耕细作”，法治的力量正在重塑行业未来。唯有坚持内容为王、制度为纲，微短剧才能真正实现“小体量、大品质”，传递中国故',
        footer(2)
      ]
    },
    {
      pageNumber: 3,
      lines: [
        header,
        'Fb 粉笔',
        '事的正能量。',
        '材料2',
        '信用修复是我国社会信用体系的重要组成部分。针对部门化、碎片化问题，各地积极出台政策：1. A市推行“一口受理、一次办成”改革；2. B市打通跨部门通道实现异地“一网办理”；3. C市随《行政处罚决定书》一并送达《信用修复告知书》，让企业知晓整改路径；4. D市法院推行“预惩戒+信用修复”机制给予企业缓冲期。',
        '同时，E市通过多种媒体平台开展信用政策宣传并向重点企业推送修复提醒短信，持续培育“守信受益、失信受限、修复有路”的社会信用文化。',
        footer(3)
      ]
    },
    {
      pageNumber: 4,
      lines: [
        header,
        'Fb 粉笔',
        '材料3',
        '近年来，G省持续推进海洋生态环境保护，近岸海域水质优良比例稳中向好，“水清滩净、鱼鸥翔集”逐步成为常态。最近在G省召开的研讨会上，与会代表围绕海洋生态保护展开交流。',
        '主持人指出要坚持陆海统筹、河海联动，深入实施海洋生态保护修复五大工程；生态厅赵女士介绍了滨海小镇生态养殖与海洋经济协调发展的显著成效；人大钱先生介绍了地方立法与法典协同机制。',
        footer(4)
      ]
    },
    {
      pageNumber: 5,
      lines: [
        header,
        'Fb 粉笔',
        '综合执法队孙先生介绍了“海盾”“碧海”“蓝剑”专项执法行动；环保督察王先生介绍了多轮海洋督察推动问题整改的机制；渔民代表陈先生讲述了渔船打捞海洋垃圾兑换积分带动千人参与的故事。',
        '环境监测中心周女士表示，依托智能检索与遥感监测等新技术，AI能够秒级锁定人类活动热源区，为海洋环保注入了',
        footer(5)
      ]
    },
    {
      pageNumber: 6,
      lines: [header, 'Fb 粉笔', '新动能。', footer(6)]
    },
    {
      pageNumber: 7,
      lines: [
        header,
        'Fb 粉笔',
        '作答要求',
        '第一题',
        '根据材料1，简述微短剧市场出现的乱象。（15分）',
        '要求：紧扣材料，表述准确，内容全面，条理清晰，篇幅不超过200字。',
        '第二题',
        '根据材料2，请概括材料中各地信用修复工作的主要做法。（20分）',
        '要求：概括准确，内容全面，条理清晰，篇幅不超过300字。',
        '第三题',
        '根据材料3，就此次研讨会各方代表的发言内容，以“G省海洋生态环境保护”为主题，草拟一',
        '份工作简报。（30分）',
        '要求：紧扣材料，内容全面，条理清晰、语言流畅，篇幅不超过400字。',
        footer(7)
      ]
    },
    {
      pageNumber: 8,
      lines: [
        header,
        'Fb 粉笔',
        '答题纸',
        '第一大题',
        '60字',
        '120字',
        '第二大题',
        '60字',
        footer(8)
      ]
    },
    {
      pageNumber: 9,
      lines: [header, 'Fb 粉笔', '第三大题', '180字', '300字', '60字', footer(9)]
    },
    {
      pageNumber: 10,
      lines: [header, 'Fb 粉笔', '240字', '300字', '420字', footer(10)]
    }
  ]
}

describe('parseEssayPaper — 申论真题整卷确定性解析', () => {
  it('完整解析 2026 广东执法申论粉笔整卷：3 题切出、分材料精确绑定、跨页断句合并、清洗页眉页脚与答题纸', () => {
    const pages = buildGuangdongFenbiPages()
    const raw = pages.map((page) => page.lines.join('\n')).join('\n\n')
    const manifest = parsePageManifest(
      JSON.stringify({
        pages: pages.map((page) => ({
          pageNumber: page.pageNumber,
          source: 'structured',
          lines: page.lines
        }))
      })
    )
    const { lines, pageMap } = toLinesWithPageMap(raw, manifest)
    const parsed = parseEssayBook(lines, {
      sourceFile: '2026年广东省公考《申论》题（行政执法）.pdf'
    })

    expect(parsed.skipped).toBe(0)
    expect(parsed.units).toHaveLength(3)

    const [q1, q2, q3] = parsed.units
    expect(q1!.seq).toBe(1)
    expect(q1!.year).toBe(2026)
    expect(q1!.region).toBe('广东')
    expect(q1!.paper).toBe('2026年广东省公考《申论》题（行政执法）')
    expect(q1!.chapter).toBe('单一题')
    expect(q1!.stem).toContain('根据材料1，简述微短剧市场出现的乱象。（15分）')
    expect(q1!.stem).toContain('要求：紧扣材料，表述准确')
    // 精准绑定材料1，且跨页断句「中国故」+「事的正能量。」无缝合并
    expect(q1!.material).toContain('### 材料1')
    expect(q1!.material).toContain('传递中国故事的正能量。')
    expect(q1!.material).not.toContain('### 材料2')
    expect(q1!.material).not.toContain('### 材料3')
    expect(inspectShenlunMaterialQuality(q1!.material).level).toBe('normal')

    expect(q2!.seq).toBe(2)
    expect(q2!.chapter).toBe('单一题')
    expect(q2!.material).toContain('### 材料2')
    expect(q2!.material).toContain('A市推行')
    expect(q2!.material).not.toContain('### 材料1')
    expect(q2!.material).not.toContain('### 材料3')
    expect(inspectShenlunMaterialQuality(q2!.material).level).toBe('normal')

    expect(q3!.seq).toBe(3)
    expect(q3!.chapter).toBe('公文题')
    // 折行题干「草拟一」+「份工作简报。」合并
    expect(q3!.stem).toContain('草拟一份工作简报。（30分）')
    expect(q3!.material).toContain('### 材料3')
    expect(q3!.material).toContain('为海洋环保注入了新动能。')
    expect(q3!.material).not.toContain('### 材料1')
    expect(q3!.material).not.toContain('### 材料2')
    expect(inspectShenlunMaterialQuality(q3!.material).level).toBe('normal')

    // 全卷三题均无页眉/页脚/广告/答题纸污染
    for (const unit of parsed.units) {
      expect(unit.material).not.toContain('2026年广东省公考《申论》题')
      expect(unit.material).not.toContain('粉笔用户')
      expect(unit.material).not.toContain('Fb 粉笔')
      expect(unit.material).not.toContain('扫描二维码')
      expect(unit.material).not.toContain('答题纸')
      expect(unit.stem).not.toContain('答题纸')
      expect(unit.stem).not.toContain('60字')
    }

    // 验证来源页映射精确度：题目均在第 7 页，材料1 跨第 2~3 页、材料2 第 3 页、材料3 跨第 4~6 页
    for (const [idx, expectedMaterialPages] of [
      [0, [2, 3]],
      [1, [3]],
      [2, [4, 5, 6]]
    ] as const) {
      const unit = parsed.units[idx]!
      const evidence = buildSourceEvidence({
        references: [
          {
            role: 'question',
            sourceId: 'src-1',
            relativePath: '2026年广东省公考《申论》题（行政执法）.pdf',
            lineStart: unit.lineStart,
            linePageMap: pageMap
          },
          {
            role: 'material',
            sourceId: 'src-1',
            relativePath: '2026年广东省公考《申论》题（行政执法）.pdf',
            lineRange: unit.materialLineRange,
            linePageMap: pageMap
          }
        ]
      })
      const qRef = evidence.references.find((ref) => ref.role === 'question')!
      const mRef = evidence.references.find((ref) => ref.role === 'material')!
      expect(qRef.pages.map((p) => p.pageNumber)).toEqual([7])
      expect(mRef.pages.map((p) => p.pageNumber)).toEqual([...expectedMaterialPages])
    }
  })

  it('支持国考/联考「一、二、三、四、」题号、多材料引用与大作文全套材料绑定', () => {
    const raw = [
      '2024年国家公务员录用考试《申论》试卷（副省级）',
      '给定资料',
      '给定资料1',
      'S市推动传统制造业向智能制造转型升级，围绕工业互联网平台建设出台多项财政补贴和人才引进配套举措，帮助中小微制造企业补齐数字基础设施短板，显著提升了产业链协同效率和订单交付能力。',
      '给定资料2',
      '黄河流域某县实施水源涵养与湿地保护修复工程，严守生态保护红线，开展农田面源污染治理与矿山复绿，使流域水质明显改善，候鸟栖息地规模逐年扩大。',
      '给定资料3',
      '在生态保护成效显现后，当地探索生态产品价值实现机制，发展生态农业与生态研学旅游，带动村集体和村民稳定增收，走出了一条绿水青山转化为金山银山的新路径。',
      '给定资料5',
      '学者指出，“顺应自然、顺势而为”并不是消极无为，而是要在尊重客观规律基础上主动谋划、精准施策，实现人与自然和谐共生以及经济社会高质量发展。',
      '作答要求',
      '一、根据“给定资料1”，谈谈S市推动智能制造转型的主要做法。（15分）',
      '要求：全面、准确，不超过200字。',
      '二、结合“给定资料2、3”，分析该县是如何实现生态保护与富民增收协同推进的。（20分）',
      '要求：紧扣资料，分析透彻，不超过300字。',
      '三、参考给定资料5中画线句子“顺应自然、顺势而为”，围绕“人与自然和谐共生”写一篇文章。（40分）',
      '要求：自拟题目，观点鲜明，逻辑严谨，1000字左右。'
    ].join('\n')

    const book = parseEssayBook(toLines(raw), { sourceFile: '2024国考副省申论.pdf' })
    expect(book.units).toHaveLength(3)
    const [u1, u2, u3] = book.units
    expect(u1!.year).toBe(2024)
    expect(u1!.region).toBe('国考')
    expect(u1!.paper).toBe('2024年国家公务员录用考试《申论》试卷（副省级）')
    expect(u1!.material).toContain('### 给定资料1')
    expect(u1!.material).not.toContain('### 给定资料2')

    expect(u2!.material).toContain('### 给定资料2')
    expect(u2!.material).toContain('### 给定资料3')
    expect(u2!.material).not.toContain('### 给定资料1')

    // 大作文虽然题干出现「给定资料5」，仍绑定全部材料
    expect(u3!.chapter).toBe('作文题')
    expect(u3!.material).toContain('### 给定资料1')
    expect(u3!.material).toContain('### 给定资料2')
    expect(u3!.material).toContain('### 给定资料3')
    expect(u3!.material).toContain('### 给定资料5')
  })

  it('支持 Markdown #/** 标题、无分篇子标题单篇材料及省略「作答要求」总标题的真题卷', () => {
    const raw = [
      '# **2025年浙江省考《申论》试卷（A卷）**',
      '# **给定材料**',
      '浙江某县立足山区特色，推行“共富工坊”模式，把来料加工、电商直播、农文旅融合等产业资源下沉到行政村，建立技能培训与保底分红机制，带动留守老人和农村妇女实现家门口就业，村集体经济年收入持续跃升。',
      '同时，县里通过数字化供需对接平台打通了农产品产销“最后一公里”，统一打造区域公共品牌并完善冷链物流体系，还联合金融机构推出低息创业贷与技能实训补贴，形成了城乡要素双向流动、产业持续造血的良好局面，让越来越多村民在家门口端稳了就业饭碗。',
      '**第一题**（20分）',
      '根据给定材料，概括该县推行“共富工坊”助力乡村振兴的主要成效。',
      '要求：全面准确，条理清晰，不超过250字。'
    ].join('\n')

    const book = parseEssayBook(toLines(raw))
    expect(book.units).toHaveLength(1)
    const unit = book.units[0]!
    expect(unit.year).toBe(2025)
    expect(unit.region).toBe('浙江')
    expect(unit.paper).toBe('2025年浙江省考《申论》试卷（A卷）')
    expect(unit.title).toContain('第一题：根据给定材料')
    expect(unit.material).toContain('### 给定材料')
    expect(unit.material).toContain('共富工坊')
    expect(unit.stem).toContain('概括该县推行“共富工坊”助力乡村振兴的主要成效。（20分）')
  })

  it('试卷自带「参考解析」时按题号回填 explanation 且不污染题干', () => {
    const raw = [
      '2025年江苏省考申论A类真题',
      '给定材料',
      '材料1',
      'N市开展老旧小区微更新改造，采取居民点单、社区统筹、专业团队设计的参与式规划模式，解决加装电梯、停车泊位紧张和适老化设施不足等痛点问题。改造前，社区工作人员逐户摸排老年人、青年租户与商户的差异化诉求，汇总形成改造项目清单并公开征求意见。',
      '施工过程中，社区邀请居民代表担任质量监督员全程参与监督验收，并同步成立小区自治理事会制定长效管护公约，探索物业自治与微利经营相结合的运维模式，形成共建共治共享的社区治理样本。',
      '作答要求',
      '第一题：概括N市推进老旧小区微更新的主要经验。（20分）',
      '要求：全面、准确，不超过200字。',
      '第二题：结合材料，就完善城市更新长效机制提出对策建议。（25分）',
      '要求：对策可行，条理清晰，不超过300字。',
      '参考答案及解析',
      '第一题：一是坚持居民需求导向，推行点单式改造；二是引入专业设计团队，实施精细化微更新；三是强化多方协同共治。',
      '第二题：一是建立常态化体检评估制度；二是健全多元资金共担机制；三是完善后期运维与居民公约制度。'
    ].join('\n')

    const book = parseEssayBook(toLines(raw))
    expect(book.units).toHaveLength(2)
    expect(book.units[0]!.stem).not.toContain('坚持居民需求导向')
    expect(book.units[0]!.explanation).toContain('坚持居民需求导向')
    expect(book.units[1]!.explanation).toContain('建立常态化体检评估制度')
  })

  it('C 档数字题号下「要求：1. ... 2. ...」不会被误拆为多道题', () => {
    const raw = [
      '2024年联考申论模拟卷',
      '给定材料',
      '给定资料1',
      '某市深化行政审批制度改革，推行“证照分离”和跨省通办改革，全面清理变相审批与重复证明，打造市场化、法治化、国际化营商环境。当地政务服务大厅打通工商、税务、人社等部门数据壁垒，将企业开办全流程压缩至半个工作日内办结。',
      '此外，该市建立“好差评”直达整改机制与涉企政策“免申即享”平台，精准推送减税降费与稳岗返还补贴，定期邀请企业家代表评议执法尺度与服务效能，极大激发了各类经营主体的内生动力与创新活力。',
      '作答要求',
      '1. 根据给定资料1，概括该市优化营商环境的主要措施。（20分）',
      '要求：',
      '1. 准确全面；',
      '2. 条理清晰，不超过200字。',
      '2. 结合给定资料1，写一篇关于营商环境改革的简短评论。（30分）',
      '要求：自拟题目，观点明确，不少于800字。'
    ].join('\n')

    const book = parseEssayBook(toLines(raw))
    expect(book.units).toHaveLength(2)
    expect(book.units[0]!.stem).toContain('1. 准确全面；')
    expect(book.units[0]!.stem).toContain('2. 条理清晰，不超过200字。')
    expect(book.units[1]!.chapter).toBe('作文题')
  })

  it('负例防御：行测选项题、普通序号文章与空材料训练题均不被整卷解析误切', () => {
    // 1) 行测带选项文本
    const xingce = [
      '给定材料',
      '2025年某省社会消费品零售总额保持稳健增长，其中城镇消费品零售额同比增长6.2%，乡村消费品零售额同比增长7.4%，限额以上单位实物商品网上零售额增速快于线下零售。',
      '作答要求',
      '1. 2025年乡村消费品零售额同比增速高于城镇多少个百分点？',
      'A. 0.8',
      'B. 1.2',
      'C. 1.6',
      'D. 2.0'
    ]
    expect(parseEssayPaper(xingce).units).toHaveLength(0)

    // 2) 普通非试卷散文（含一、二、但无作答要求与申论特征）
    const article = [
      '给定材料',
      '近年来数字经济不断发展，许多传统企业正在探索线上线下融合经营的新路径，但同时也面临着人才短缺与合规治理的新挑战。',
      '一、企业数字化转型的意义',
      '有利于降低交易成本。',
      '二、企业数字化转型面临的问题',
      '部分员工技能尚未跟上。'
    ]
    expect(parseEssayPaper(article).units).toHaveLength(0)

    // 3) 教材【训练一】空材料仍由原有教材通道处理并跳过
    const emptyBook = parseEssayBook([
      '第一章 归纳概括',
      '【训练一】标题甲',
      '【训练二】标题乙',
      '【训练三】标题丙'
    ])
    expect(emptyBook.units).toHaveLength(0)
    expect(emptyBook.skipped).toBe(3)
  })
})

describe('KnowledgeBuilderService 直导端到端集成 + 格式摘要验证', () => {
  it('含材料内 1./2./3. 列表的粉笔申论真题经直导、批准、发布入库，可在申论套卷模考中按序检出', async () => {
    const data = temporaryDirectory('tizhou-slpaper-data-')
    const source = temporaryDirectory('tizhou-slpaper-src-')
    const pdfName = '2026年广东省公考《申论》题（行政执法）.pdf'
    writeFileSync(join(source, pdfName), '%PDF-1.4 placeholder', 'utf8')

    const db = new DatabaseService(join(data, 'workbench.sqlite'), data, join(data, 'backups'))
    const vaults = new VaultService(db)
    openDatabases.push({ db, vaults })
    const service = new KnowledgeBuilderService(data, process.cwd(), {} as AiService, vaults)

    const pages = buildGuangdongFenbiPages()
    const rawMarkdown = pages.map((page) => page.lines.join('\n')).join('\n\n')
    const structuredQuality: OcrQualityReport = {
      totalPages: 10,
      textLayerPages: 10,
      ocrPages: 0,
      emptyPages: 0,
      ocrLineCount: 0,
      lowConfidenceLines: 0,
      removedPageNumbers: 0,
      structured: true,
      tableRegions: 0,
      figureRegions: 2,
      removedNoiseLines: 0,
      warnings: ['全文字层快速提取：10 页直接采用内嵌文字层']
    }

    vi.spyOn(service, 'engineStatus').mockResolvedValue({
      available: true,
      installing: false,
      version: 'test',
      pythonPath: 'test-python',
      ocrAvailable: true,
      structuredParseAvailable: true,
      message: 'Test conversion engine is ready',
      supportedExtensions: ['.pdf', '.txt']
    })
    const target = service as unknown as {
      structuredConvert: (
        pythonPath: string,
        sourcePath: string,
        rawPath: string
      ) => Promise<{ ok: boolean; quality?: OcrQualityReport }>
    }
    vi.spyOn(target, 'structuredConvert').mockImplementation(
      async (_pythonPath, _sourcePath, rawPath) => {
        const rawDir = join(dirname(rawPath), 'images')
        mkdirSync(rawDir, { recursive: true })
        writeFileSync(rawPath, rawMarkdown, 'utf8')
        writeFileSync(
          join(rawDir, '_pages.json'),
          JSON.stringify({
            pages: pages.map((page) => ({
              pageNumber: page.pageNumber,
              source: 'text-layer',
              lines: page.lines
            }))
          }),
          'utf8'
        )
        writeFileSync(join(rawDir, '_regions.json'), JSON.stringify({ pages: 10, regions: [] }))
        return { ok: true, quality: structuredQuality }
      }
    )

    const scan = service.scan(source)
    const started = await service.startJob({
      sourcePath: source,
      fileIds: scan.files.filter((file) => file.eligible).map((file) => file.id),
      options: {
        mode: 'direct',
        quality: 'standard',
        subject: 'shenlun',
        tags: ['广东真题'],
        instruction: '',
        rightsConfirmed: true
      }
    })

    let job = service.getJob(started.id)
    const deadline = Date.now() + 30_000
    while (['queued', 'running', 'cancelling'].includes(job.status) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 80))
      job = service.getJob(started.id)
    }

    expect(job.status).toBe('review')
    expect(job.artifacts).toHaveLength(3)
    expect(job.artifacts.every((item) => item.kind === 'question')).toBe(true)
    expect(job.artifacts.every((item) => item.importQualityTier === 'structured')).toBe(true)
    expect(job.files[0]?.message).toContain('切出 3 道申论题')

    // 确认 frontmatter 含 groupOrder: 1, 2, 3 且来源证据包含题目页与材料页
    const orders = job.artifacts.map((item) => {
      const detail = service.getArtifact(job.id, item.id)
      return Number(matter(detail.markdown).data.groupOrder)
    })
    expect(orders).toEqual([1, 2, 3])
    expect(
      job.artifacts[0]!.sourceEvidence?.references.find((ref) => ref.role === 'question')?.pages[0]
        ?.pageNumber
    ).toBe(7)
    expect(
      job.artifacts[0]!.sourceEvidence?.references.find(
        (ref) => ref.role === 'material'
      )?.pages.map((p) => p.pageNumber)
    ).toEqual([2, 3])

    // 批量批准并发布入库，验证申论整卷模考索引与排序
    service.reviewArtifacts(
      job.id,
      job.artifacts.map((item) => item.id),
      'approved'
    )
    const published = service.publish(job.id)
    expect(published.added).toBe(3)

    const papers = db.listShenlunPapers()
    const targetPaper = papers.find(
      (paper) => paper.paper === '2026年广东省公考《申论》题（行政执法）'
    )
    expect(targetPaper).toBeDefined()
    expect(targetPaper!.count).toBe(3)
    expect(targetPaper!.year).toBe(2026)
    expect(targetPaper!.region).toBe('广东')

    const examQuestions = db.listShenlunQuestionsByPaper('2026年广东省公考《申论》题（行政执法）')
    expect(examQuestions).toHaveLength(3)
    expect(examQuestions.map((q) => q.groupOrder)).toEqual([1, 2, 3])
    expect(examQuestions[0]!.stem).toContain('微短剧市场出现的乱象')
    expect(examQuestions[2]!.stem).toContain('草拟一份工作简报')
  }, 35_000)

  it('formatOcrQualityParts：结构解析纯文字层 PDF 正确显示总页数与「文字层直取」', () => {
    const parts = formatOcrQualityParts({
      totalPages: 10,
      textLayerPages: 10,
      ocrPages: 0,
      emptyPages: 0,
      ocrLineCount: 0,
      lowConfidenceLines: 0,
      removedPageNumbers: 0,
      structured: true,
      tableRegions: 0,
      figureRegions: 2,
      warnings: []
    })
    expect(parts).toContain('结构解析 10 页')
    expect(parts).toContain('文字层直取')
    expect(parts).not.toContain('结构解析 0 页')

    const mixedParts = formatOcrQualityParts({
      totalPages: 12,
      textLayerPages: 4,
      ocrPages: 8,
      emptyPages: 0,
      ocrLineCount: 0,
      lowConfidenceLines: 0,
      removedPageNumbers: 0,
      structured: true,
      warnings: []
    })
    expect(mixedParts).toContain('结构解析 12 页')
    expect(mixedParts).toContain('文字层 4 / OCR 8')
  })
})
