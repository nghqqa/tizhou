import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  ASSET_MANIFEST_FILE,
  type AssetManifest,
  AssetPathError,
  extractImageReferences,
  resolveVaultAssetPath
} from '../src/main/services/bank/assets'
import {
  BANK_META,
  CATALOG_TABLES,
  CATALOG_VAULT_PATH_PREFIX,
  readCatalogSummary
} from '../src/main/services/bank/catalog'
import { buildBank, formatBuildReport, runBuildBankCli } from '../src/server/build-bank'
import {
  EXPECTED_PUBLISHED_ASSETS,
  JPEG_BYTES,
  PNG_BYTES,
  PNG_BYTES_ALT,
  PNG_BYTES_BLUE,
  createFixtureVault,
  type FixtureVault
} from './support/server-bank-fixture'

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')

function listFiles(directory: string): string[] {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(directory, join(entry.parentPath, entry.name)).split('\\').join('/'))
}

function openCatalog(outDir: string): DatabaseSync {
  return new DatabaseSync(join(outDir, 'catalog.sqlite'), { readOnly: true })
}

function readManifest(outDir: string): AssetManifest {
  return JSON.parse(readFileSync(join(outDir, ASSET_MANIFEST_FILE), 'utf8')) as AssetManifest
}

function rejection(fn: () => unknown): AssetPathError {
  try {
    fn()
  } catch (error) {
    if (error instanceof AssetPathError) return error
    throw error
  }
  throw new Error('应当抛出 AssetPathError')
}

describe('resolveVaultAssetPath（附件地址归一化）', () => {
  it('把来源文档目录与附件地址拼成题库内正斜杠相对路径，与桌面端解析口径一致', () => {
    expect(resolveVaultAssetPath('xingce/q.md', 'assets/a.png')).toBe('xingce/assets/a.png')
    expect(resolveVaultAssetPath('q.md', 'assets/a.png')).toBe('assets/a.png')
    // 上级目录引用只要没越出题库就按词法折掉
    expect(resolveVaultAssetPath('xingce/group/q.md', '../../attachments/fig.png')).toBe(
      'attachments/fig.png'
    )
    expect(resolveVaultAssetPath('xingce/q.md', 'a/../b.png')).toBe('xingce/b.png')
    expect(resolveVaultAssetPath('xingce/q.md', 'a/../../b.png')).toBe('b.png')
    // 先截掉查询串与锚点，再做一次百分号解码
    expect(resolveVaultAssetPath('q.md', 'assets/%E5%9B%BE%202.png?v=3#x')).toBe('assets/图 2.png')
    expect(resolveVaultAssetPath('xingce\\q.md', 'assets\\a.png')).toBe('xingce/assets/a.png')
    expect(resolveVaultAssetPath('xingce/./q.md', './assets//a.png')).toBe('xingce/assets/a.png')
  })

  it('任何越出题库的写法都按路径穿越（403）拒绝：退到根目录后不能再往上一级', () => {
    for (const [source, asset] of [
      ['../secret/q.md', 'a.png'],
      ['xingce/q.md', '../../secret.png'],
      ['xingce/group/q.md', '../../../secret.png'],
      ['xingce/q.md', 'a/../../../b.png'],
      ['q.md', '../secret.png'],
      ['/etc/passwd', 'x'],
      ['xingce/q.md', '/etc/passwd'],
      ['C:/vault/q.md', 'a.png'],
      ['xingce/q.md', 'C:\\Windows\\win.ini'],
      ['file:///etc/passwd', 'x']
    ]) {
      const error = rejection(() => resolveVaultAssetPath(source!, asset!))
      expect(error, `${source} + ${asset}`).toMatchObject({ status: 403, reason: 'traversal' })
    }
  })

  it('站外地址不是题库附件（403）；缺参与编码错误是无效请求（400）', () => {
    for (const asset of [
      'https://example.com/a.png',
      'data:image/png;base64,AAAA',
      'HTTP://x/y.png',
      '//evil.example/x.png'
    ]) {
      expect(rejection(() => resolveVaultAssetPath('q.md', asset))).toMatchObject({
        status: 403,
        reason: 'not-vault-asset'
      })
    }
    expect(rejection(() => resolveVaultAssetPath('', 'a.png'))).toMatchObject({ status: 400 })
    expect(rejection(() => resolveVaultAssetPath('q.md', ''))).toMatchObject({ status: 400 })
    expect(rejection(() => resolveVaultAssetPath('q.md', '%E0%A4%A'))).toMatchObject({
      status: 400,
      reason: 'invalid'
    })
    expect(rejection(() => resolveVaultAssetPath('q.md', 'a\u0000.png'))).toMatchObject({
      status: 400,
      reason: 'invalid'
    })
  })
})

describe('extractImageReferences（构建期扫描）', () => {
  it('识别 Markdown 图片、尖括号写法、带标题写法与原始 HTML img，并解码 HTML 实体', () => {
    const content = [
      '![题图](assets/a.png)',
      '![带标题](assets/b.png "标题文字")',
      '![](<assets/图 2.png>)',
      '<img src="../attachments/c.png" width="10">',
      "<IMG SRC='../attachments/d.png'>",
      '<img class="x" src=https://example.com/e.png>',
      '<img src="../attachments/f&amp;g.png">',
      '[不是图片](assets/link.png)'
    ].join('\n')
    expect(extractImageReferences(content)).toEqual([
      'assets/a.png',
      'assets/b.png',
      'assets/图 2.png',
      '../attachments/c.png',
      '../attachments/d.png',
      'https://example.com/e.png',
      '../attachments/f&g.png'
    ])
  })
})

describe('server:build-bank（题库发布管线）', () => {
  let fixture: FixtureVault
  let outDir: string

  beforeEach(() => {
    fixture = createFixtureVault()
    outDir = join(fixture.dir, 'out')
  })

  afterEach(() => {
    fixture.cleanup()
  })

  it('生成 catalog.sqlite、assets/ 与 asset-manifest.json，只保留四张题库表且不含构建机路径', () => {
    const report = buildBank({ vaultPath: fixture.root, outDir })

    expect(existsSync(join(outDir, 'catalog.sqlite'))).toBe(true)
    expect(existsSync(join(outDir, 'assets'))).toBe(true)
    expect(existsSync(join(outDir, ASSET_MANIFEST_FILE))).toBe(true)
    expect(report.questions).toBe(4)
    expect(report.documents).toBe(1)
    expect(report.indexSkipped).toBe(0)

    const catalog = openCatalog(outDir)
    try {
      const tables = (
        catalog
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
          )
          .all() as Array<{ name: string }>
      ).map((row) => row.name)
      expect(tables.sort()).toEqual([...CATALOG_TABLES].sort())
      // 用户表（作答、错题、模型凭据等）与索引快照全部裁掉，题库产物不可能夹带学习者数据或密钥
      for (const table of [
        'attempts',
        'wrong_questions',
        'ai_config',
        'vlm_config',
        'settings',
        'vault_snapshots'
      ])
        expect(tables).not.toContain(table)

      const vault = catalog
        .prepare(
          'SELECT id, name, path, question_count, document_count, active FROM vault_registry'
        )
        .get() as Record<string, unknown>
      expect(vault.id).toBe(report.bankId)
      expect(vault.name).toBe('vault')
      expect(vault.path).toBe(`${CATALOG_VAULT_PATH_PREFIX}${report.bankId}`)
      expect(vault.question_count).toBe(4)
      expect(vault.document_count).toBe(1)
      expect(vault.active).toBe(1)

      const questions = catalog
        .prepare('SELECT id, vault_id, file_path FROM questions')
        .all() as Array<{
        id: string
        vault_id: string
        file_path: string
      }>
      for (const question of questions) {
        expect(question.id.startsWith(`${report.bankId}:`)).toBe(true)
        expect(question.vault_id).toBe(report.bankId)
        expect(question.file_path.includes('\\')).toBe(false)
        expect(question.file_path.includes(':')).toBe(false)
        expect(question.file_path.startsWith('/')).toBe(false)
      }
      expect(questions.map((question) => question.file_path).sort()).toEqual([
        'xingce/group/set.md',
        'xingce/q-edge.md',
        'xingce/q-image.md',
        'xingce/q-plain.md'
      ])
      const document = catalog.prepare('SELECT id, vault_id, file_path FROM documents').get() as {
        id: string
        vault_id: string
        file_path: string
      }
      expect(document.id).toBe(`${report.bankId}:doc-figure`)
      expect(document.vault_id).toBe(report.bankId)
      expect(document.file_path).toBe('shenlun/doc-figure.md')

      const meta = Object.fromEntries(
        (
          catalog.prepare('SELECT key, value FROM app_meta').all() as Array<{
            key: string
            value: string
          }>
        ).map((row) => [row.key, row.value])
      )
      expect(meta[BANK_META.id]).toBe(report.bankId)
      expect(meta[BANK_META.fingerprint]).toBe(report.fingerprint)
      expect(meta[BANK_META.format]).toBe('1')
      expect(Object.keys(meta).some((key) => key.startsWith('question_parse_version:'))).toBe(false)
      // 滚动日志模式：服务端能在只读挂载上直接打开，产物目录不出现 -wal/-shm 边车
      expect(catalog.prepare('PRAGMA journal_mode').get()).toMatchObject({ journal_mode: 'delete' })
      expect(catalog.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {
      catalog.close()
    }
    // 产物文件里不残留构建机目录（VACUUM 重建文件后旧页内容不会留下）
    const rawCatalog = readFileSync(join(outDir, 'catalog.sqlite'))
    for (const leaked of [fixture.root, fixture.root.split('\\').join('/'), fixture.outside])
      expect(rawCatalog.includes(Buffer.from(leaked, 'utf8'))).toBe(false)
    expect(readdirSync(outDir).sort()).toEqual([
      'asset-manifest.json',
      'assets',
      'build-report.json',
      'catalog.sqlite'
    ])

    const summary = readCatalogSummary(join(outDir, 'catalog.sqlite'))
    expect(summary).toMatchObject({
      bankId: report.bankId,
      fingerprint: report.fingerprint,
      questionCount: 4,
      documentCount: 1
    })
  })

  it('附件按内容哈希落盘：清单键是归一化后的题库内路径，内容相同的文件只存一份', () => {
    const report = buildBank({ vaultPath: fixture.root, outDir })
    const manifest = readManifest(outDir)

    expect(manifest.version).toBe(1)
    expect(manifest.bankId).toBe(report.bankId)
    expect(manifest.fingerprint).toBe(report.fingerprint)
    expect(Object.keys(manifest.assets).sort()).toEqual(
      Object.keys(EXPECTED_PUBLISHED_ASSETS).sort()
    )
    // dup.png 与 fig1.png 同为黑色、图 2.png 与 opt-a.png 同为红色：5 个清单条目对应 3 个产物文件
    expect(report.assets).toBe(5)
    expect(report.assetFiles).toBe(3)
    expect(report.copied).toBe(3)
    const expectedBytes = [PNG_BYTES, PNG_BYTES_ALT, JPEG_BYTES].reduce(
      (sum, bytes) => sum + bytes.length,
      0
    )
    expect(report.assetBytes).toBe(expectedBytes)

    const filesOnDisk = listFiles(join(outDir, 'assets')).sort()
    expect(filesOnDisk).toHaveLength(3)
    for (const [key, source] of Object.entries(EXPECTED_PUBLISHED_ASSETS)) {
      const entry = manifest.assets[key]!
      expect(entry, key).toBeDefined()
      const hash = sha256(source)
      expect(entry.file).toBe(`${hash.slice(0, 2)}/${hash}${key.slice(key.lastIndexOf('.'))}`)
      expect(filesOnDisk).toContain(entry.file)
      expect(readFileSync(join(outDir, 'assets', entry.file))).toEqual(source)
    }
    expect(manifest.assets['attachments/fig1.png']!.file).toBe(
      manifest.assets['attachments/dup.png']!.file
    )
    expect(manifest.assets['attachments/图 2.png']!.file).toBe(
      manifest.assets['attachments/opt-a.png']!.file
    )
    expect(manifest.assets['attachments/fig1.png']!.mime).toBe('image/png')
    expect(manifest.assets['attachments/fig2.jpg']!.mime).toBe('image/jpeg')
    expect(manifest.assets['attachments/图 2.png']!.size).toBe(PNG_BYTES_ALT.length)
  })

  it('缺失、站外、越界与非白名单附件分类统计，题库目录之外的文件绝不会被发布', () => {
    const report = buildBank({ vaultPath: fixture.root, outDir })
    expect(report.externalReferences).toBe(2)
    expect(report.rejectedReferences).toBe(1)
    expect(report.rejectedReferenceSamples[0]).toContain('../../../outside/secret.png')
    expect(report.rejectedReferenceSamples[0]).toContain('越出题库目录')
    expect(report.missingAssets).toBe(1)
    expect(report.missingAssetSamples).toEqual(['attachments/missing.png'])
    expect(report.skippedAssets).toBe(2)
    expect(
      report.skippedAssetSamples.some((item) => item.includes('vector.svg：类型不在图片白名单'))
    ).toBe(true)
    expect(
      report.skippedAssetSamples.some((item) =>
        item.includes('linked/secret.png：符号链接指向题库目录之外')
      )
    ).toBe(true)

    const manifest = readManifest(outDir)
    const keys = Object.keys(manifest.assets)
    expect(keys.some((key) => key.includes('secret') || key.includes('linked'))).toBe(false)
    expect(keys.some((key) => key.includes('vector.svg'))).toBe(false)
    // 库外文件 secret.png 的内容是红色 PNG；产物里的红色 PNG 只能有一个（来自题库内的 opt-a.png 与 图 2.png），
    // 且它的产物名正是这份内容的哈希：不存在第二个承载同一内容的文件
    expect(
      listFiles(join(outDir, 'assets')).filter((file) =>
        readFileSync(join(outDir, 'assets', file)).equals(PNG_BYTES_ALT)
      )
    ).toEqual([`${sha256(PNG_BYTES_ALT).slice(0, 2)}/${sha256(PNG_BYTES_ALT)}.png`])

    const summary = formatBuildReport(report)
    expect(summary).toContain('题舟题库发布完成')
    expect(summary).toContain('缺失附件')
    expect(summary).toContain('未收录附件')
  })

  it('重建：内容未变时零复制且发布 ID 与指纹稳定；内容变化后指纹变化并清理不再引用的附件', () => {
    const first = buildBank({ vaultPath: fixture.root, outDir })
    const second = buildBank({ vaultPath: fixture.root, outDir })
    expect(second.bankId).toBe(first.bankId)
    expect(second.fingerprint).toBe(first.fingerprint)
    expect(second.copied).toBe(0)
    expect(second.prunedAssets).toBe(0)

    // 题库变化：删掉引用 opt-a / dup / 图 2 / fig2 的两道题（fig1 仍被知识文档引用），并给纯文字题补一张新图
    fixture.remove('xingce/q-image.md')
    fixture.remove('xingce/group/set.md')
    fixture.write('attachments/new/fresh.png', PNG_BYTES_BLUE)
    fixture.write(
      'xingce/q-plain.md',
      Buffer.from(
        '---\nkind: question\nid: q-plain\nsubject: xingce\ncategory: 言语理解\ntype: single\nanswer: C\ndifficulty: 1\ntags: [文字]\n---\n# 题目\n\n补图 ![新图](../attachments/new/fresh.png)\n\n## 解析\n\n略。\n',
        'utf8'
      )
    )
    const third = buildBank({ vaultPath: fixture.root, outDir })
    expect(third.bankId).toBe(first.bankId)
    expect(third.fingerprint).not.toBe(first.fingerprint)
    expect(third.questions).toBe(2)
    expect(third.copied).toBe(1)
    // 红色 PNG 与 JPEG 的产物文件不再被任何附件引用，已被清理；磁盘上只剩黑色与蓝色两张图
    expect(third.prunedAssets).toBe(2)

    const manifest = readManifest(outDir)
    expect(Object.keys(manifest.assets).sort()).toEqual([
      'attachments/fig1.png',
      'attachments/new/fresh.png'
    ])
    expect(
      [
        `${sha256(PNG_BYTES).slice(0, 2)}/${sha256(PNG_BYTES)}.png`,
        `${sha256(PNG_BYTES_BLUE).slice(0, 2)}/${sha256(PNG_BYTES_BLUE)}.png`
      ].sort()
    ).toEqual(listFiles(join(outDir, 'assets')).sort())
    // 清单与题库仍然出自同一次构建
    expect(readCatalogSummary(join(outDir, 'catalog.sqlite')).fingerprint).toBe(third.fingerprint)
  })

  it('显式 --id 覆盖发布 ID；输出目录位于题库内或 --id 非法时拒绝', () => {
    const report = buildBank({ vaultPath: fixture.root, outDir, bankId: 'my-bank' })
    expect(report.bankId).toBe('my-bank')
    expect(() =>
      buildBank({
        vaultPath: fixture.root,
        outDir: join(fixture.root, 'inside'),
        bankId: 'another-bank'
      })
    ).toThrow('输出目录不能位于题库目录内')
    expect(() => buildBank({ vaultPath: fixture.root, outDir, bankId: 'Bad_ID' })).toThrow('--id')
  })

  it('命令行：--help 打印用法；缺少 --vault 或题库路径不存在时返回 1 并说明原因', async () => {
    const lines: string[] = []
    const errors: string[] = []
    const io = {
      log: (line: string) => void lines.push(line),
      error: (line: string) => void errors.push(line)
    }
    expect(await runBuildBankCli(['--help'], io)).toBe(0)
    expect(lines.join('\n')).toContain('--vault')

    expect(await runBuildBankCli([], io)).toBe(1)
    expect(errors.at(-1)).toContain('缺少 --vault')

    expect(await runBuildBankCli(['--vault', join(fixture.dir, 'nope')], io)).toBe(1)
    expect(errors.at(-1)).toContain('题库发布失败')

    expect(
      await runBuildBankCli(['--vault', fixture.root, '--out', join(fixture.dir, 'cli-out')], io)
    ).toBe(0)
    expect(existsSync(join(fixture.dir, 'cli-out', 'catalog.sqlite'))).toBe(true)
    expect(lines.at(-1) ?? '').toContain('题舟题库发布完成')
  })

  it('放行 .jfif 图片、补回句首缺失横线、并做题组安全的跨源精确去重', () => {
    fixture.write('attachments/photo.jfif', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]))
    fixture.write(
      'xingce/cleanup.md',
      [
        '---',
        'id: q-jfif-and-blank',
        'subject: xingce',
        'category: 言语理解与表达',
        'type: single',
        'answer: A',
        '---',
        '，这是句首缺横线的示例题，附图 ![说明](../attachments/photo.jfif)。填入画横线部分最恰当的一项是：',
        '',
        '- A. 选项甲',
        '- B. 选项乙',
        '- C. 选项丙',
        '- D. 选项丁',
        '',
        '### 解析',
        '示例解析内容。'
      ].join('\n')
    )
    // 写两道完全重复的独立题，其中一份解析更详尽；验证去重只留 1 份且保留解析更长的一份
    for (const [id, exp] of [
      ['q-dup-short', '短解析'],
      ['q-dup-long', '这是一段明显更长更详尽的参考解析内容，用于验证去重优先保留。']
    ]) {
      fixture.write(
        `xingce/${id}.md`,
        [
          '---',
          `id: ${id}`,
          'subject: xingce',
          'category: 言语理解与表达',
          'type: single',
          'answer: B',
          '---',
          '这是一道用于测试发布期精确去重逻辑的独立样例题干，长度足够触发去重规则。',
          '',
          '- A. 干扰项一',
          '- B. 正确项二',
          '- C. 干扰项三',
          '- D. 干扰项四',
          '',
          '### 解析',
          exp
        ].join('\n')
      )
    }
    // 另写一道不带图的纯句首缺横线题（带图题因为有 `![]` 不自动补横线，纯文字题才补）
    fixture.write(
      'xingce/lead-blank.md',
      [
        '---',
        'id: q-lead-blank',
        'subject: xingce',
        'category: 言语理解与表达',
        'type: single',
        'answer: A',
        '---',
        '。我国古代先贤提出了民为邦本的理念。填入画横线部分最恰当的一项是：',
        '',
        '- A. 选项一',
        '- B. 选项二',
        '- C. 选项三',
        '- D. 选项四',
        '',
        '### 解析',
        '解析。'
      ].join('\n')
    )

    const report = buildBank({ vaultPath: fixture.root, outDir })
    expect(report.repairedLeadingBlanks).toBe(1)
    expect(report.deduplicatedQuestions).toBe(1)

    const manifest = readManifest(outDir)
    expect(manifest.assets['attachments/photo.jfif']?.mime).toBe('image/jpeg')

    const db = new DatabaseSync(join(outDir, 'catalog.sqlite'), { readOnly: true })
    try {
      const leadRow = db
        .prepare("SELECT stem FROM questions WHERE id LIKE '%:q-lead-blank'")
        .get() as { stem: string }
      expect(leadRow.stem.startsWith('________。我国古代先贤')).toBe(true)

      const dupRows = db
        .prepare("SELECT id, explanation FROM questions WHERE id LIKE '%:q-dup-%'")
        .all() as Array<{ id: string; explanation: string }>
      expect(dupRows).toHaveLength(1)
      expect(dupRows[0]?.id).toContain(':q-dup-long')

      const vaultRow = db.prepare('SELECT question_count FROM vault_registry LIMIT 1').get() as {
        question_count: number
      }
      expect(vaultRow.question_count).toBe(report.questions)
    } finally {
      db.close()
    }
  })

  it('去重时保留答案冲突簇且申论按给定材料区分，绝不误并不同答案或不同材料的题目', () => {
    for (const [suffix, answer] of [
      ['1', 'A'],
      ['2', 'D']
    ] as const) {
      fixture.write(
        `xingce/conflict-${suffix}.md`,
        [
          '---',
          `id: q-conflict-${suffix}`,
          'subject: xingce',
          'category: 常识判断',
          'type: single',
          `answer: ${answer}`,
          '---',
          '关于脊髓刺激脉冲在临床康复中应用的说法，下列哪项表述最准确且符合现行规范：',
          '',
          '- A. 选项甲表述',
          '- B. 选项乙表述',
          '- C. 选项丙表述',
          '- D. 选项丁表述',
          '',
          '### 解析',
          `来源 ${suffix} 给出答案 ${answer}。`
        ].join('\n')
      )
    }
    const writeShenlun = (
      file: string,
      id: string,
      material: string,
      reference: string,
      explanation: string
    ): void => {
      fixture.write(
        file,
        [
          '---',
          'kind: question',
          `id: ${id}`,
          'subject: shenlun',
          'category: 归纳概括',
          'type: essay',
          `material: "${material}"`,
          `answer: [${reference}]`,
          '---',
          '# 题目',
          '请根据给定材料，全面概括当前基层治理数字化转型过程中面临的主要问题（不超过 250 字）。',
          '',
          '## 解析',
          explanation
        ].join('\n')
      )
    }
    writeShenlun(
      'shenlun/s-1.md',
      'q-sl-1',
      '材料甲：某县推进智慧农业与政务平台整合的具体案例。',
      '1. 数据孤岛现象突出；2. 基层重复填报负担重。',
      '短解析。'
    )
    writeShenlun(
      'shenlun/s-1-dup.md',
      'q-sl-1-dup',
      '材料甲：某县推进智慧农业与政务平台整合的具体案例。',
      '1. 数据孤岛现象突出；2. 基层重复填报负担重。',
      '更详尽的申论审题思路与踩分要点解析一二三四五六七八九十。'
    )
    writeShenlun(
      'shenlun/s-2.md',
      'q-sl-2',
      '材料乙：某市老旧小区加装电梯与社区网格化治理调研。',
      '1. 利益诉求多元协调难；2. 后期运维资金机制缺失。',
      '材料乙对应解析。'
    )

    const report = buildBank({ vaultPath: fixture.root, outDir })
    expect(report.answerConflictClusters).toBe(1)
    expect(report.deduplicatedQuestions).toBe(1)

    const db = new DatabaseSync(join(outDir, 'catalog.sqlite'), { readOnly: true })
    try {
      const conflictCount = (
        db.prepare("SELECT COUNT(*) AS c FROM questions WHERE id LIKE '%:q-conflict-%'").get() as {
          c: number
        }
      ).c
      expect(conflictCount).toBe(2)

      const shenlunCount = (
        db.prepare("SELECT COUNT(*) AS c FROM questions WHERE id LIKE '%:q-sl-%'").get() as {
          c: number
        }
      ).c
      expect(shenlunCount).toBe(2)
    } finally {
      db.close()
    }
  })

  it('Windows 8.3 短路径或非规范路径下仍正常收录附件并拦截库内 outDir', () => {
    let vaultInput = fixture.root
    if (process.platform === 'win32') {
      const candidate = execFileSync(
        'cmd.exe',
        ['/d', '/c', `for %I in ("${fixture.root}") do @echo %~sI`],
        { encoding: 'utf8', windowsVerbatimArguments: true } as any
      ).trim()
      if (candidate && candidate !== fixture.root) {
        vaultInput = candidate
      }
    }
    expect(() =>
      buildBank({
        vaultPath: vaultInput,
        outDir: join(vaultInput, 'inside')
      })
    ).toThrow('输出目录不能位于题库目录内')

    const report = buildBank({ vaultPath: vaultInput, outDir })
    expect(report.assets).toBe(5)
    expect(report.skippedAssets).toBe(2)
  })
})
