// 组题抽题：资料分析一组材料带 N 道连续小题，抽题以组为原子单位
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildQuestionUnits,
  expandQuotaCategories,
  isDataAnalysisCategory,
  isLockedDataAnalysisUnit,
  isLockedReasoningGroupUnit,
  isOrphanReasoningGroupQuestion,
  isReasoningCategory,
  normalizeDataAnalysisUnits,
  normalizePracticeUnits,
  orderExamQuestionsByModule,
  StudyService,
  takeUnits
} from '../src/main/services/study'
import { DatabaseService } from '../src/main/services/database'
import { VaultService } from '../src/main/services/vault'
import { buildShenlunSheetGrid } from '../src/shared/shenlun'
import { isShenlunCategoryName, normalizeXingceModule } from '../src/shared/study-constants'
import { planItemActionLabel, planItemRoute } from '../src/shared/contracts'
import type { Question } from '../src/shared/contracts'

function question(
  id: string,
  groupId?: string,
  groupOrder?: number,
  extra: Partial<Question> = {}
): Question {
  return {
    id,
    subject: 'xingce',
    category: '资料分析',
    type: 'single',
    stem: `第${id}题题干占位文本，长度超过八个字符`,
    options: [
      { key: 'A', text: '甲' },
      { key: 'B', text: '乙' }
    ],
    answer: ['A'],
    explanation: '解析',
    difficulty: 2,
    source: '测试',
    tags: [],
    contentHash: id,
    ...(groupId ? { groupId } : {}),
    ...(groupOrder !== undefined ? { groupOrder } : {}),
    ...extra
  }
}

type RawDb = { prepare: (sql: string) => { run: (...values: unknown[]) => unknown } }

function rawDbOf(database: DatabaseService): RawDb {
  return (database as unknown as { db: RawDb }).db
}

/** 直接写入一道行测单选题（可选分组 / 材料 / 标签列），供抽题池测试造数 */
function seedQuestionRow(
  database: DatabaseService,
  row: {
    id: string
    category: string
    stem: string
    explanation?: string
    difficulty?: number
    groupId?: string
    groupOrder?: number
    material?: string
    tags?: string[]
  }
): void {
  rawDbOf(database)
    .prepare(
      `INSERT INTO questions(
        id, vault_id, subject, category, type, stem, options_json, answer_json, explanation,
        difficulty, source, group_id, group_order, material, tags_json, content_hash, indexed_at
      ) VALUES (?, ?, 'xingce', ?, 'single', ?, ?, '["A"]', ?, ?, '抽题池测试', ?, ?, ?, ?, ?, '2026-01-01')`
    )
    .run(
      row.id,
      database.getActiveVault()!.id,
      row.category,
      row.stem,
      JSON.stringify([
        { key: 'A', text: '甲' },
        { key: 'B', text: '乙' }
      ]),
      row.explanation ?? '解析',
      row.difficulty ?? 3,
      row.groupId ?? null,
      row.groupOrder ?? null,
      row.material ?? null,
      JSON.stringify(row.tags ?? []),
      `hash-${row.id}`
    )
}

describe('buildQuestionUnits', () => {
  it('同组小题聚成一个单元并按组内序号排序，散题各自成单元', () => {
    const pool = [
      question('s1'),
      question('g3', 'kbg-a', 3),
      question('g1', 'kbg-a', 1),
      question('s2'),
      question('g2', 'kbg-a', 2)
    ]
    const units = buildQuestionUnits(pool)
    expect(units).toHaveLength(3)
    const group = units.find((unit) => unit.length === 3)
    expect(group?.map((item) => item.id)).toEqual(['g1', 'g2', 'g3'])
  })

  it('不同组的成员互不合并', () => {
    const pool = [
      question('a1', 'kbg-a', 1),
      question('b1', 'kbg-b', 1),
      question('a2', 'kbg-a', 2)
    ]
    const units = buildQuestionUnits(pool)
    expect(units).toHaveLength(2)
    expect(units.map((unit) => unit.length).sort((x, y) => y - x)).toEqual([2, 1])
  })

  it('跨模块或不同材料发生 groupId 碰撞时严格拆分为独立组', () => {
    const da = [3, 1, 5, 2, 4].map((order) =>
      question(`da-${order}`, 'xz-mat-collide', order, {
        category: '资料分析',
        material: '资料分析专属图表材料'
      })
    )
    const lang = [2, 5, 1, 4, 3].map((order) =>
      question(`yy-${order}`, 'xz-mat-collide', order, {
        category: '言语理解与表达',
        material: '悬泉置遗址篇章阅读材料'
      })
    )
    const daOther = [1, 2, 3, 4, 5].map((order) =>
      question(`da2-${order}`, 'xz-mat-collide', order, {
        category: '资料分析',
        material: '另一份资料分析材料'
      })
    )
    const interleaved = [
      da[0]!,
      lang[0]!,
      da[1]!,
      lang[1]!,
      da[2]!,
      lang[2]!,
      da[3]!,
      lang[3]!,
      da[4]!,
      lang[4]!,
      ...daOther
    ]
    const units = buildQuestionUnits(interleaved)
    expect(units).toHaveLength(3)
    expect(units.map((u) => u.map((q) => q.id))).toEqual([
      ['da-1', 'da-2', 'da-3', 'da-4', 'da-5'],
      ['yy-1', 'yy-2', 'yy-3', 'yy-4', 'yy-5'],
      ['da2-1', 'da2-2', 'da2-3', 'da2-4', 'da2-5']
    ])
  })

  it('无 groupId 的纯图片短材料按 papers 卷内序号连续归组为 1→5', () => {
    const pool = [4, 2, 5, 1, 3].map((idx) =>
      question(`oej-${idx}`, undefined, undefined, {
        material: '![](assets/chart-1.png)',
        paper: '2026国考',
        papers: [{ paper: '2026国考', order: 90 + idx }]
      })
    )
    const units = buildQuestionUnits(pool)
    expect(units).toHaveLength(1)
    expect(units[0]!.map((item) => item.id)).toEqual(['oej-1', 'oej-2', 'oej-3', 'oej-4', 'oej-5'])
  })
})

describe('normalizeDataAnalysisUnits', () => {
  it('超长资料分析组截锁前 5 题；存在完整 5 题套时清除全部残题，无完整套时仅豁免 builtin-* 示例题', () => {
    const over6 = [1, 2, 3, 4, 5, 6].map((o) => question(`over-${o}`, 'g-over', o))
    const frag2 = [1, 2].map((o) => question(`frag-${o}`, 'g-frag', o))
    const nonDa = [question('yy-1', undefined, undefined, { category: '言语理解与表达' })]
    const builtinDa = [question('builtin-data-001')]

    const strictWithFullSet = normalizeDataAnalysisUnits([over6, frag2, nonDa, builtinDa], true)
    expect(strictWithFullSet).toHaveLength(2)
    expect(strictWithFullSet[0]!.map((q) => q.id)).toEqual([
      'over-1',
      'over-2',
      'over-3',
      'over-4',
      'over-5'
    ])
    expect(strictWithFullSet[1]!.map((q) => q.id)).toEqual(['yy-1'])

    const strictBuiltinFallback = normalizeDataAnalysisUnits([frag2, nonDa, builtinDa], true)
    expect(strictBuiltinFallback).toHaveLength(2)
    expect(strictBuiltinFallback[0]!.map((q) => q.id)).toEqual(['yy-1'])
    expect(strictBuiltinFallback[1]!.map((q) => q.id)).toEqual(['builtin-data-001'])

    const nonStrict = normalizeDataAnalysisUnits([over6, frag2, nonDa], false)
    expect(nonStrict).toHaveLength(3)
    expect(nonStrict[0]!).toHaveLength(5)
    expect(nonStrict[1]!).toHaveLength(2)

    const pureFragOnly = normalizeDataAnalysisUnits([frag2], true)
    expect(pureFragOnly).toHaveLength(1)
    expect(pureFragOnly[0]!).toHaveLength(2)
  })
})

describe('takeUnits', () => {
  it('整组连续收取，组内顺序保持', () => {
    const group = [1, 2, 3, 4, 5].map((order) => question(`g${order}`, 'kbg-a', order))
    const singles = [question('s1'), question('s2'), question('s3')]
    const picked = takeUnits([group, singles], 12)
    expect(picked.map((item) => item.id)).toEqual(['g1', 'g2', 'g3', 'g4', 'g5', 's1', 's2', 's3'])
  })

  it('放不下的大组先跳过，由能放下的小组回填空位', () => {
    const big = [1, 2, 3, 4, 5].map((order) => question(`b${order}`, 'kbg-b', order))
    const small = [question('s1'), question('s2')]
    const picked = takeUnits([big, small], 5)
    expect(picked.length).toBeLessThanOrEqual(5)
    const groupIds = picked.filter((item) => item.groupId === 'kbg-b')
    if (groupIds.length > 0) {
      expect(groupIds.map((item) => item.id)).toEqual(['b1', 'b2', 'b3', 'b4', 'b5'])
    }
  })

  it('锁定 5 题资料分析组在 count 不足 5 时也绝不截断为残缺题数', () => {
    const daGroup = [1, 2, 3, 4, 5].map((order) => question(`g${order}`, 'kbg-a', order))
    expect(takeUnits([daGroup], 3).map((item) => item.id)).toEqual(['g1', 'g2', 'g3', 'g4', 'g5'])

    // 混合池存在可放下的非资料分析小题时，整组跳过 5 题资料分析而不破坏其完整性
    const nonDaSingles = [1, 2, 3].map((n) => [
      question(`n${n}`, undefined, undefined, { category: '言语理解' })
    ])
    expect(takeUnits([daGroup, ...nonDaSingles], 3).map((item) => item.id)).toEqual([
      'n1',
      'n2',
      'n3'
    ])

    // 非资料分析多题单元仍支持按 count 截断
    const langGroup = [1, 2, 3, 4, 5].map((order) =>
      question(`l${order}`, 'yy-a', order, { category: '言语理解' })
    )
    expect(takeUnits([langGroup], 3).map((item) => item.id)).toEqual(['l1', 'l2', 'l3'])
  })
})

describe('StudyService.selectPractice（抽题池与筛选）', () => {
  let directory: string
  let database: DatabaseService
  let study: StudyService

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'tizhou-study-select-'))
    database = new DatabaseService(
      join(directory, 'workbench.sqlite'),
      directory,
      join(directory, 'backups')
    )
    new VaultService(database).ensureBuiltinVault()
    study = new StudyService(database, {} as never)
    // 补充带唯一关键词的种子题（内置 8 题之外，验证筛选走 listQuestionsForPool 的完整链路）
    const vaultId = database.getActiveVault()!.id
    const insert = (
      database as unknown as {
        db: { prepare: (sql: string) => { run: (...v: unknown[]) => unknown } }
      }
    ).db.prepare(
      `INSERT INTO questions(
        id, vault_id, subject, category, type, stem, options_json, answer_json, explanation,
        difficulty, source, tags_json, content_hash, indexed_at
      ) VALUES (?, ?, 'xingce', '判断推理', 'single', ?, ?, '["A"]', '解析',
        3, '本地资料/筛选', '[]', ?, '2024-01-01')`
    )
    for (let index = 1; index <= 3; index += 1) {
      insert.run(
        `filter-q-${index}`,
        vaultId,
        `第${index}题：斑马条纹筛选独一无二占位词${index}的研究题干`,
        JSON.stringify([
          { key: 'A', text: '甲' },
          { key: 'B', text: '乙' }
        ]),
        `hash-filter-${index}`
      )
    }
  })

  afterEach(() => {
    database.close()
    rmSync(directory, { recursive: true, force: true })
  })

  it('onlyWrong 只从未掌握错题中抽题', () => {
    // filter-q-1 答错（答案 A，提交 B）
    database.submitAttempt({
      questionId: 'filter-q-1',
      answer: ['B'],
      durationSeconds: 5,
      mode: 'practice'
    })
    const picked = study.selectPractice({
      mode: 'random',
      count: 50,
      feedbackMode: 'immediate',
      filter: { onlyWrong: true }
    })
    expect(picked.map((item) => item.id)).toEqual(['filter-q-1'])
  })

  it('onlyFavorite 只从收藏题中抽题', () => {
    database.setFavorite('filter-q-2', true)
    const picked = study.selectPractice({
      mode: 'random',
      count: 50,
      feedbackMode: 'immediate',
      filter: { onlyFavorite: true }
    })
    expect(picked.map((item) => item.id)).toEqual(['filter-q-2'])
  })

  it('关键词 query 命中题干（listQuestionsForPool 的 LIKE 过滤链路）', () => {
    const picked = study.selectPractice({
      mode: 'sequence',
      count: 10,
      feedbackMode: 'immediate',
      filter: { query: '独一无二占位词2' }
    })
    expect(picked.map((item) => item.id)).toEqual(['filter-q-2'])
  })

  it('全库顺序训练不受列表查询默认条数影响（池走专用查询）', () => {
    const picked = study.selectPractice({
      mode: 'sequence',
      count: 50,
      feedbackMode: 'immediate',
      filter: {}
    })
    // 内置 8 题 + 3 道筛选种子全部进入池（列表查询默认 500 不截断本规模）
    expect(picked.length).toBeGreaterThanOrEqual(11)
    expect(picked.map((item) => item.id)).toContain('filter-q-3')
  })

  it('资料分析抽题严格锁定 5 题连续：防碰撞、去残组、截超组且随机与自适应不打乱题序', () => {
    const vaultId = database.getActiveVault()!.id
    const db = (
      database as unknown as {
        db: { prepare: (sql: string) => { run: (...v: unknown[]) => unknown } }
      }
    ).db
    const insertRich = db.prepare(
      `INSERT INTO questions(
        id, vault_id, subject, category, type, stem, options_json, answer_json, explanation,
        difficulty, source, paper, group_id, group_order, material, papers_json,
        tags_json, content_hash, indexed_at
      ) VALUES (?, ?, 'xingce', ?, 'single', ?, ?, '["A"]', '解析',
        3, '真题测试', '2026国考', ?, ?, ?, ?, '["资料套题"]', ?, '2026-01-01')`
    )
    const opts = JSON.stringify([
      { key: 'A', text: '1' },
      { key: 'B', text: '2' }
    ])
    const seedRow = (
      id: string,
      category: string,
      groupId: string | null,
      groupOrder: number | null,
      material: string | null,
      paperOrder?: number
    ): void => {
      insertRich.run(
        id,
        vaultId,
        category,
        `测试题干 ${id}`,
        opts,
        groupId,
        groupOrder,
        material,
        paperOrder ? JSON.stringify([{ paper: '2026国考', order: paperOrder }]) : null,
        `hash-${id}`
      )
    }

    // 1) 与言语理解碰撞同一 group_id 的 5 题资料分析
    for (let i = 1; i <= 5; i += 1) {
      seedRow(`col-da-${i}`, '资料分析', 'xz-mat-collide', i, '材料A：基本医保统筹基金')
      seedRow(`col-yy-${i}`, '言语理解与表达', 'xz-mat-collide', i, '材料B：悬泉置遗址篇章阅读')
    }
    // 2) 超长 6 题脏组（第 6 题必须被裁剪）
    for (let i = 1; i <= 6; i += 1) {
      seedRow(`over-da-${i}`, '资料分析', 'da-over6', i, '材料C：超长脏组材料')
    }
    // 3) 无 group_id / 无 group_order 的纯图片短材料（仅靠 papers_json 保序）
    for (let i = 1; i <= 5; i += 1) {
      seedRow(`img-da-${i}`, '资料分析', null, null, '![](assets/chart-short.png)', 90 + i)
    }
    // 4) 残缺 2 题组与无材料散题（正常出题必须过滤，错题模式仍可取出）
    seedRow('frag-da-1', '资料分析', 'da-frag2', 1, '材料D：残缺2题')
    seedRow('frag-da-2', '资料分析', 'da-frag2', 2, '材料D：残缺2题')
    seedRow('single-da-1', '资料分析', null, null, null)

    const assertValidDaBlocks = (picked: Question[], expectedCount: number): void => {
      expect(picked).toHaveLength(expectedCount)
      expect(picked.every((item) => item.category === '资料分析')).toBe(true)
      for (const item of picked) {
        expect(item.id).not.toBe('over-da-6')
        expect(item.id).not.toMatch(/^frag-da-/)
        expect(item.id).not.toBe('single-da-1')
        expect(item.id).not.toMatch(/^col-yy-/)
      }
      for (let start = 0; start < picked.length; start += 5) {
        const block = picked.slice(start, start + 5)
        expect(block).toHaveLength(5)
        const mats = new Set(block.map((item) => item.material))
        expect(mats.size).toBe(1)
        const prefix = block[0]!.id.replace(/-\d+$/, '')
        expect(block.map((item) => item.id)).toEqual(
          [1, 2, 3, 4, 5].map((idx) => `${prefix}-${idx}`)
        )
      }
    }

    // 顺序训练：3 套共 15 题；若请求 7 题则锁定只返回 1 套完整 5 题，绝不凑残题
    assertValidDaBlocks(
      study.selectPractice({
        mode: 'sequence',
        count: 15,
        feedbackMode: 'immediate',
        filter: { category: '资料分析' }
      }),
      15
    )
    assertValidDaBlocks(
      study.selectPractice({
        mode: 'sequence',
        count: 7,
        feedbackMode: 'immediate',
        filter: { category: '资料分析' }
      }),
      5
    )

    // 制造一条资料分析错题记录以触发自适应加权分支，验证随机和自适应多次抽题均 5 题连续不乱序
    database.submitAttempt({
      questionId: 'frag-da-1',
      answer: ['B'],
      durationSeconds: 10,
      mode: 'practice'
    })
    for (const mode of ['random', 'adaptive'] as const) {
      for (let round = 0; round < 15; round += 1) {
        assertValidDaBlocks(
          study.selectPractice({
            mode,
            count: 15,
            feedbackMode: 'immediate',
            filter: { category: '资料分析' }
          }),
          15
        )
      }
    }

    // 全库混合训练：池内存在完整 5 题资料分析套题时，全部不足 5 题的资料分析残题（含内置单题）均被严格剔除
    const mixed = study.selectPractice({
      mode: 'sequence',
      count: 60,
      feedbackMode: 'immediate',
      filter: {}
    })
    expect(mixed.map((q) => q.id)).not.toContain('frag-da-1')
    expect(mixed.map((q) => q.id)).not.toContain('single-da-1')
    expect(mixed.map((q) => q.id)).not.toContain('builtin-data-001')
    assertValidDaBlocks(
      mixed.filter((q) => q.category === '资料分析'),
      15
    )

    // 错题专项模式下仍允许精准取出单道错题（不因未满 5 题而无法复习错题）
    const wrongPicked = study.selectPractice({
      mode: 'random',
      count: 10,
      feedbackMode: 'immediate',
      filter: { category: '资料分析', onlyWrong: true }
    })
    expect(wrongPicked.map((item) => item.id)).toEqual(['frag-da-1'])
  })

  it('二级模块无直接命中时可回退匹配父模块与标签，但资料分析不走散题标签兜底', () => {
    const vaultId = database.getActiveVault()!.id
    const db = (
      database as unknown as {
        db: { prepare: (sql: string) => { run: (...v: unknown[]) => unknown } }
      }
    ).db
    const insertTagRow = db.prepare(
      `INSERT INTO questions(
        id, vault_id, subject, category, type, stem, options_json, answer_json, explanation,
        difficulty, source, region, tags_json, content_hash, indexed_at
      ) VALUES (?, ?, 'xingce', ?, 'single', ?, ?, '["A"]', '解析',
        3, '真题测试', '国考', ?, ?, '2025-01-01')`
    )
    const opts = JSON.stringify([
      { key: 'A', text: '甲' },
      { key: 'B', text: '乙' }
    ])
    insertTagRow.run(
      'fallback-tu-1',
      vaultId,
      '判断推理',
      '国考图推1',
      opts,
      JSON.stringify(['判断推理-图形推理-数量规律', '图形推理']),
      'h-fb-1'
    )
    insertTagRow.run(
      'fallback-tu-2',
      vaultId,
      '判断推理',
      '国考图推2',
      opts,
      JSON.stringify(['判断推理-图形推理-空间重构']),
      'h-fb-2'
    )
    insertTagRow.run(
      'fallback-dy-1',
      vaultId,
      '判断推理',
      '国考定义1',
      opts,
      JSON.stringify(['判断推理-定义判断-单定义', '定义判断']),
      'h-fb-3'
    )
    insertTagRow.run(
      'fallback-da-1',
      vaultId,
      '资料分析',
      '国考资料散题1',
      opts,
      JSON.stringify(['资料分析-综合分析-综合判断', '综合分析']),
      'h-fb-4'
    )
    insertTagRow.run(
      'fallback-da-2',
      vaultId,
      '资料分析',
      '国考资料散题2',
      opts,
      JSON.stringify(['资料分析-综合分析-综合判断', '综合分析']),
      'h-fb-5'
    )

    const pickedGraph = study.selectPractice({
      mode: 'sequence',
      count: 10,
      feedbackMode: 'immediate',
      filter: { subject: 'xingce', category: '判断推理-图形推理', region: '国考' }
    })
    expect(pickedGraph.map((item) => item.id)).toEqual(['fallback-tu-1', 'fallback-tu-2'])

    const pickedDataAnalysis = study.selectPractice({
      mode: 'sequence',
      count: 10,
      feedbackMode: 'immediate',
      filter: { subject: 'xingce', category: '资料分析-综合分析', region: '国考' }
    })
    expect(pickedDataAnalysis).toEqual([])
  })

  it('行测知识卡短子类名自动匹配前缀子类目、标签与母模块兜底，避免抽空', () => {
    const vaultId = database.getActiveVault()!.id
    const db = (
      database as unknown as {
        db: { prepare: (sql: string) => { run: (...v: unknown[]) => unknown } }
      }
    ).db
    const insertRow = db.prepare(
      `INSERT INTO questions(
        id, vault_id, subject, category, type, stem, options_json, answer_json, explanation,
        difficulty, source, region, tags_json, content_hash, indexed_at
      ) VALUES (?, ?, 'xingce', ?, 'single', ?, ?, '["A"]', '解析',
        3, '真题测试', '省考', ?, ?, '2025-01-01')`
    )
    const opts = JSON.stringify([
      { key: 'A', text: '甲' },
      { key: 'B', text: '乙' }
    ])
    // 1) 库内以前缀子类名存储「判断推理-图形推理」
    insertRow.run('sub-tu-1', vaultId, '判断推理-图形推理', '前缀图推1', opts, '[]', 'h-sub-1')
    insertRow.run('sub-tu-2', vaultId, '判断推理-图形推理', '前缀图推2', opts, '[]', 'h-sub-2')
    const pickedGraph = study.selectPractice({
      mode: 'sequence',
      count: 5,
      filter: { subject: 'xingce', category: '图形推理', region: '省考' }
    })
    expect(pickedGraph.map((item) => item.id)).toEqual(['sub-tu-1', 'sub-tu-2'])

    // 2) 库内仅存母模块「言语理解与表达」，通过标签「逻辑填空」命中
    insertRow.run(
      'sub-yy-1',
      vaultId,
      '言语理解与表达',
      '标签填空1',
      opts,
      JSON.stringify(['逻辑填空']),
      'h-sub-3'
    )
    insertRow.run(
      'sub-yy-2',
      vaultId,
      '言语理解与表达',
      '其他言语1',
      opts,
      JSON.stringify(['片段阅读']),
      'h-sub-4'
    )
    const pickedFill = study.selectPractice({
      mode: 'sequence',
      count: 5,
      filter: { subject: 'xingce', category: '逻辑填空', region: '省考' }
    })
    expect(pickedFill.map((item) => item.id)).toEqual(['sub-yy-1'])

    // 3) 库内同模块下既无子类名也无对应标签，回退到该母模块兜底而不报错抽空
    const pickedFallback = study.selectPractice({
      mode: 'sequence',
      count: 5,
      filter: { subject: 'xingce', category: '类比推理', region: '省考' }
    })
    expect(pickedFallback.map((item) => item.id)).toEqual(['sub-tu-1', 'sub-tu-2'])
  })

  it('selectExamByQuotas 的模块配比同时命中库内二级前缀子类目与独立子类目，子类目配比不扩散', () => {
    const singles = [
      ['quota-tu-1', '判断推理-图形推理'],
      ['quota-tu-2', '判断推理-图形推理'],
      ['quota-luo-1', '判断推理-逻辑判断'],
      ['quota-luo-2', '判断推理-逻辑判断'],
      ['quota-alone-tu', '图形推理'],
      ['quota-alone-luo', '分析推理']
    ] as const
    for (const [id, category] of singles) {
      seedQuestionRow(database, { id, category, stem: `配比子类目题干 ${id}` })
    }
    for (let order = 1; order <= 5; order += 1) {
      seedQuestionRow(database, {
        id: `quota-yituo-${order}`,
        category: '判断推理-逻辑判断',
        stem: `一拖五第${order}问`,
        groupId: 'oe-quota-yituo',
        groupOrder: order,
        material: '某公司安排甲乙丙丁戊五人分赴五地出差的共用材料'
      })
      seedQuestionRow(database, {
        id: `quota-table-${order}`,
        category: '表格资料',
        stem: `表格资料第${order}问`,
        groupId: 'da-quota-table',
        groupOrder: order,
        material: '某市近五年社会消费品零售总额统计表'
      })
    }

    // 修复前：配比「判断推理」只精确匹配一级类目，二级前缀子类目与独立子类目一题都抽不到
    const reasoning = study.selectExamByQuotas([{ category: '判断推理', count: 20 }])
    expect(reasoning.map((item) => item.id)).toEqual(
      expect.arrayContaining(singles.map(([id]) => id))
    )
    expect(reasoning.every((item) => normalizeXingceModule(item.category) === '判断推理')).toBe(
      true
    )
    expect(
      reasoning.filter((item) => item.groupId === 'oe-quota-yituo').map((item) => item.id)
    ).toEqual(['quota-yituo-1', 'quota-yituo-2', 'quota-yituo-3', 'quota-yituo-4', 'quota-yituo-5'])

    // 题量 4：用关键词把一级类目下既有的题排除在池外，4 题全部来自子类目（修复前抽题为空）
    const four = study.selectExamByQuotas([{ category: '判断推理', count: 4 }], {
      query: '配比子类目题干'
    })
    expect(four).toHaveLength(4)
    expect(four.every((item) => singles.some(([id]) => id === item.id))).toBe(true)

    // 「资料分析」配比同样覆盖独立的「表格资料」子类目，整套 5 题按 1→5 连续
    expect(
      study.selectExamByQuotas([{ category: '资料分析', count: 5 }]).map((item) => item.id)
    ).toEqual(['quota-table-1', 'quota-table-2', 'quota-table-3', 'quota-table-4', 'quota-table-5'])

    // 配比本身是子类目时只精确命中，不扩散到整个模块
    expect(
      study
        .selectExamByQuotas([{ category: '判断推理-图形推理', count: 10 }])
        .map((item) => item.id)
        .sort()
    ).toEqual(['quota-tu-1', 'quota-tu-2'])

    // 专项练习传入父模块名称（如学习计划直达 `/practice?category=判断推理`）时也自动囊括其二级子类
    const parentPractice = study.selectPractice({
      mode: 'sequence',
      count: 20,
      feedbackMode: 'immediate',
      filter: { subject: 'xingce', category: '判断推理', query: '配比子类目题干' }
    })
    expect(parentPractice.map((item) => item.id)).toEqual(
      expect.arrayContaining(['quota-tu-1', 'quota-tu-2', 'quota-luo-1', 'quota-luo-2'])
    )
  })

  it('expandQuotaCategories：整模块配比按模块归并并入子类目，子类目配比只并入更细前缀', () => {
    const existing = [
      '判断推理',
      '判断推理-图形推理',
      '判断推理-逻辑判断-翻译推理',
      '图形推理',
      '表格资料',
      '言语理解-逻辑填空',
      '言语理解与表达-片段阅读',
      '资料分析',
      '归纳概括'
    ]
    expect(expandQuotaCategories(['判断推理'], existing)).toEqual([
      '判断推理',
      '判断推理-图形推理',
      '判断推理-逻辑判断-翻译推理',
      '图形推理'
    ])
    // 父模块别名前缀的子类目一并并入
    expect(expandQuotaCategories(['言语理解与表达', '言语理解'], existing)).toEqual([
      '言语理解与表达',
      '言语理解',
      '言语理解-逻辑填空',
      '言语理解与表达-片段阅读'
    ])
    expect(expandQuotaCategories(['资料分析'], existing)).toEqual(['资料分析', '表格资料'])
    expect(expandQuotaCategories(['判断推理-图形推理'], existing)).toEqual(['判断推理-图形推理'])
    expect(expandQuotaCategories([], existing)).toEqual([])
  })

  it('只练未做题 / 难度筛选仍启用一拖五孤题与超长污染组拦截，onlyWrong 与关键词检索仍豁免', () => {
    seedQuestionRow(database, {
      id: 'guard-orphan-1',
      category: '判断推理',
      stem: '以下哪项安排是不可能的？'
    })
    for (let order = 1; order <= 12; order += 1) {
      seedQuestionRow(database, {
        id: `guard-pol-${order}`,
        category: '判断推理',
        stem: `污染组第${order}问`,
        groupId: 'xz-guard-pol',
        groupOrder: order,
        material: '错误挂载到整卷的超长共用材料'
      })
    }
    seedQuestionRow(database, {
      id: 'guard-clean-1',
      category: '判断推理',
      stem: '翻译推理干净单题题干'
    })

    const assertGuarded = (picked: Question[]): void => {
      expect(picked.map((item) => item.id)).not.toContain('guard-orphan-1')
      expect(picked.some((item) => item.id.startsWith('guard-pol-'))).toBe(false)
      expect(picked.map((item) => item.id)).toContain('guard-clean-1')
    }
    // 修复前：onlyUnattempted / difficulty 使 strictDataAnalysis=false，两道拦截被整体关闭
    assertGuarded(
      study.selectPractice({
        mode: 'random',
        count: 100,
        feedbackMode: 'immediate',
        filter: { onlyUnattempted: true }
      })
    )
    assertGuarded(
      study.selectPractice({
        mode: 'random',
        count: 100,
        feedbackMode: 'immediate',
        filter: { difficulty: 3 }
      })
    )
    // 关键词精准检索与错题专项仍豁免拦截
    expect(
      study
        .selectPractice({
          mode: 'random',
          count: 10,
          feedbackMode: 'immediate',
          filter: { query: '不可能的' }
        })
        .map((item) => item.id)
    ).toContain('guard-orphan-1')
    database.submitAttempt({
      questionId: 'guard-orphan-1',
      answer: ['B'],
      durationSeconds: 5,
      mode: 'practice'
    })
    expect(
      study
        .selectPractice({
          mode: 'random',
          count: 100,
          feedbackMode: 'immediate',
          filter: { onlyWrong: true }
        })
        .map((item) => item.id)
    ).toContain('guard-orphan-1')
  })

  it('只练未做题：做过部分小题的一拖五 / 资料分析套题整组丢弃，完全未做的组整组按 1→5 连续抽出', () => {
    const seedGroup = (prefix: string, category: string, material: string): void => {
      for (let order = 1; order <= 5; order += 1) {
        seedQuestionRow(database, {
          id: `${prefix}-${order}`,
          category,
          stem: `${prefix} 第${order}问`,
          groupId: `oe-${prefix}`,
          groupOrder: order,
          material
        })
      }
    }
    seedGroup(
      'fresh-a',
      '判断推理-逻辑判断',
      '某超市从前到后整齐排列着 7 排货架，放置着 7 类商品的共用材料A'
    )
    seedGroup('fresh-b', '判断推理-逻辑判断', '某餐馆菜单上有 4 道菜，甲乙丙丁各点 2 道的共用材料B')
    seedGroup('fresh-c', '资料分析', '某市 2024 年工业增加值统计材料C')
    seedQuestionRow(database, {
      id: 'fresh-single-1',
      category: '判断推理-逻辑判断',
      stem: '非锁定散题题干'
    })
    for (const id of ['fresh-a-2', 'fresh-a-4', 'fresh-c-1', 'fresh-single-1']) {
      database.submitAttempt({
        questionId: id,
        answer: ['A'],
        durationSeconds: 5,
        mode: 'practice'
      })
    }
    const attempted = database.getAttemptedQuestionIds()

    for (const mode of ['sequence', 'random', 'adaptive'] as const) {
      const picked = study.selectPractice({
        mode,
        count: 100,
        feedbackMode: 'immediate',
        filter: { onlyUnattempted: true }
      })
      const ids = picked.map((item) => item.id)
      // 修复前：SQL 逐题过滤后抽出 fresh-a-1/3/5 残组与缺第 1 问的 4 题残套
      expect(ids.some((id) => id.startsWith('fresh-a-'))).toBe(false)
      expect(ids.some((id) => id.startsWith('fresh-c-'))).toBe(false)
      // 非锁定单元沿用逐题语义
      expect(ids).not.toContain('fresh-single-1')
      expect(picked.every((item) => !attempted.has(item.id))).toBe(true)
      // 完全未做的一拖五整组抽出且顺序 1→5 连续
      const start = ids.indexOf('fresh-b-1')
      expect(start).toBeGreaterThanOrEqual(0)
      expect(ids.slice(start, start + 5)).toEqual([
        'fresh-b-1',
        'fresh-b-2',
        'fresh-b-3',
        'fresh-b-4',
        'fresh-b-5'
      ])
    }
  })

  it('只练未做题的别名 / 标签回退分支同样按整组判断未做，不勾选时整组照常抽出', () => {
    for (let order = 1; order <= 5; order += 1) {
      seedQuestionRow(database, {
        id: `fallback-fresh-${order}`,
        category: '判断推理',
        stem: `标签回退一拖五第${order}问`,
        groupId: 'oe-fallback-fresh',
        groupOrder: order,
        material: '某办公室甲乙丙丁戊五人值班安排共用材料',
        tags: ['判断推理-图形推理', '图形推理']
      })
    }
    database.submitAttempt({
      questionId: 'fallback-fresh-3',
      answer: ['A'],
      durationSeconds: 5,
      mode: 'practice'
    })
    // 修复前：回退分支仍走 SQL 逐题过滤，抽出缺第 3 问的 4 题残组
    expect(
      study.selectPractice({
        mode: 'sequence',
        count: 100,
        feedbackMode: 'immediate',
        filter: { onlyUnattempted: true, category: '判断推理-图形推理' }
      })
    ).toEqual([])
    expect(
      study
        .selectPractice({
          mode: 'sequence',
          count: 100,
          feedbackMode: 'immediate',
          filter: { category: '判断推理-图形推理' }
        })
        .map((item) => item.id)
    ).toEqual([
      'fallback-fresh-1',
      'fallback-fresh-2',
      'fallback-fresh-3',
      'fallback-fresh-4',
      'fallback-fresh-5'
    ])
  })
})

describe('isShenlunCategoryName（科目推断：先排除行测模块再识别申论信号词）', () => {
  it.each<[string, boolean]>([
    // 行测细分题型含「概括」「公文」「判断」等字样，不得误判为申论
    ['主旨概括', false],
    ['公文常识', false],
    ['意图判断', false],
    ['判断推理-逻辑判断', false],
    ['资料分析', false],
    ['综合能力', false],
    // 申论题型保持申论
    ['申论概括', true],
    ['公文写作', true],
    ['提出对策', true],
    ['贯彻执行', true],
    ['归纳概括', true],
    ['申论-贯彻执行', true],
    // 空串
    ['', false],
    ['   ', false]
  ])('isShenlunCategoryName(%j) → %s', (category, expected) => {
    expect(isShenlunCategoryName(category)).toBe(expected)
  })
})

describe('isDataAnalysisCategory / isReasoningCategory 复用行测模块归一', () => {
  it.each([
    '资料分析',
    '资料分析-文字资料',
    '行测-资料分析',
    '文字资料',
    '表格资料',
    '图形资料',
    '综合资料'
  ])('资料分析类目「%s」（含独立子类目）判真', (category) => {
    expect(isDataAnalysisCategory(category)).toBe(true)
  })

  it.each([
    '',
    '言语理解',
    '判断推理',
    '逻辑判断',
    '常识判断',
    '数量关系',
    '归纳概括',
    '资料',
    '综合分析'
  ])('非资料分析类目「%s」判假', (category) => {
    expect(isDataAnalysisCategory(category)).toBe(false)
  })

  it.each([
    '判断推理',
    '判断推理-逻辑判断',
    '逻辑判断',
    '分析推理',
    '图形推理',
    '定义判断',
    '类比推理',
    '翻译推理',
    '削弱加强',
    '一拖五',
    '职测 判断推理'
  ])('判断推理类目「%s」（含独立子类目）判真', (category) => {
    expect(isReasoningCategory(category)).toBe(true)
  })

  it.each(['', '言语理解', '资料分析', '常识判断', '数量关系', '判断', '推理', '归纳概括'])(
    '非判断推理类目「%s」判假',
    (category) => {
      expect(isReasoningCategory(category)).toBe(false)
    }
  )

  it('独立子类目的材料组同样被识别为锁定单元（资料分析 5 题套 / 判断推理一拖五）', () => {
    const tableSet = [1, 2, 3, 4, 5].map((order) =>
      question(`tb-${order}`, 'da-tb', order, { category: '表格资料' })
    )
    expect(isLockedDataAnalysisUnit(tableSet)).toBe(true)
    const logicGroup = [1, 2, 3, 4, 5].map((order) =>
      question(`lg-${order}`, 'oe-lg', order, {
        category: '逻辑判断',
        material: '某超市从前到后整齐排列着 7 排货架，放置着 7 类商品。'
      })
    )
    expect(isLockedReasoningGroupUnit(logicGroup)).toBe(true)
  })
})

describe('StudyService.getDiagnosis（强弱项门槛与严格互斥）', () => {
  let directory: string
  let database: DatabaseService
  let study: StudyService

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'tizhou-study-diagnosis-'))
    database = new DatabaseService(
      join(directory, 'workbench.sqlite'),
      directory,
      join(directory, 'backups')
    )
    new VaultService(database).ensureBuiltinVault()
    study = new StudyService(database, {} as never)
  })

  afterEach(() => {
    database.close()
    rmSync(directory, { recursive: true, force: true })
  })

  /** 种入指定模块的种子题并批量作答（前 correctCount 题答对，其余答错） */
  function seedAndAnswer(category: string, count: number, correctCount: number, tag: string): void {
    const vaultId = database.getActiveVault()!.id
    const insert = (
      database as unknown as {
        db: { prepare: (sql: string) => { run: (...v: unknown[]) => unknown } }
      }
    ).db.prepare(
      `INSERT INTO questions(
        id, vault_id, subject, category, type, stem, options_json, answer_json, explanation,
        difficulty, source, tags_json, content_hash, indexed_at
      ) VALUES (?, ?, 'xingce', ?, 'single', ?, ?, '["A"]', '解析',
        2, '本地资料/诊断', '[]', ?, '2024-01-01')`
    )
    for (let index = 1; index <= count; index += 1) {
      const id = `${tag}-q-${index}`
      insert.run(
        id,
        vaultId,
        category,
        `第${index}题：${category}独有占位词${tag}${index}的题干`,
        JSON.stringify([
          { key: 'A', text: '甲' },
          { key: 'B', text: '乙' }
        ]),
        `hash-${id}`
      )
    }
    for (let index = 1; index <= count; index += 1) {
      database.submitAttempt({
        questionId: `${tag}-q-${index}`,
        answer: index <= correctCount ? ['A'] : ['B'],
        durationSeconds: 20,
        mode: 'practice'
      })
    }
  }

  it('单模块 7 题 57.1%：不进相对优势只进优先补强，建议使用直角引号', () => {
    seedAndAnswer('资料分析', 7, 4, 'da')
    const diagnosis = study.getDiagnosis()
    expect(diagnosis.strengths).toEqual([])
    expect(diagnosis.weaknesses.map((item) => item.category)).toEqual(['资料分析'])
    expect(diagnosis.weaknesses[0]?.accuracy).toBe(57.1)
    const joined = diagnosis.recommendations.join('')
    for (const quote of ['“', '”']) expect(joined).not.toContain(quote)
    expect(joined).toContain('「资料分析」')
  })

  it('优势与补强两栏严格互斥，补强按正确率升序，低样本高正确率两栏都不进', () => {
    seedAndAnswer('资料分析', 4, 4, 'zl') // 100% × 4 题 → 优势（题量降序在前）
    seedAndAnswer('常识判断', 3, 3, 'cs') // 100% × 3 题 → 优势
    seedAndAnswer('言语理解', 6, 2, 'yy') // 33.3% → 补强
    seedAndAnswer('判断推理', 6, 4, 'pd') // 66.7% → 补强
    seedAndAnswer('数量关系', 2, 2, 'sl') // 100% 但仅 2 题 → 两栏都不进
    const diagnosis = study.getDiagnosis()
    const strengthNames = diagnosis.strengths.map((item) => item.category)
    const weakNames = diagnosis.weaknesses.map((item) => item.category)
    expect(strengthNames).toEqual(['资料分析', '常识判断'])
    expect(weakNames).toEqual(['言语理解', '判断推理'])
    for (const name of strengthNames) expect(weakNames).not.toContain(name)
    expect(strengthNames).not.toContain('数量关系')
    expect(weakNames).not.toContain('数量关系')
  })

  it('边界：恰好满 3 题 70% 进入优势；正确率 80% 及以上不进补强', () => {
    seedAndAnswer('资料分析', 10, 7, 'da2') // 70.0% × 10 题 → 优势下边界
    seedAndAnswer('判断推理', 5, 4, 'pd2') // 80.0% × 5 题 → ≥3 题且 ≥70% → 优势，不进补强
    const diagnosis = study.getDiagnosis()
    // 优势按正确率降序：80% 的判断推理排在 70% 的资料分析前面
    expect(diagnosis.strengths.map((item) => item.category)).toEqual(['判断推理', '资料分析'])
    expect(diagnosis.weaknesses).toEqual([])
  })

  it('正确率 80% 但样本不足 3 题：不进优势也不进补强（避免假优势与假弱项）', () => {
    seedAndAnswer('言语理解', 2, 2, 'yy3') // 100% × 2 题 → 两栏都不进
    seedAndAnswer('资料分析', 6, 3, 'da3') // 50% × 6 题 → 补强
    const diagnosis = study.getDiagnosis()
    expect(diagnosis.strengths).toEqual([])
    expect(diagnosis.weaknesses.map((item) => item.category)).toEqual(['资料分析'])
  })

  it('previewPlan / planItemRoute：行测细分题型走行测方法与训练路由，申论题型走申论', () => {
    const plan = study.previewPlan({
      durationDays: 2,
      dailyMinutes: 30,
      focus: ['主旨概括', '公文写作']
    })
    // 修复前：「主旨概括」含「概括」被正则误判为申论，阅读与专项训练都跳到申论
    expect(
      plan.items.filter((item) => item.type === 'read_knowledge').map((item) => item.route)
    ).toEqual(['/thinking/xingce', '/thinking/shenlun'])
    expect(
      plan.items.filter((item) => item.type === 'official_practice').map((item) => item.route)
    ).toEqual([
      `/practice?mode=adaptive&count=10&category=${encodeURIComponent('主旨概括')}`,
      `/shenlun-solution?type=${encodeURIComponent('公文题')}`
    ])
    // route 字段优先；缺省时按分类推导阅读路由
    expect(planItemRoute({ ...plan.items[0]!, route: undefined })).toBe('/thinking/xingce')
    expect(planItemRoute({ ...plan.items[3]!, route: undefined })).toBe('/thinking/shenlun')
    expect(planItemRoute({ ...plan.items[0]! })).toBe('/thinking/xingce')

    // 线上无行测方法文档时，行测阅读任务回退到专项训练并切为「去训练」；申论文档仍在时保持「去阅读」
    const shenlunOnlyBuckets = {
      '/thinking/xingce': 0,
      '/thinking/shenlun': 18
    }
    expect(planItemRoute(plan.items[0]!, shenlunOnlyBuckets)).toBe(
      `/practice?mode=adaptive&count=10&category=${encodeURIComponent('主旨概括')}`
    )
    expect(planItemActionLabel(plan.items[0]!, shenlunOnlyBuckets)).toBe('去训练')
    expect(planItemRoute(plan.items[3]!, shenlunOnlyBuckets)).toBe('/thinking/shenlun')
    expect(planItemActionLabel(plan.items[3]!, shenlunOnlyBuckets)).toBe('去阅读')
  })

  it('补标错因后 getDiagnosis 能统计到该错因并生成针对性复盘建议', () => {
    const q = database.listQuestions({ subject: 'xingce' })[0]!
    database.submitAttempt({
      questionId: q.id,
      answer: ['Z'],
      durationSeconds: 30,
      mode: 'practice'
    })
    expect(study.getDiagnosis().recommendations.join('')).not.toContain('最常见错因')

    database.setWrongQuestionCause(q.id, '计算失误')
    expect(study.getDiagnosis().recommendations.join('')).toContain('最常见错因是「计算失误」')
  })
})

describe('判断推理「一拖五」防拆散、残题/污染组拦截与自定义模考按模块连排', () => {
  it('isOrphanReasoningGroupQuestion 精准识别缺失共用材料的一拖五孤题，不误伤常规判断推理题', () => {
    const orphanSnack = question('kg-235952', undefined, undefined, {
      category: '判断推理',
      stem: '（2022国考·行政执法）（单选题）如果零食类排在第 1 排，那么下列哪项中的两类商品不可能是相邻的两排？',
      explanation: '根据条件（1）与条件（3），粮油类在零食类之后间隔 2 排。'
    })
    const orphanDept = question('kg-235439', undefined, undefined, {
      category: '判断推理-逻辑判断',
      stem: '如果销售部安排在戊字楼，则以下哪项安排是不可能的？',
      explanation: '代入选项排查各个部门所在办公楼位置即可。'
    })
    expect(isOrphanReasoningGroupQuestion(orphanSnack)).toBe(true)
    expect(isOrphanReasoningGroupQuestion(orphanDept)).toBe(true)

    const withMaterial = question('oe-q109', undefined, undefined, {
      category: '判断推理-逻辑判断',
      material: '某超市从前到后整齐排列着7排货架，放置着7类商品。已知：（1）酒类在调料前。',
      stem: '如果零食类排在第 1 排，那么下列哪项中的两类商品不可能是相邻的两排？',
      explanation: '根据条件（1）与条件（3）推理。'
    })
    const standaloneLogic = question('xz-logic', undefined, undefined, {
      category: '判断推理',
      stem: '只要抢救及时并且方法得当，这头大象就不会死亡，但目前这头大象死亡了。根据以上论述，下列哪项一定为真？',
      explanation: '根据条件P→Q的否后推否前推理。'
    })
    const definitionJudge = question('kg-def', undefined, undefined, {
      category: '判断推理',
      stem: '海选，指一种不提名候选人的直接选举。下列不属于海选的是：',
      explanation: '根据条件分析定义要件。'
    })
    const analogy = question('kg-analogy', undefined, undefined, {
      category: '判断推理',
      stem: '青铜器物：商朝礼器：文化遗产',
      explanation: '分析概念间逻辑关系。'
    })
    const eventOrder = question('kg-order', undefined, undefined, {
      category: '判断推理',
      stem: '①连降大雪 ②形成雪灾 ③家园被毁 ④家园重建 ⑤奋起自救',
      explanation: '观察首句从①⑤选择。'
    })
    const graphic = question('kg-graphic', undefined, undefined, {
      category: '判断推理',
      stem: '从所给的四个选项中，选择最合适的一个填入问号处：\n![](assets/g1.png)',
      explanation: '根据条件特征观察笔画数。'
    })

    for (const q of [
      withMaterial,
      standaloneLogic,
      definitionJudge,
      analogy,
      eventOrder,
      graphic
    ]) {
      expect(isOrphanReasoningGroupQuestion(q)).toBe(false)
    }
  })

  it('isOrphanReasoningGroupQuestion 精修：豁免两词类比与翻译推理关联词、收窄行尾句号豁免、补查带 groupId 无材料的悬空题', () => {
    const reasoning = (
      id: string,
      stem: string,
      explanation = '解析',
      groupId?: string
    ): Question =>
      question(id, groupId, groupId ? 1 : undefined, {
        category: '判断推理',
        stem,
        explanation
      })

    // 1) 两词类比推理：单冒号短题干即使解析出现「根据条件」也不算孤题（修复前被判孤题）
    expect(
      isOrphanReasoningGroupQuestion(
        reasoning('an-sun', '阳光：紫外线', '根据条件关系判断，紫外线是阳光的组成成分。')
      )
    ).toBe(false)
    expect(
      isOrphanReasoningGroupQuestion(
        reasoning('an-nurse', '护士：患者', '根据条件（1）分析两者关系。')
      )
    ).toBe(false)
    // 反例：单冒号但带问句的悬空题干仍判孤题
    expect(
      isOrphanReasoningGroupQuestion(reasoning('an-dangling', '补充条件：以下哪项安排是不可能的？'))
    ).toBe(true)

    // 2) 含逻辑关联词的翻译推理自带完整命题，解析里的「根据条件」只是推理步骤（修复前被判孤题）
    expect(
      isOrphanReasoningGroupQuestion(
        reasoning(
          'tr-only',
          '只有通过笔试，才能进入面试，以下哪项可以推出？',
          '根据条件翻译：通过笔试→进入面试。'
        )
      )
    ).toBe(false)
    expect(
      isOrphanReasoningGroupQuestion(
        reasoning('tr-all', '所有大学生都是学生，以下哪项判断正确？', '根据条件逐项代入。')
      )
    ).toBe(false)
    expect(
      isOrphanReasoningGroupQuestion(
        reasoning('tr-if', '如果天下雨，那么地滑，以下哪项一定为真？', '根据条件翻译：下雨→地滑。')
      )
    ).toBe(false)
    // 反例：依托共用材料的假设提问（如果X，那么/则下列哪项）仍判孤题
    expect(
      isOrphanReasoningGroupQuestion(
        reasoning('hy-if', '如果E在周五值班，以下哪项一定为真？', '根据条件（2）排除。')
      )
    ).toBe(true)
    expect(
      isOrphanReasoningGroupQuestion(
        reasoning(
          'hy-then',
          '如果零食类排在第 1 排，那么下列哪项不可能相邻？',
          '结合条件（1）与条件（3）排除选项。'
        )
      )
    ).toBe(true)
    // 题干命中悬空特征时优先于关联词豁免
    expect(
      isOrphanReasoningGroupQuestion(
        reasoning('hy-dangling', '如果甲在周一值班，那么乙不可能排在第3天')
      )
    ).toBe(true)

    // 3) 行尾句号不再视为自足（修复前仅因含「。」被判非孤题）：悬空特征或编号条件引用都能判定
    expect(
      isOrphanReasoningGroupQuestion(
        reasoning('tp-expl', '根据材料，以下哪项可能为真。', '根据条件（2）可知A错误。')
      )
    ).toBe(true)
    expect(
      isOrphanReasoningGroupQuestion(reasoning('tp-dangling', '以下哪项安排是不可能的。'))
    ).toBe(true)
    // 以句号收尾且解析只有泛泛「根据条件」的常规推理题：题干自带全部条件，不因收窄句号豁免而被误杀
    expect(
      isOrphanReasoningGroupQuestion(
        reasoning(
          'tp-tail-only',
          '小张比小李高，小李比小王高，以下哪项判断一定为真。',
          '根据条件推出小张最高。'
        )
      )
    ).toBe(false)
    expect(
      isOrphanReasoningGroupQuestion(
        reasoning('tp-tail-weak', '根据材料，以下哪项可能为真。', '根据条件逐项代入排除。')
      )
    ).toBe(false)
    // 对照：同一题干不带行尾句号时沿用既有判定（解析引用共用条件即判孤题）
    expect(
      isOrphanReasoningGroupQuestion(
        reasoning('tp-no-tail', '根据材料，以下哪项可能为真', '根据条件逐项代入排除。')
      )
    ).toBe(true)
    // 反例：行中句号（题干自带背景）仍自足，行尾有没有句号结果一致
    expect(
      isOrphanReasoningGroupQuestion(
        reasoning(
          'tp-inner',
          '小张比小李高，小李比小王高。以下哪项判断一定为真？',
          '根据条件推出小张最高。'
        )
      )
    ).toBe(false)
    expect(
      isOrphanReasoningGroupQuestion(
        reasoning(
          'tp-inner-end',
          '小张比小李高，小李比小王高。以下哪项判断一定为真。',
          '根据条件推出小张最高。'
        )
      )
    ).toBe(false)

    // 4) 带 groupId 但缺 material（同组其余小题未入池）：修复前只要有 groupId 就直接判非孤题
    expect(
      isOrphanReasoningGroupQuestion(
        reasoning('gid-dangling', '以下哪项安排是不可能的？', '解析', 'oe-gid-a')
      )
    ).toBe(true)
    // 带 groupId 且缺 material 时：解析含编号条件引用（「条件（1）」/「条件（2）」）同样判为孤题
    expect(
      isOrphanReasoningGroupQuestion(
        reasoning(
          'gid-expl-only',
          '根据材料，以下哪项可能为真。',
          '根据条件（2）可知B正确。',
          'oe-gid-c'
        )
      )
    ).toBe(true)
    expect(
      isOrphanReasoningGroupQuestion(
        reasoning('gid-generic-expl', '以下哪项一定为真？', '结合条件（1）得出。', 'oe-gid-e')
      )
    ).toBe(true)
    // 仅泛泛写「根据条件」而无编号条件引用且题干不悬空时仍判非孤题
    expect(
      isOrphanReasoningGroupQuestion(
        reasoning(
          'gid-weak-expl',
          '根据材料，以下哪项可能为真。',
          '根据条件逐项代入排除。',
          'oe-gid-f'
        )
      )
    ).toBe(false)
    expect(
      isOrphanReasoningGroupQuestion(
        reasoning(
          'gid-clean',
          '海选，指一种不提名候选人的直接选举。下列不属于海选的是：',
          '根据条件分析定义要件。',
          'oe-gid-b'
        )
      )
    ).toBe(false)
    // 带 groupId 且有 material 的组员始终非孤题
    expect(
      isOrphanReasoningGroupQuestion(
        question('gid-mat', 'oe-gid-d', 1, {
          category: '判断推理',
          stem: '以下哪项安排是不可能的？',
          material: '某办公室甲乙丙丁戊五人值班安排共用材料'
        })
      )
    ).toBe(false)
  })

  it('判断推理一拖五与一拖二锁定整组，在 count 不足或边界处绝不拆散截断且保持 1→5 顺序', () => {
    const group5 = [1, 2, 3, 4, 5].map((order) =>
      question(`pd5-${order}`, 'oe-logic-5', order, {
        category: '判断推理-逻辑判断',
        material: '某超市从前到后整齐排列着7排货架，已知（1）…'
      })
    )
    const group2 = [1, 2].map((order) =>
      question(`pd2-${order}`, 'oe-logic-2', order, {
        category: '判断推理',
        material: '某餐馆菜单上有4道菜，甲乙丙丁各点2道，已知（1）…'
      })
    )
    expect(isLockedReasoningGroupUnit(group5)).toBe(true)
    expect(isLockedReasoningGroupUnit(group2)).toBe(true)

    const singles = [1, 2, 3].map((n) => [
      question(`yy-${n}`, undefined, undefined, { category: '言语理解与表达' })
    ])

    // count=3 遇到混合池中的 5 题一拖五时跳过整组，使用后续单题填满而不截断
    expect(takeUnits([group5, ...singles], 3).map((q) => q.id)).toEqual(['yy-1', 'yy-2', 'yy-3'])
    // 若仅有 5 题一拖五组且 count=3，宁可完整交付 5 题也不拆成残组
    expect(takeUnits([group5], 3).map((q) => q.id)).toEqual([
      'pd5-1',
      'pd5-2',
      'pd5-3',
      'pd5-4',
      'pd5-5'
    ])
    // 2 题一拖二在边界位置也不被劈成 1 题
    expect(takeUnits([singles[0]!, singles[1]!, group2, singles[2]!], 3).map((q) => q.id)).toEqual([
      'yy-1',
      'yy-2',
      'yy-3'
    ])
  })

  it('normalizePracticeUnits 在严格模式过滤孤题与串污染超大非资料分析组，非严格模式保留', () => {
    const orphanUnit = [
      question('orphan-1', undefined, undefined, {
        category: '判断推理',
        stem: '如果零食类排在第 1 排，下列哪项不可能相邻？',
        explanation: '结合条件（1）与条件（3）排除选项。'
      })
    ]
    const pollutedUnit = Array.from({ length: 12 }, (_, idx) =>
      question(`pol-${idx + 1}`, 'xz-mat-polluted', idx + 1, {
        category: '判断推理',
        material: '错误挂载到整卷 35 题的超市货架材料'
      })
    )
    const cleanGroup = [1, 2, 3, 4, 5].map((order) =>
      question(`clean-${order}`, 'oe-logic-clean', order, {
        category: '判断推理-逻辑判断',
        material: '独立干净的一拖五共享材料'
      })
    )

    const strict = normalizePracticeUnits([orphanUnit, pollutedUnit, cleanGroup], true)
    expect(strict).toHaveLength(1)
    expect(strict[0]!.map((q) => q.id)).toEqual([
      'clean-1',
      'clean-2',
      'clean-3',
      'clean-4',
      'clean-5'
    ])

    const relaxed = normalizePracticeUnits([orphanUnit, pollutedUnit, cleanGroup], false)
    expect(relaxed).toHaveLength(3)

    // 全池只剩孤题或污染组时兜底保留，避免返回空池
    expect(normalizePracticeUnits([orphanUnit], true)).toHaveLength(1)
    expect(normalizePracticeUnits([pollutedUnit], true)).toHaveLength(1)
  })

  it('normalizePracticeUnits 第三参 groupGuard 显式控制两道拦截，资料分析整组严格度仍只看 strict', () => {
    const orphanUnit = [
      question('opt-orphan', undefined, undefined, {
        category: '判断推理',
        stem: '以下哪项安排是不可能的？'
      })
    ]
    const pollutedUnit = Array.from({ length: 7 }, (_, idx) =>
      question(`opt-pol-${idx + 1}`, 'xz-opt-pol', idx + 1, {
        category: '判断推理',
        material: '串污染共用材料'
      })
    )
    const cleanGroup = [1, 2, 3].map((order) =>
      question(`opt-clean-${order}`, 'oe-opt-clean', order, {
        category: '判断推理-逻辑判断',
        material: '干净一拖五共用材料'
      })
    )
    const fragDataAnalysis = [1, 2].map((order) =>
      question(`opt-frag-${order}`, 'da-opt-frag', order)
    )
    const idsOf = (units: Question[][]): string[][] => units.map((unit) => unit.map((q) => q.id))

    // 两参调用语义不变：strict 同时决定资料分析严格度与两道拦截
    expect(
      normalizePracticeUnits([fragDataAnalysis, orphanUnit, pollutedUnit, cleanGroup], true)
    ).toEqual([cleanGroup])
    expect(
      normalizePracticeUnits([fragDataAnalysis, orphanUnit, pollutedUnit, cleanGroup], false)
    ).toHaveLength(4)
    expect(
      normalizePracticeUnits([fragDataAnalysis, orphanUnit, pollutedUnit, cleanGroup])
    ).toHaveLength(1)

    // strict + 关闭拦截：仍按严格模式去掉资料分析残组，但孤题与污染组放行
    expect(
      idsOf(
        normalizePracticeUnits([fragDataAnalysis, orphanUnit, pollutedUnit, cleanGroup], true, {
          groupGuard: false
        })
      )
    ).toEqual([['opt-orphan'], pollutedUnit.map((q) => q.id), cleanGroup.map((q) => q.id)])
    // 非严格 + 开启拦截：资料分析残组保留，孤题与污染组被拦截
    expect(
      idsOf(
        normalizePracticeUnits([fragDataAnalysis, orphanUnit, pollutedUnit, cleanGroup], false, {
          groupGuard: true
        })
      )
    ).toEqual([fragDataAnalysis.map((q) => q.id), cleanGroup.map((q) => q.id)])
  })

  it('orderExamQuestionsByModule 按行测五大模块顺序重排并保持材料组内 1→5 连续', () => {
    const mixed = [
      question('pd-5', 'oe-logic-a', 5, {
        category: '判断推理-逻辑判断',
        material: '一拖五共用材料'
      }),
      question('da-3', 'da-grp-a', 3, {
        category: '资料分析',
        material: '资料分析材料A'
      }),
      question('cs-1', undefined, undefined, { category: '常识判断' }),
      question('pd-1', 'oe-logic-a', 1, {
        category: '判断推理-逻辑判断',
        material: '一拖五共用材料'
      }),
      question('yy-1', undefined, undefined, { category: '言语理解与表达' }),
      question('pd-3', 'oe-logic-a', 3, {
        category: '判断推理-逻辑判断',
        material: '一拖五共用材料'
      }),
      question('da-1', 'da-grp-a', 1, {
        category: '资料分析',
        material: '资料分析材料A'
      }),
      question('sl-1', undefined, undefined, { category: '数量关系' }),
      question('pd-2', 'oe-logic-a', 2, {
        category: '判断推理-逻辑判断',
        material: '一拖五共用材料'
      }),
      question('da-2', 'da-grp-a', 2, {
        category: '资料分析',
        material: '资料分析材料A'
      }),
      question('pd-4', 'oe-logic-a', 4, {
        category: '判断推理-逻辑判断',
        material: '一拖五共用材料'
      })
    ]

    const ordered = orderExamQuestionsByModule(mixed)
    expect(ordered.map((q) => q.id)).toEqual([
      'cs-1',
      'yy-1',
      'sl-1',
      'pd-1',
      'pd-2',
      'pd-3',
      'pd-4',
      'pd-5',
      'da-1',
      'da-2',
      'da-3'
    ])
  })
})

describe('StudyService.evaluateConstructed（评估与落盘保留段首全角空格）', () => {
  let directory: string
  let database: DatabaseService
  let study: StudyService

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'tizhou-study-evaluate-'))
    database = new DatabaseService(
      join(directory, 'workbench.sqlite'),
      directory,
      join(directory, 'backups')
    )
    new VaultService(database).ensureBuiltinVault()
    // 未配置 API Key：evaluateConstructed 走本地规则评分，不依赖网络
    study = new StudyService(database, {
      getConfig: () => ({ provider: 'openai', hasApiKey: false })
    } as never)
  })

  afterEach(() => {
    database.close()
    rmSync(directory, { recursive: true, force: true })
  })

  it('作答以全角空格空两格开头时，落盘 content 保留前导全角空格且 sheetCellCount 与答题卡占格一致', async () => {
    const body =
      '坚持以人民为中心的发展思想，持续保障和改善民生，让发展成果更多更公平地惠及全体人民，不断增强人民群众的获得感、幸福感、安全感。'
    const content = `\u3000\u3000${body}`
    const evaluation = await study.evaluateConstructed({
      promptId: 'p-fullwidth-indent',
      title: '申论归纳概括',
      content
    })

    // 落盘内容原样保留段首空两格，历史记录「载入修改」不会丢失
    const records = database.listConstructedAttempts({ promptId: 'p-fullwidth-indent' })
    expect(records).toHaveLength(1)
    expect(records[0]?.content.startsWith('\u3000\u3000')).toBe(true)
    expect(records[0]?.content).toBe(content)

    // 占格数 = 用原始 content 调方格排版函数的末格号（与前端答题卡「占 N 格」同口径）
    const expectedCells = buildShenlunSheetGrid(content, null, content.length).lastFilledCellNumber
    expect(evaluation.rubricMeta?.sheetCellCount).toBe(expectedCells)
    // 修复前 .trim() 吞掉空两格后按正文排版，占格数与保留空两格时不同
    const bodyCells = buildShenlunSheetGrid(body, null, body.length).lastFilledCellNumber
    expect(bodyCells).not.toBe(expectedCells)

    // 字数统计口径不变：全角空格不计入字数
    expect(evaluation.rubricMeta?.wordCount).toBe(body.length)

    // 不跨行的短正文：段首空两格实打实多占 2 格
    const shortBody = '坚持人民至上，增进民生福祉，推动共同富裕。'
    const shortEvaluation = await study.evaluateConstructed({
      promptId: 'p-fullwidth-indent-short',
      title: '申论归纳概括',
      content: `\u3000\u3000${shortBody}`
    })
    expect(shortEvaluation.rubricMeta?.sheetCellCount).toBe(shortBody.length + 2)
    expect(
      database.listConstructedAttempts({ promptId: 'p-fullwidth-indent-short' })[0]?.content
    ).toBe(`\u3000\u3000${shortBody}`)
  })

  it('仍会去除首尾 ASCII 空白与换行，并按去空白后的长度做非空校验', async () => {
    const body =
      '坚持以人民为中心的发展思想，持续保障和改善民生，让发展成果更多更公平地惠及全体人民，不断增强人民群众的获得感。'
    const evaluation = await study.evaluateConstructed({
      promptId: 'p-edge-ascii',
      title: '申论归纳概括',
      content: `\n  \t\u3000\u3000${body}  \n`
    })
    const records = database.listConstructedAttempts({ promptId: 'p-edge-ascii' })
    expect(records[0]?.content).toBe(`\u3000\u3000${body}`)
    expect(evaluation.rubricMeta?.sheetCellCount).toBe(
      buildShenlunSheetGrid(`\u3000\u3000${body}`, null, body.length + 2).lastFilledCellNumber
    )

    // 全角空格不计入字数：空两格 + 不足 20 字的正文仍判为过短
    await expect(
      study.evaluateConstructed({
        promptId: 'p-too-short',
        title: '申论归纳概括',
        content: '\u3000\u3000内容过短的作答'
      })
    ).rejects.toThrow('作答内容过短')
    expect(database.listConstructedAttempts({ promptId: 'p-too-short' })).toHaveLength(0)
  })
})
