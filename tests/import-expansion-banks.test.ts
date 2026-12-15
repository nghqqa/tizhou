import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import matter from 'gray-matter'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  buildMergedPapersList,
  canUseLooseNoMatMatch,
  cleanLogiqaStem,
  computeSafeShenlunRepair,
  createAssetCopier,
  extractDetails,
  hasConsistentMaterialRefs,
  isUnanswerableZiliaoStem,
  mergePapersIntoFile,
  normalizeOptionWithAssets,
  parseAnswerAndExp,
  parseExplicitQuestionNumbers,
  parseGwyXingceOptions
} from '../tools/lib/expansion-helpers.mjs'
import {
  loadExportedJsData,
  questionMarkdown,
  safeResolveWithin,
  unescapeImportedMarkdown
} from '../tools/lib/import-core.mjs'

describe('expansion-helpers：选项与答案状态机', () => {
  it('解析 `- **A**.`、纯 `A、` 列表与防止题干首句 `A、B两架飞机` 误判', () => {
    const raw = [
      'A、B两架飞机从同一机场起飞。',
      '已知速度关系如下，问下列哪项正确？',
      '- **A**. 甲快于乙',
      '- **B**. 乙快于甲',
      '- **C**. 一样快',
      '- **D**. 无法确定'
    ].join('\n')
    const parsed = parseGwyXingceOptions(raw)
    expect(parsed.stem).toContain('A、B两架飞机')
    expect(parsed.opts).toEqual([
      { key: 'A', text: '甲快于乙' },
      { key: 'B', text: '乙快于甲' },
      { key: 'C', text: '一样快' },
      { key: 'D', text: '无法确定' }
    ])
  })

  it('解析普通 `A、` 选项、多选答案 `<details>` 与 GFM 表格选项兜底', () => {
    const plain = [
      '下列做法恰当的有：',
      'A、依法公开信息',
      'B、完善监管机制',
      'C、忽视群众监督',
      'D、健全问责制度'
    ].join('\n')
    expect(parseGwyXingceOptions(plain).opts.map((o) => o.key)).toEqual(['A', 'B', 'C', 'D'])

    const tableRaw = [
      '根据下表选出对应结果：',
      '| A. 第一项 | 数值10 |',
      '| B. 第二项 | 数值20 |',
      '| C. 第三项 | 数值30 |',
      '| D. 第四项 | 数值40 |'
    ].join('\n')
    const tParsed = parseGwyXingceOptions(tableRaw)
    expect(tParsed.opts).toHaveLength(4)
    expect(tParsed.opts[0]).toEqual({ key: 'A', text: '第一项 | 数值10' })

    const det = extractDetails(
      '题干内容\n<details><summary>解析</summary>\n**答案**：ABD\n**考点**：多选判断\n**解析**：多选逐项排除。\n</details>'
    )
    expect(det.beforeDetails).toBe('题干内容')
    expect(parseAnswerAndExp(det.detailsBody)).toEqual({
      answerText: 'ABD',
      explanationText: '多选逐项排除。',
      unknown: false,
      kaodian: '多选判断'
    })
  })

  it('支持显式题号区间解析与 LogiQA 题干清洗', () => {
    expect(
      [...parseExplicitQuestionNumbers('资料 2（第10、11-13题共用）')].sort((a, b) => a - b)
    ).toEqual([10, 11, 12, 13])
    expect(cleanLogiqaStem('，以下？项为真')).toBe('以下哪项为真')
  })
})

describe('expansion-helpers：安全防护、去重、papers 合并与申论一致性', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tizhou-exp-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('safeResolveWithin 与 assetCopier 阻止 `..` 路径穿越越出题库根目录，缺失选项图不退化成字母', () => {
    const rootDir = join(dir, 'gwy')
    const paperDir = join(rootDir, '国考/2025')
    const assetsOutDir = join(dir, 'vault/assets')
    mkdirSync(paperDir, { recursive: true })
    writeFileSync(join(dir, 'secret.png'), Buffer.from([137, 80, 78, 71]))
    writeFileSync(join(paperDir, 'ok.png'), Buffer.from([137, 80, 78, 71]))

    expect(safeResolveWithin(rootDir, paperDir, '../../../secret.png')).toBeNull()
    expect(safeResolveWithin(rootDir, paperDir, 'ok.png')).toBe(join(paperDir, 'ok.png'))

    const copier = createAssetCopier({ dryRun: true, rootDir })
    const cleaned = copier.rewriteMarkdownImages(
      '![](../../../secret.png)\n![](ok.png)',
      paperDir,
      assetsOutDir
    )
    expect(cleaned).not.toContain('secret.png')
    expect(cleaned).toMatch(/^!\[\]\(assets\/[0-9a-f]{40}\.png\)$/)
    expect(copier.stats().blockedTraversalCount).toBe(1)

    const missingImgOpt = normalizeOptionWithAssets(
      { key: 'A', text: '![](not-found.png)' },
      paperDir,
      assetsOutDir,
      copier
    )
    expect(missingImgOpt).toEqual({ key: 'A', text: '选项 A（配图缺失）' })
  })

  it('mergePapersIntoFile 不伪造 order: 1，并自动清理与真实题号冲突的同卷合成 order: 1', () => {
    const file = join(dir, 'q.md')
    writeFileSync(
      file,
      questionMarkdown({
        id: 'xz-1',
        subject: 'xingce',
        category: '常识判断',
        tags: [],
        source: 's',
        sourceFile: 'f',
        paper: '2022年山东省考',
        questionType: 'single',
        difficulty: 2,
        stem: '题干',
        options: [{ key: 'A', text: '甲' }],
        answer: ['A'],
        explanation: '解析'
      }),
      'utf8'
    )
    const added = mergePapersIntoFile(file, [
      { paper: '2022年山东省考', order: 76 },
      { paper: '2022年山东省考', order: 1 }
    ])
    expect(added).toBeGreaterThan(0)
    const after = matter(readFileSync(file, 'utf8')).data
    expect(after.papers).toEqual([{ paper: '2022年山东省考', order: 76 }])

    expect(
      buildMergedPapersList(
        [
          { paper: '2022年山东省考', order: 1 },
          { paper: '2022年山东省考', order: 76 },
          { paper: '另一份真题第1题', order: 1 }
        ],
        []
      )
    ).toEqual([
      { paper: '2022年山东省考', order: 76 },
      { paper: '另一份真题第1题', order: 1 }
    ])
  })

  it('unescapeImportedMarkdown 清理正文 \\_ / \\~ / \\- 且不破坏行内公式、图片路径与 Markdown 删除线', () => {
    const sample =
      '“给定资料2\\~3”提到\\_\\_\\_\\_\\_\\_，结果为 \\-4，公式 $\\tilde{x}_1 + a\\_b$ 与 ![a](assets/ab_cd.png) 不变。'
    const out = unescapeImportedMarkdown(sample)
    expect(out).not.toContain('给定资料2\\~3')
    expect(out).not.toContain('\\_\\_\\_\\_\\_\\_')
    expect(out).not.toContain('结果为 \\-4')
    expect(out).toContain('给定资料2～3')
    expect(out).toContain('＿＿＿＿＿＿')
    expect(out).toContain('结果为 -4')
    expect(out).toContain('$\\tilde{x}_1 + a\\_b$')
    expect(out).toContain('assets/ab_cd.png')
  })

  it('申论修补校验题干引用一致性，禁止半边替换导致编号错位，并保留原有非空解析', () => {
    expect(hasConsistentMaterialRefs('请根据给定资料3作答', '### 材料2\n正文')).toBe(false)
    expect(
      hasConsistentMaterialRefs('请根据给定资料2-3作答', '### 材料2\n正文\n### 材料3\n正文')
    ).toBe(true)

    const repaired = computeSafeShenlunRepair({
      ex: {
        stem: '请根据给定资料2，归纳做法。',
        material: '### 材料2\n' + '城市治理经验正文。'.repeat(12),
        explanation: '【参考答案】\n原答案要点很完整，值得保留。',
        category: '单一题'
      },
      rewrittenStem: '请根据给定资料3，归纳做法。',
      rewrittenMat: '### 材料2\n' + '城市治理经验正文与扩展细节。'.repeat(18),
      rewrittenExp:
        '【参考答案】\n新增的补充示范解析内容，与原先不同且超过四十字的详尽说明。'.repeat(2),
      bestStemS: 0.78,
      bestMatS: 0.9
    })
    // 新题干引材料3但新材料只有材料2：不能只换题干不换材料或破坏编号一致
    expect(hasConsistentMaterialRefs(repaired.nextStem, repaired.nextMaterial)).toBe(true)
    expect(repaired.nextStem).toContain('给定资料2')
    expect(repaired.nextExplanation).toContain('原答案要点很完整')
    expect(repaired.nextExplanation).toContain('【补充参考解析】')
  })

  it('识别无材料残缺资料分析题，并阻止同题干不同材料的 looseNoMat 错配跨卷', () => {
    expect(
      isUnanswerableZiliaoStem(
        '',
        '资料分析',
        '下列关于我国物流行业状况的描述，与资料相符的是____。'
      )
    ).toBe(true)
    expect(
      isUnanswerableZiliaoStem(
        '',
        '资料分析',
        '2012年第一季度，与上海市签订外商直接投资合同的金额比重达5.5%以上的国家（地区）个数为：'
      )
    ).toBe(true)
    expect(
      isUnanswerableZiliaoStem(
        '',
        '资料分析',
        '2018年河北省生产总值25226.3亿元，同比增长6.6%，第一产业增加值1941.5亿元，增长3.5%，第三产业增加值11976.6亿元，增长10.3%，问2018年第二产业比重约多少？'
      )
    ).toBe(false)
    expect(
      canUseLooseNoMatMatch('2023年甲省粮食产量统计表……', '2019年乙省汽车进出口情况表……')
    ).toBe(false)
    expect(canUseLooseNoMatMatch('', '2019年乙省汽车进出口情况表……')).toBe(true)
  })

  it('loadExportedJsData 在沙箱中读取纯数据并拒绝 process / require 访问', () => {
    const okJs = join(dir, 'ok-bank.js')
    writeFileSync(okJs, 'export const openBankQuestions = [{ id: 1, stem: "测试" }];\n', 'utf8')
    const loaded = loadExportedJsData(okJs, ['openBankQuestions'])
    expect(loaded.openBankQuestions).toEqual([{ id: 1, stem: '测试' }])

    const evilJs = join(dir, 'evil.js')
    writeFileSync(evilJs, 'export const openBankQuestions = [process.env];\n', 'utf8')
    expect(() => loadExportedJsData(evilJs, ['openBankQuestions'])).toThrow()

    const ctorEscapeJs = join(dir, 'escape.js')
    writeFileSync(
      ctorEscapeJs,
      'export const openBankQuestions = [({}).constructor.constructor("return 1")()];\n',
      'utf8'
    )
    expect(() => loadExportedJsData(ctorEscapeJs, ['openBankQuestions'])).toThrow()
  })
})
