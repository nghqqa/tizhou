import { mkdtempSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DatabaseService } from '../src/main/services/database'
import { VaultService } from '../src/main/services/vault'
import { directQuestionMarkdown } from '../src/main/services/question-import'

const QUESTION = `---
kind: question
subject: xingce
category: 判断推理
type: single
answer: A
difficulty: 2
tags: [逻辑]
---
# 条件推理

所有甲都是乙，小王不是乙。一定可以推出什么？

A. 小王不是甲
B. 小王是甲

## 解析

根据逆否命题，小王不是甲。
`

describe('VaultService', () => {
  let directory: string
  let vaultDirectory: string
  let database: DatabaseService
  let vaults: VaultService

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'tizhou-vault-'))
    vaultDirectory = join(directory, 'vault')
    mkdirSync(vaultDirectory)
    database = new DatabaseService(
      join(directory, 'workbench.sqlite'),
      directory,
      join(directory, 'backups')
    )
    vaults = new VaultService(database)
  })

  afterEach(() => {
    vaults.stopWatching()
    database.close()
    rmSync(directory, { recursive: true, force: true })
  })

  it('indexes generic Markdown questions and knowledge documents', () => {
    writeFileSync(join(vaultDirectory, 'question.md'), QUESTION, 'utf8')
    writeFileSync(
      join(vaultDirectory, 'method.md'),
      '---\nkind: method\nsubject: xingce\ntags: [复盘]\n---\n# 检查步骤\n\n先检查题干限定词。',
      'utf8'
    )
    const result = vaults.connect(vaultDirectory)
    expect(result.vault.questionCount).toBe(1)
    expect(result.vault.documentCount).toBe(1)
    expect(database.listQuestions()[0]?.answer).toEqual(['A'])
    expect(database.listDocuments({ kind: 'method' })[0]?.title).toBe('检查步骤')
  })

  it('does not misclassify explicit method documents containing Q/A option-like lines as questions', () => {
    writeFileSync(
      join(vaultDirectory, 'beikao-qa.md'),
      [
        '---',
        'id: "sl-doc-beikao-qa"',
        'kind: "method"',
        'subject: "shenlun"',
        'title: "申论备考问答"',
        'tags: ["申论方法"]',
        '---',
        '# 申论备考问答',
        '',
        'Q：申论范文需要背诵全文吗？',
        'A：不建议背全文。背框架、背金句、背素材即可。',
        'A. 也可以按主题整理高频金句。'
      ].join('\n'),
      'utf8'
    )
    const result = vaults.connect(vaultDirectory)
    expect(result.vault.questionCount).toBe(0)
    expect(result.vault.documentCount).toBe(1)
    expect(result.skipped).toBe(0)
    expect(result.warnings).toEqual([])
    const doc = database.listDocuments({ subject: 'shenlun', kind: 'method' })[0]
    expect(doc?.title).toBe('申论备考问答')
    expect(doc?.content).toContain('A：不建议背全文')
  })

  it('keeps generated question IDs stable after a file rename', () => {
    const firstPath = join(vaultDirectory, 'first.md')
    const secondPath = join(vaultDirectory, 'renamed.md')
    writeFileSync(firstPath, QUESTION, 'utf8')
    vaults.connect(vaultDirectory)
    const firstId = database.listQuestions()[0]?.id
    renameSync(firstPath, secondPath)
    const result = vaults.connect(vaultDirectory)
    expect(database.listQuestions()[0]?.id).toBe(firstId)
    expect(result.added).toBe(0)
    expect(result.removed).toBe(0)
  })

  it('indexes generated shenlun essays with empty answers and material passthrough', () => {
    const essay = directQuestionMarkdown({
      id: 'kb-etest0000000000000001',
      set: 1,
      num: 1,
      subject: 'shenlun',
      category: '归纳概括',
      tags: ['申论'],
      sourceFile: '申论题本.md',
      year: 2023,
      paper: '山东B卷',
      questionType: 'essay',
      difficulty: 3,
      stem: '根据“给定资料2”，归纳W市经开区依托社区基金提升基层社会治理水平的经验做法。\n要求：全面，准确，有条理，不超过300字。',
      options: [],
      answer: [],
      explanation: '暂无参考答案；可在「申论作答」页配合 AI 批改练习。',
      material:
        '资料2\nW市经济技术开发区在实践中探索设立社区基金，吸纳驻区单位、企业园区、社会组织、居民群众中的红色力量参与筹建，累计募捐资金达到130余万元。'
    })
    writeFileSync(join(vaultDirectory, 'essay.md'), essay, 'utf8')

    const result = vaults.connect(vaultDirectory)
    expect(result.vault.questionCount).toBe(1)
    expect(result.skipped).toBe(0)
    const stored = database.listQuestions({ subject: 'shenlun' })[0]!
    expect(stored.type).toBe('essay')
    expect(stored.answer).toEqual([])
    expect(stored.material).toContain('社区基金')
    expect(stored.paper).toBe('山东B卷')
    expect(stored.year).toBe(2023)
    expect(stored.category).toBe('归纳概括')
  })

  it('reports malformed files without blocking valid content', () => {
    writeFileSync(join(vaultDirectory, 'valid.md'), QUESTION, 'utf8')
    writeFileSync(
      join(vaultDirectory, 'invalid.md'),
      '---\nkind: question\n---\n# 没有答案的题',
      'utf8'
    )
    const result = vaults.connect(vaultDirectory)
    expect(result.vault.questionCount).toBe(1)
    expect(result.skipped).toBe(1)
    expect(result.warnings[0]).toMatch(/缺少(?:题干|答案)/)
  })

  it('indexes paper facets and only reads whitelisted assets inside the active vault', () => {
    const enriched = QUESTION.replace(
      'difficulty: 2',
      'difficulty: 2\nyear: 2025\nregion: 上海\npaper: 2025 上海测试卷\ncontentVersion: v2'
    )
    writeFileSync(join(vaultDirectory, 'question.md'), enriched, 'utf8')
    writeFileSync(
      join(vaultDirectory, 'image.png'),
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64'
      )
    )
    writeFileSync(join(directory, 'outside.png'), Buffer.from('outside'))
    vaults.connect(vaultDirectory)
    const question = database.listQuestions()[0]!

    expect(question.region).toBe('上海')
    expect(question.paper).toBe('2025 上海测试卷')
    expect(question.contentVersion).toBe('v2')
    expect(database.getQuestionFacets('xingce')).toEqual({
      years: [2025],
      regions: ['上海'],
      regionCounts: [{ region: '上海', count: 1 }],
      papers: ['2025 上海测试卷']
    })
    expect(vaults.readAssetDataUrl(question.filePath!, 'image.png')).toMatch(
      /^data:image\/png;base64,/
    )
    expect(() => vaults.readAssetDataUrl(question.filePath!, '../outside.png')).toThrow(
      /超出当前知识库/
    )
  })

  it('isolates identical declared IDs across different vaults', () => {
    const firstVault = join(directory, 'first-vault')
    const secondVault = join(directory, 'second-vault')
    mkdirSync(firstVault)
    mkdirSync(secondVault)
    const declared = QUESTION.replace('kind: question', 'id: shared-id\nkind: question')
    writeFileSync(join(firstVault, 'question.md'), declared, 'utf8')
    writeFileSync(join(secondVault, 'question.md'), declared, 'utf8')

    const first = vaults.connect(firstVault)
    const firstQuestion = database.listQuestions()[0]!
    database.setFavorite(firstQuestion.id, true)
    const second = vaults.connect(secondVault)
    const secondQuestion = database.listQuestions()[0]!

    expect(secondQuestion.id).not.toBe(firstQuestion.id)
    expect(secondQuestion.id).toContain(second.vault.id)
    database.switchVault(first.vault.id)
    expect(database.listQuestions({ onlyFavorite: true })[0]?.id).toBe(firstQuestion.id)
  })

  it('infers region from papers and sourceFile when frontmatter omits region and paper', () => {
    const mdFromPapers = [
      '---',
      'id: "oe-paper_saduck_19382_q81"',
      'subject: "xingce"',
      'category: "判断推理-图形推理"',
      'tags: ["判断推理","图形推理","2025年国家公务员录用考试《行测》（地市级）"]',
      'source: "本地资料/OpenExam"',
      'year: 2025',
      'kind: "question"',
      'questionType: "single"',
      'difficulty: 2',
      'options: [{"key":"A","text":"A"},{"key":"B","text":"B"}]',
      'answer: ["A"]',
      'papers: [{"paper":"2025年国家公务员录用考试《行测》（地市级）","order":81}]',
      '---',
      '# 题目',
      '图形题干占位'
    ].join('\n')
    const mdFromSourceFile = [
      '---',
      'id: "oe-paper_saduck_19383_q82"',
      'subject: "xingce"',
      'category: "判断推理-图形推理"',
      'source: "本地资料/OpenExam"',
      'sourceFile: "2024年国家公务员录用考试《行测》（副省级）"',
      'year: 2024',
      'kind: "question"',
      'questionType: "single"',
      'difficulty: 2',
      'options: [{"key":"A","text":"A"},{"key":"B","text":"B"}]',
      'answer: ["B"]',
      '---',
      '# 题目',
      '来源文件图推题干占位'
    ].join('\n')
    writeFileSync(join(vaultDirectory, 'q-papers.md'), mdFromPapers, 'utf8')
    writeFileSync(join(vaultDirectory, 'q-sourcefile.md'), mdFromSourceFile, 'utf8')
    const result = vaults.connect(vaultDirectory)
    expect(result.vault.questionCount).toBe(2)
    const questions = database.listQuestions()
    expect(questions.every((item) => item.region === '国考')).toBe(true)
  })
})

describe('图形题选项（图片选项）', () => {
  let directory: string
  let vaultDirectory: string
  let database: DatabaseService
  let vaults: VaultService

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'tizhou-vault-graphic-'))
    vaultDirectory = join(directory, 'vault')
    mkdirSync(vaultDirectory)
    database = new DatabaseService(
      join(directory, 'workbench.sqlite'),
      directory,
      join(directory, 'backups')
    )
    vaults = new VaultService(database)
  })

  afterEach(() => {
    vaults.stopWatching()
    database.close()
    rmSync(directory, { recursive: true, force: true })
  })

  it('text 为空但 image 存在的选项入库时不丢失', () => {
    const md = directQuestionMarkdown({
      id: 'kb-gtest0000000000001',
      set: 1,
      num: 1,
      subject: 'xingce',
      category: '图形推理',
      tags: ['图形推理'],
      sourceFile: '图推.pdf',
      questionType: 'single',
      difficulty: 3,
      stem: '从所给的四个选项中，选择最合适的一个填入问号处：\n![](images/stem.png)',
      options: [
        { key: 'A', text: '', image: 'images/a.png' },
        { key: 'B', text: '见图', image: 'images/b.png' },
        { key: 'C', text: '普通文本选项' }
      ],
      answer: ['A'],
      explanation: '图形规律解析。'
    })
    writeFileSync(join(vaultDirectory, 'graphic.md'), md, 'utf8')
    const result = vaults.connect(vaultDirectory)
    expect(result.vault.questionCount).toBe(1)
    const question = database.listQuestions()[0]!
    expect(question.options[0]).toEqual({ key: 'A', text: '', image: 'images/a.png' })
    expect(question.options[1]).toEqual({ key: 'B', text: '见图', image: 'images/b.png' })
    expect(question.options[2]).toEqual({ key: 'C', text: '普通文本选项' })
    expect(question.stem).toContain('images/stem.png')
  })

  it('增量索引：内容未变的题目文件复用库中记录，知识文档不计入复用', () => {
    for (let index = 0; index < 5; index += 1)
      writeFileSync(
        join(vaultDirectory, `q${index}.md`),
        QUESTION.replace('小王不是乙', `小王${index}不是乙`),
        'utf8'
      )
    writeFileSync(
      join(vaultDirectory, 'method.md'),
      '---\nkind: method\nsubject: xingce\ntags: [复盘]\n---\n# 检查步骤\n\n先检查题干限定词。',
      'utf8'
    )
    const first = vaults.connect(vaultDirectory)
    expect(first.reused).toBe(0)
    expect(first.added).toBe(5)
    const second = vaults.connect(vaultDirectory)
    expect(second.reused).toBe(5)
    expect(second.added).toBe(0)
    expect(second.updated).toBe(0)
    expect(second.removed).toBe(0)
    expect(second.vault.questionCount).toBe(5)
    expect(second.vault.documentCount).toBe(1)
  })

  it('增量索引：只有改动的文件被重新解析，其余复用', () => {
    const paths = [0, 1, 2].map((index) => join(vaultDirectory, `q${index}.md`))
    paths.forEach((path, index) =>
      writeFileSync(path, QUESTION.replace('小王不是乙', `小王${index}不是乙`), 'utf8')
    )
    vaults.connect(vaultDirectory)
    writeFileSync(
      paths[1]!,
      QUESTION.replace('小王不是乙', '小王1不是乙').replace('根据逆否命题', '根据逆否命题（修订）'),
      'utf8'
    )
    const result = vaults.connect(vaultDirectory)
    expect(result.reused).toBe(2)
    expect(result.updated).toBe(1)
    expect(result.added).toBe(0)
    const revised = database.listQuestions().find((item) => item.stem.includes('小王1'))
    expect(revised?.explanation).toContain('修订')
  })

  it('增量索引：移动的文件重新解析并更新路径，删除的文件记录被移除', () => {
    const first = join(vaultDirectory, 'a.md')
    const second = join(vaultDirectory, 'b.md')
    writeFileSync(first, QUESTION, 'utf8')
    writeFileSync(second, QUESTION.replace('小王不是乙', '小李不是乙'), 'utf8')
    vaults.connect(vaultDirectory)
    const moved = join(vaultDirectory, 'moved.md')
    renameSync(first, moved)
    rmSync(second)
    const result = vaults.connect(vaultDirectory)
    expect(result.removed).toBe(1)
    expect(result.added).toBe(0)
    expect(result.reused).toBe(0)
    const remaining = database.listQuestions()
    expect(remaining).toHaveLength(1)
    expect(remaining[0]?.filePath?.endsWith('moved.md')).toBe(true)
  })

  it('磁盘监听：活动库目录新增题目文件后自动增量重索引', async () => {
    writeFileSync(join(vaultDirectory, 'seed.md'), QUESTION, 'utf8')
    const connected = vaults.connect(vaultDirectory)
    database.switchVault(connected.vault.id)
    vaults.startWatching(150)
    await new Promise((resolve) => setTimeout(resolve, 100))
    writeFileSync(
      join(vaultDirectory, 'late.md'),
      QUESTION.replace('小王不是乙', '小赵不是乙'),
      'utf8'
    )
    const deadline = Date.now() + 8000
    while (Date.now() < deadline && database.listQuestions().length < 2)
      await new Promise((resolve) => setTimeout(resolve, 100))
    expect(database.listQuestions()).toHaveLength(2)
    expect(vaults.lastAutoIndex?.added).toBe(1)
    expect(vaults.lastAutoIndex?.reused).toBe(1)
  }, 15_000)

  it('超过 32 层嵌套目录只发出跳过警告而不中止合法知识库索引', () => {
    writeFileSync(join(vaultDirectory, 'root-q.md'), QUESTION, 'utf8')
    let nested = vaultDirectory
    for (let depth = 0; depth < 34; depth += 1) {
      nested = join(nested, `d${depth}`)
      mkdirSync(nested, { recursive: true })
    }
    writeFileSync(join(nested, 'too-deep.md'), QUESTION.replace('小王不是乙', '超深题目'), 'utf8')
    const result = vaults.connect(vaultDirectory)
    expect(result.vault.questionCount).toBe(1)
    expect(result.warnings.some((warning) => warning.includes('目录嵌套超过'))).toBe(true)
  })
})

// 题库根目录的上级目录带省份名：`<临时目录>/江苏资料/题库`
describe('VaultService 地区回填去污染与解析版本', () => {
  let directory: string
  let vaultRoot: string
  let database: DatabaseService
  let vaults: VaultService

  const rawDatabase = (): {
    db: {
      prepare: (sql: string) => {
        run: (...v: unknown[]) => unknown
        get: (...v: unknown[]) => unknown
      }
    }
  } =>
    database as unknown as {
      db: {
        prepare: (sql: string) => {
          run: (...v: unknown[]) => unknown
          get: (...v: unknown[]) => unknown
        }
      }
    }

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'tizhou-vault-region-'))
    vaultRoot = join(directory, '江苏资料', '题库')
    mkdirSync(join(vaultRoot, '浙江省考'), { recursive: true })
    database = new DatabaseService(
      join(directory, 'workbench.sqlite'),
      directory,
      join(directory, 'backups')
    )
    vaults = new VaultService(database)
  })

  afterEach(() => {
    vaults.stopWatching()
    database.close()
    rmSync(directory, { recursive: true, force: true })
  })

  const questionAt = (name: string): { id: string; region?: string; filePath?: string } => {
    const matched = database
      .listQuestions()
      .find((question) => question.filePath?.replace(/\\/g, '/').endsWith(name))
    expect(matched, `未找到文件 ${name} 对应的题目`).toBeDefined()
    return matched!
  }

  it('索引时只从题库内目录段推导地区：绝对路径与题干文件名不污染地区', () => {
    // 题干文件名含省份、位于题库根目录：不得推导出地区
    writeFileSync(join(vaultRoot, '2024年北京市公务员考试行测第1题.md'), QUESTION, 'utf8')
    writeFileSync(
      join(vaultRoot, '广东省考.md'),
      QUESTION.replace('小王不是乙', '小王1不是乙'),
      'utf8'
    )
    // 题库内目录段含省份：回填该地区
    writeFileSync(
      join(vaultRoot, '浙江省考', 'q.md'),
      QUESTION.replace('小王不是乙', '小王2不是乙'),
      'utf8'
    )

    vaults.connect(vaultRoot)

    expect(questionAt('2024年北京市公务员考试行测第1题.md').region).toBeUndefined()
    expect(questionAt('广东省考.md').region).toBeUndefined()
    expect(questionAt('浙江省考/q.md').region).toBe('浙江')
  })

  it('解析版本落后时全量重新解析一次并修正存量地区，版本一致后恢复增量复用', () => {
    writeFileSync(join(vaultRoot, '2024年北京市公务员考试行测第1题.md'), QUESTION, 'utf8')
    writeFileSync(
      join(vaultRoot, '浙江省考', 'q.md'),
      QUESTION.replace('小王不是乙', '小王1不是乙'),
      'utf8'
    )
    writeFileSync(join(vaultRoot, 'q3.md'), QUESTION.replace('小王不是乙', '小王2不是乙'), 'utf8')
    const first = vaults.connect(vaultRoot)
    expect(first.reused).toBe(0)
    const polluted = questionAt('2024年北京市公务员考试行测第1题.md').id
    const zhejiang = questionAt('浙江省考/q.md').id
    const plain = questionAt('q3.md').id
    const pollutedHash = database.getQuestion(polluted)?.contentHash

    // 模拟旧版本索引留下的存量：文件名里的省份被写成了地区、目录段地区缺失、解析版本标记不存在
    const raw = rawDatabase()
    raw.db.prepare('UPDATE questions SET region = ? WHERE id = ?').run('北京', polluted)
    raw.db.prepare('UPDATE questions SET region = NULL WHERE id = ?').run(zhejiang)
    raw.db
      .prepare('DELETE FROM app_meta WHERE key = ?')
      .run(`question_parse_version:${first.vault.id}`)

    const forced = vaults.connect(vaultRoot)

    expect(forced.reused).toBe(0)
    expect(forced.added).toBe(0)
    // 内容哈希未变、只有地区变化的两行也被重写并计入「更新」（replaceVaultContent 的跳过条件同时比对地区）
    expect(forced.updated).toBe(2)
    expect(forced.removed).toBe(0)
    expect(database.getQuestion(polluted)?.region).toBeUndefined()
    expect(database.getQuestion(zhejiang)?.region).toBe('浙江')
    expect(database.getQuestion(plain)?.region).toBeUndefined()
    // 文件哈希不变（作答记录/错题/收藏/笔记关联不受影响）
    expect(database.getQuestion(polluted)?.id).toBe(polluted)
    expect(database.getQuestion(polluted)?.contentHash).toBe(pollutedHash)
    // 解析版本是内部迁移标记：记在 app_meta，不混入用户设置表
    expect(
      raw.db
        .prepare('SELECT value FROM app_meta WHERE key = ?')
        .get(`question_parse_version:${first.vault.id}`)
    ).toEqual({ value: '2' })
    expect(
      raw.db
        .prepare("SELECT COUNT(*) AS count FROM settings WHERE key LIKE 'question_parse_version:%'")
        .get()
    ).toEqual({ count: 0 })

    // 版本已对齐：恢复 mtime + size 增量复用
    const incremental = vaults.connect(vaultRoot)
    expect(incremental.reused).toBe(3)
    expect(incremental.added).toBe(0)
  })

  it('reindexIfParseVersionStale：活动库版本落后时重新索引一次，对齐后与内置库均为空操作', () => {
    writeFileSync(join(vaultRoot, 'base.md'), QUESTION, 'utf8')
    const first = vaults.connect(vaultRoot)
    expect(first.added).toBe(1)
    // 首次连接已写入当前解析版本：引导时不做任何事
    expect(vaults.reindexIfParseVersionStale()).toBeUndefined()

    // 模拟旧版本索引过的活动库（无解析版本标记，且库里漏了后来新增的文件）
    const raw = rawDatabase()
    const active = database.getActiveVault()!
    raw.db.prepare('DELETE FROM app_meta WHERE key = ?').run(`question_parse_version:${active.id}`)
    writeFileSync(join(vaultRoot, 'late.md'), QUESTION.replace('小王不是乙', '小王9不是乙'), 'utf8')

    const repaired = vaults.reindexIfParseVersionStale()
    expect(repaired).toBeDefined()
    expect(repaired?.added).toBe(1)
    expect(repaired?.reused).toBe(0)
    expect(questionAt('late.md')).toBeDefined()
    // 已对齐：再次引导不再重新解析
    expect(vaults.reindexIfParseVersionStale()).toBeUndefined()

    // 切换到解析版本落后的第二个非内置库后，reindexIfParseVersionStale 触发一次全量重解析，之后不再重复解析
    const secondRoot = join(directory, 'vault-second')
    mkdirSync(secondRoot)
    writeFileSync(join(secondRoot, 'q2.md'), QUESTION.replace('小王不是乙', '小王2不是乙'), 'utf8')
    const second = vaults.connect(secondRoot)
    raw.db
      .prepare('DELETE FROM app_meta WHERE key = ?')
      .run(`question_parse_version:${second.vault.id}`)
    database.switchVault(first.vault.id)
    expect(vaults.reindexIfParseVersionStale()).toBeUndefined()
    database.switchVault(second.vault.id)
    const secondRepaired = vaults.reindexIfParseVersionStale()
    expect(secondRepaired).toBeDefined()
    expect(secondRepaired?.vault.id).toBe(second.vault.id)
    expect(secondRepaired?.reused).toBe(0)
    expect(vaults.reindexIfParseVersionStale()).toBeUndefined()

    // 内置示例库不涉及解析版本
    const bareDatabase = new DatabaseService(
      join(directory, 'bare.sqlite'),
      directory,
      join(directory, 'bare-backups')
    )
    try {
      const bareVaults = new VaultService(bareDatabase)
      expect(bareVaults.ensureBuiltinVault().isBuiltin).toBe(true)
      expect(bareVaults.reindexIfParseVersionStale()).toBeUndefined()
      expect(bareDatabase.getMeta('question_parse_version:builtin-vault')).toBeUndefined()
    } finally {
      bareDatabase.close()
    }
  })

  it('内置示例库的重新索引不涉及解析版本标记', () => {
    vaults.ensureBuiltinVault()

    const result = vaults.reindex()

    expect(result.vault.isBuiltin).toBe(true)
    expect(result.vault.questionCount).toBe(8)
    expect(
      rawDatabase()
        .db.prepare(
          "SELECT COUNT(*) AS count FROM app_meta WHERE key LIKE 'question_parse_version:%'"
        )
        .get()
    ).toEqual({ count: 0 })
  })
})

// 真实大库基准：VAULT_BENCH_DIR=<知识库目录> npx vitest run tests/vault.test.ts
describe.skipIf(!process.env.VAULT_BENCH_DIR)('增量索引基准（VAULT_BENCH_DIR）', () => {
  it('第二次索引全量复用且显著快于首次', () => {
    const target = process.env.VAULT_BENCH_DIR!
    const directory = mkdtempSync(join(tmpdir(), 'tizhou-bench-'))
    const database = new DatabaseService(
      join(directory, 'workbench.sqlite'),
      directory,
      join(directory, 'backups')
    )
    const vaults = new VaultService(database)
    try {
      const start = performance.now()
      const first = vaults.connect(target)
      const middle = performance.now()
      const second = vaults.connect(target)
      const end = performance.now()
      console.log(
        `首次 ${Math.round(middle - start)} ms（解析 ${first.vault.questionCount} 题 · ${first.vault.documentCount} 文档）；` +
          `二次 ${Math.round(end - middle)} ms（复用 ${second.reused}）`
      )
      expect(second.reused).toBe(first.vault.questionCount)
      expect(end - middle).toBeLessThan(middle - start)
    } finally {
      database.close()
      rmSync(directory, { recursive: true, force: true })
    }
  }, 600_000)
})
