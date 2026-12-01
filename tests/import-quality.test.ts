// 导入质量模型：数字异常/表格一致性/切分完整度/结构噪声/解析清洗/质量分层
import { describe, expect, it } from 'vitest'
import {
  batchFactsMessage,
  cleanExplanation,
  collectPageFacts,
  isValidPageCount,
  isNumberStreamLine,
  quarantineNumberStreamLine,
  questionCompleteness,
  scanNumericAnomalies,
  scanTableQuality,
  stripStructuralNoise,
  stripWatermarkFragments,
  tierForArtifact,
  type ImportBatchFacts,
  type ImportQualityTier
} from '../src/main/services/import-quality'

describe('数字异常扫描', () => {
  it('坐标轴数字流被标记，正常统计数据不误报', () => {
    const lines = [
      '14000 40 27.6 38.3 30 12000 20 8.2 8.9 9.8 10000 4.9 10 8000 7.4 7.7',
      '2021年全国发电量8.5万亿千瓦时，同比增长3.4%',
      '固定数据及互联网业务实现收入2601亿元，比上年增长9.8%'
    ]
    const result = scanNumericAnomalies(lines)
    expect(result.numberStreamLines).toBe(1)
    expect(result.count).toBe(1)
    expect(result.samples[0]).toContain('数字流')
  })

  it('多小数点与全角数字产生告警', () => {
    const result = scanNumericAnomalies(['收入为3.4.5亿元', '数值０８年数据'])
    expect(result.count).toBe(2)
  })

  it('负号、小数、百分号、千分位逗号是合法数字形态，不产生告警', () => {
    const result = scanNumericAnomalies([
      '同比下降-29.5%，约为-87元',
      '2021年为1,234.5亿元，占比12.3%'
    ])
    expect(result.count).toBe(0)
  })

  it('数字流行隔离：替换为占位标记而非静默删除', () => {
    const stream = '3488 3793 4000 4350 5210 6110 7210 8310'
    expect(isNumberStreamLine(stream)).toBe(true)
    expect(quarantineNumberStreamLine(stream)).toContain('建议对照原图核对数字')
    expect(quarantineNumberStreamLine('正常解析内容')).toBe('正常解析内容')
  })
})

describe('表格结构一致性', () => {
  it('列数一致的表格置信度为 1', () => {
    const md = '| 项目 | 2021 | 2022 |\n|---|---:|---:|\n| 财产性收入 | 2090 | 3016 |'
    const result = scanTableQuality(md)
    expect(result.tables).toBe(1)
    expect(result.ragged).toBe(0)
    expect(result.confidence).toBe(1)
  })

  it('列数不一致的表格计入残缺并拉低置信度', () => {
    const md =
      '| 项目 | 2021 | 2022 |\n|---|---:|---:|\n| 财产性收入 | 2090 |\n| 转移性收入 | 8217 | 10106 |'
    const result = scanTableQuality(md)
    expect(result.tables).toBe(1)
    expect(result.ragged).toBe(1)
    expect(result.confidence).toBeLessThan(1)
  })

  it('无表格时不发布误导性置信度', () => {
    const result = scanTableQuality('普通正文，没有表格。')
    expect(result.tables).toBe(0)
    expect(result.confidence).toBeUndefined()
  })
})

describe('题目切分完整度', () => {
  it('完整题占比即置信度', () => {
    const result = questionCompleteness([
      { stem: '完整的题干内容超过八个字符', options: [{ key: 'A' }, { key: 'B' }] },
      { stem: '短', options: [] }
    ])
    expect(result.total).toBe(2)
    expect(result.complete).toBe(1)
    expect(result.confidence).toBe(0.5)
  })
})

describe('结构噪声行过滤', () => {
  it('「请回答1～5题」被过滤，题干与材料行保留', () => {
    const result = stripStructuralNoise([
      '请回答1～5题',
      '（第6-10题）',
      '1. 2021年7月份，全国发电量大约是多少亿千瓦时：',
      '一、根据所给材料回答问题。'
    ])
    expect(result.removed).toBe(2)
    expect(result.lines).toEqual([
      '1. 2021年7月份，全国发电量大约是多少亿千瓦时：',
      '一、根据所给材料回答问题。'
    ])
  })
})

describe('HTML 表格一致性（RapidDoc 还原形态）', () => {
  it('统计 HTML 表格数量并检测单元格残缺', () => {
    const md =
      '<table><tr><td>项目</td><td>2021</td></tr><tr><td>财产性收入</td><td>2090</td></tr></table>' +
      '<table><tr><td>a</td><td>b</td></tr><tr><td>c</td></tr></table>'
    const result = scanTableQuality(md)
    expect(result.tables).toBe(2)
    expect(result.ragged).toBe(1)
    expect(result.confidence).toBe(0.5)
  })

  it('带 rowspan/colspan 多级合并表头的正确表格不误报 ragged', () => {
    const complexHeaderTable =
      '<table>' +
      '<tr><td rowspan=2 colspan=1>指标</td><td rowspan=1 colspan=2>全市居民</td><td rowspan=1 colspan=2>城镇居民</td></tr>' +
      '<tr><td>绝对量</td><td>增长(%)</td><td>绝对量</td><td>增长(%)</td></tr>' +
      '<tr><td>工资性收入</td><td>18138</td><td>9.8</td><td>25396</td><td>8.7</td></tr>' +
      '</table>'
    const result = scanTableQuality(complexHeaderTable)
    expect(result.tables).toBe(1)
    expect(result.ragged).toBe(0)
    expect(result.mergedRowSuspects).toBeUndefined()
    expect(result.confidence).toBe(1)
  })

  it('检出单元格内双数值行粘连（如两市数据合并进同一行）', () => {
    const mergedRowTable =
      '<table>' +
      '<tr><td>城市</td><td>合同数</td><td>同比(%)</td><td>成交额</td></tr>' +
      '<tr><td>广州市</td><td>22843</td><td>1.42</td><td>2256.53</td></tr>' +
      '<tr><td>中山市江门市</td><td>415 350</td><td>87.78 -40.68</td><td>7.84 5.63</td></tr>' +
      '</table>'
    const result = scanTableQuality(mergedRowTable)
    expect(result.tables).toBe(1)
    expect(result.ragged).toBe(0)
    expect(result.mergedRowSuspects).toBe(1)
  })
})

describe('cleanExplanation（解析清洗阶段）', () => {
  it('行内水印只移除宣传片段，正文与数值原样保留', () => {
    const result = cleanExplanation(
      '则春节假期旅游收入占比≈9%，答案为 A 选项。公考最新资料、更新进度微信SKA674'
    )
    expect(result.cleaned).not.toContain('公考最新资料')
    expect(result.cleaned).not.toContain('微信SKA674')
    expect(result.cleaned).toContain('则春节假期旅游收入占比≈9%，答案为 A 选项。')
    expect(result.removedWatermarks.length).toBeGreaterThan(0)
  })

  it('句中的①②③保留为步骤编号，孤立圆圈标记移入审计块', () => {
    const withSteps = cleanExplanation('①先确定同比变化方向；②再比较基期和现期；③得出结论。')
    expect(withSteps.cleaned).toContain('①先确定同比变化方向')
    expect(withSteps.cleaned).not.toContain('原始图表标记')
    const isolated = cleanExplanation('解析正文一句话。\n①②\n更多解析。')
    expect(isolated.cleaned).toContain('[原始图表标记：①②]')
  })

  it('公式、百分比、金额、年份、负数原样保留', () => {
    const raw =
      '2022年收入6397 亿元，同比下降17.7%；占比33.5%，为25.30 亿。6390-5980≈410，比值1.24÷2.07，区间2017～2022 年，比为6:1，减少-29.5%。'
    const result = cleanExplanation(raw)
    for (const token of [
      '6397 亿元',
      '17.7%',
      '33.5%',
      '25.30 亿',
      '6390-5980≈410',
      '2017～2022 年',
      '1.24÷2.07',
      '6:1',
      '-29.5%'
    ]) {
      expect(result.cleaned).toContain(token)
    }
  })

  it('短行段落重建：中文行相接不加空格，步骤行保持独立', () => {
    const result = cleanExplanation(
      '定位文字材料第一段，\n2018年收入为1.3\n万亿元，则倍数约1.2。\n①先看基期；\n②再看现期。'
    )
    expect(result.cleaned).toContain('定位文字材料第一段，2018年收入为1.3万亿元，则倍数约1.2。')
    expect(result.cleaned).toContain('①先看基期；')
  })

  it('虚词结尾的断行被标记为疑似断句', () => {
    const result = cleanExplanation('定位文字材料第二段，只给出了该')
    expect(result.readabilityWarnings.some((w) => w.includes('疑似 OCR 断句'))).toBe(true)
  })

  it('解析只剩数字或符号时告警', () => {
    const result = cleanExplanation('3488 3793 4000')
    expect(result.readabilityWarnings.some((w) => w.includes('只剩数字或符号'))).toBe(true)
  })

  it('「公众号：」水印只剥账号名片段，不吞其后的正文', () => {
    const result = cleanExplanation(
      '答案为 A。公众号：超格教育。本题定位材料第二段，则甲比乙多 10%。'
    )
    expect(result.cleaned).not.toContain('公众号')
    expect(result.cleaned).not.toContain('超格教育')
    expect(result.cleaned).toContain('答案为 A。')
    expect(result.cleaned).toContain('本题定位材料第二段，则甲比乙多 10%。')
    expect(result.removedWatermarks).toContain('公众号：超格教育')
  })

  it('账号名后以空格分隔的正文保留（既有水印清除行为不变）', () => {
    const result = cleanExplanation('则春节假期旅游收入占比≈9%。公众号：超格教育 答案为 A 选项。')
    expect(result.cleaned).toBe('则春节假期旅游收入占比≈9%。 答案为 A 选项。')
  })
})

describe('stripWatermarkFragments 行内水印剥离', () => {
  it('「公众号：」被括号包裹时只剥账号名，不吞掉闭合括号后的逗号前正文', () => {
    const cleanedExpl = cleanExplanation('（公众号：花生十三）这道题考查增长率，选A。')
    expect(cleanedExpl.cleaned).not.toContain('花生十三')
    expect(cleanedExpl.cleaned).toContain('这道题考查增长率，选A。')

    const stripped = stripWatermarkFragments(['（公众号：花生十三）这道题考查增长率，选A。'])
    expect(stripped.lines[0]).not.toContain('花生十三')
    expect(stripped.lines[0]).toContain('这道题考查增长率，选A。')
  })

  it('「公众号：」后的整段正文不再被抹掉，既有宣传片段清除用例照常通过', () => {
    const result = stripWatermarkFragments([
      '答案为A。公众号：超格教育。则甲为正确选项。',
      '答案为A。公考最新资料、更新进度微信SKA674 则甲为正确选项。'
    ])
    expect(result.lines[0]).toBe('答案为A。。则甲为正确选项。')
    expect(result.lines[1]).toBe('答案为A。 则甲为正确选项。')
    expect(result.removedFragments).toBe(2)
  })
})

describe('导入质量分层 tierForArtifact', () => {
  it('普通客观题（capability 缺省）→ structured', () => {
    expect(tierForArtifact({ kind: 'question' })).toBe<ImportQualityTier>('structured')
  })

  it('申论无选项题（capability 缺省）→ structured（不以选项数判层）', () => {
    expect(tierForArtifact({ kind: 'question', capability: undefined })).toBe<ImportQualityTier>(
      'structured'
    )
  })

  it('text-supported → structured', () => {
    expect(
      tierForArtifact({ kind: 'question', capability: 'text-supported' })
    ).toBe<ImportQualityTier>('structured')
  })

  it('table-review → review-required', () => {
    expect(
      tierForArtifact({ kind: 'question', capability: 'table-review' })
    ).toBe<ImportQualityTier>('review-required')
  })

  it('graphic-review → review-required', () => {
    expect(
      tierForArtifact({ kind: 'question', capability: 'graphic-review' })
    ).toBe<ImportQualityTier>('review-required')
  })

  it('image-only-review / unsupported-auto-structure → review-required', () => {
    expect(
      tierForArtifact({ kind: 'question', capability: 'image-only-review' })
    ).toBe<ImportQualityTier>('review-required')
    expect(
      tierForArtifact({ kind: 'question', capability: 'unsupported-auto-structure' })
    ).toBe<ImportQualityTier>('review-required')
  })

  it('document → preserved-source', () => {
    expect(
      tierForArtifact({ kind: 'document', capability: 'graphic-review' })
    ).toBe<ImportQualityTier>('preserved-source')
  })
})

describe('批次质量汇总 batchFactsMessage', () => {
  const baseFacts: ImportBatchFacts = {
    fileCount: 3,
    failedFileCount: 0,
    filesWithKnownPages: 3,
    knownInputPages: 60,
    knownEmptyPages: 2,
    structuredArtifacts: 40,
    reviewRequiredArtifacts: 5,
    preservedSourceArtifacts: 2,
    skippedNoAnswer: 3,
    skippedIncomplete: 1,
    skippedMisaligned: 2,
    skippedDuplicate: 4,
    abortedBooks: 0,
    inconsistentQualityReports: 0
  }

  it('页数只来自 ocrQuality.totalPages：全部已知时显示总页数', () => {
    const message = batchFactsMessage(baseFacts)
    expect(message).toContain('输入 60 页')
    expect(message).not.toContain('已知 3/3')
  })

  it('部分文件缺页数时如实显示 X/Y 与已知总和', () => {
    const message = batchFactsMessage({ ...baseFacts, filesWithKnownPages: 2, knownInputPages: 40 })
    expect(message).toContain('已知 2/3 个文件的页数，共 40 页')
  })

  it('完全没有页数报告时显示未知', () => {
    const message = batchFactsMessage({ ...baseFacts, filesWithKnownPages: 0, knownInputPages: 0 })
    expect(message).toContain('输入页数未知，转换器未提供页数')
  })

  it('三类 skipped 计数与重复进入汇总', () => {
    const message = batchFactsMessage(baseFacts)
    expect(message).toContain('无答案 3')
    expect(message).toContain('不完整 1')
    expect(message).toContain('错位剔除 2')
    expect(message).toContain('重复 4')
  })

  it('不再出现「每页 5 题」推算与覆盖率', () => {
    const message = batchFactsMessage(baseFacts)
    expect(message).not.toMatch(/嫌疑缺题/)
    expect(message).not.toMatch(/每页/)
    expect(message).not.toMatch(/覆盖率 \d/)
  })

  it('必须声明缺题数和原图页覆盖率无法计算', () => {
    expect(batchFactsMessage(baseFacts)).toContain(
      '缺题数和原图页覆盖率无法计算：当前未建立来源页到题目/图片的完整映射'
    )
  })

  it('failed 文件文案如实展示，不统一声称「转换失败」', () => {
    const message = batchFactsMessage({ ...baseFacts, failedFileCount: 1, abortedBooks: 2 })
    // failed 状态可能是转换异常/中断/配对拦截——文案必须涵盖「或被拦截」，不猜原因
    expect(message).toContain('处理失败或被拦截文件 1 个')
    expect(message).not.toContain('转换失败')
  })

  it('abortedBooks 的错位拦截文案不在 batchFactsMessage 重复输出（只在主消息展示一次）', () => {
    // 部分成功 + 部分拦截：汇总段不出现，主消息出现（管线级测试断言次数）
    expect(batchFactsMessage({ ...baseFacts, abortedBooks: 2 })).not.toContain('套号错位被拦截')
    expect(batchFactsMessage({ ...baseFacts, abortedBooks: 0 })).not.toContain('套号错位')
  })

  it('knownEmptyPages > 0 时显示报告空白页，为 0 时不显示', () => {
    expect(batchFactsMessage({ ...baseFacts, knownEmptyPages: 2 })).toContain('报告空白页 2 页')
    expect(batchFactsMessage({ ...baseFacts, knownEmptyPages: 0 })).not.toContain('空白页')
  })

  it('转换质量数据不一致计数进入汇总文案', () => {
    expect(batchFactsMessage({ ...baseFacts, inconsistentQualityReports: 1 })).toContain(
      '转换质量数据不一致 1 个文件'
    )
  })

  it('isValidPageCount 拒绝 undefined/NaN/小数/负数，只接受非负整数', () => {
    expect(isValidPageCount(undefined)).toBe(false)
    expect(isValidPageCount(NaN)).toBe(false)
    expect(isValidPageCount(3.5)).toBe(false)
    expect(isValidPageCount(-1)).toBe(false)
    expect(isValidPageCount(0)).toBe(true)
    expect(isValidPageCount(36)).toBe(true)
  })
})

describe('collectPageFacts 页数事实边界', () => {
  it('totalPages 缺失、emptyPages=3：不计入任何页数统计', () => {
    const facts = collectPageFacts([{ ocrQuality: { emptyPages: 3 } }])
    expect(facts.filesWithKnownPages).toBe(0)
    expect(facts.knownInputPages).toBe(0)
    expect(facts.knownEmptyPages).toBe(0)
  })

  it('totalPages 为负数或小数：不计入', () => {
    expect(
      collectPageFacts([{ ocrQuality: { totalPages: -5, emptyPages: 1 } }]).knownInputPages
    ).toBe(0)
    expect(
      collectPageFacts([{ ocrQuality: { totalPages: 3.5, emptyPages: 1 } }]).filesWithKnownPages
    ).toBe(0)
  })

  it('totalPages=10、emptyPages=2：计入 2 页空白', () => {
    const facts = collectPageFacts([{ ocrQuality: { totalPages: 10, emptyPages: 2 } }])
    expect(facts.knownInputPages).toBe(10)
    expect(facts.knownEmptyPages).toBe(2)
    expect(facts.inconsistentQualityReports).toBe(0)
  })

  it('totalPages=10、emptyPages=12：不得计入 12——钳制到 10 并记不一致', () => {
    const facts = collectPageFacts([{ ocrQuality: { totalPages: 10, emptyPages: 12 } }])
    expect(facts.knownEmptyPages).toBe(10)
    expect(facts.knownEmptyPages).not.toBe(12)
    expect(facts.inconsistentQualityReports).toBe(1)
  })

  it('totalPages=0、emptyPages=0：作为有效报告处理（计入已知文件，空白为 0）', () => {
    const facts = collectPageFacts([{ ocrQuality: { totalPages: 0, emptyPages: 0 } }])
    expect(facts.filesWithKnownPages).toBe(1)
    expect(facts.knownInputPages).toBe(0)
    expect(facts.knownEmptyPages).toBe(0)
    expect(facts.inconsistentQualityReports).toBe(0)
  })
})
