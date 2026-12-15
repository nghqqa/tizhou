import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  cleanDaanStrategy,
  cleanFupanTuxing,
  cleanKaogongXingce,
  extractSummary,
  removeMarkdownSection,
  runImportXingceDocs
} from '../tools/import-xingce-docs.mjs'

describe('import-xingce-docs：清洗、摘录与安全落盘', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tizhou-xcdoc-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('removeMarkdownSection 按标题层级与代码块安全剔除章节，extractSummary 跳过标题和代码', () => {
    const md = [
      '# 策略',
      '',
      '这是正文导语，用于测试摘要提取是否完整保留主要语义内容。',
      '',
      '---',
      '',
      '## 九、申论时间分配',
      '```md',
      '## 假标题',
      '```',
      '申论 150 分钟',
      '',
      '## 十、真题示例',
      '行测真题示例'
    ].join('\n')
    const stripped = removeMarkdownSection(md, /^## 九、申论时间分配/)
    expect(stripped).not.toContain('申论 150 分钟')
    expect(stripped).toContain('## 十、真题示例')
    expect(extractSummary(md, '兜底')).toContain('这是正文导语')

    expect(cleanDaanStrategy(md)).toContain('## 九、真题示例')
    expect(
      cleanFupanTuxing(
        '> [[做题总纲]]\n> 忽略\n## 三、归档体系（Obsidian文件结构）\n忽略\n## 五、复盘频率建议\n正文'
      )
    ).toContain('## 四、复盘频率建议')
    expect(
      cleanKaogongXingce('🟢 查看 [shizheng.md](shizheng.md)\n---\n> 返回 [SKILL.md](SKILL.md)')
    ).not.toContain('SKILL.md')
  })

  it('--sqlite 在 vault 路径不匹配且未传 --allow-active-fallback 时拒绝写错库，幂等二次导入不改时间戳', async () => {
    const daan = join(dir, 'daan')
    const stepuuu = join(dir, 'stepuuu')
    const kaogong = join(dir, 'kaogong')
    const vault = join(dir, 'vault')
    const otherVault = join(dir, 'other-vault')

    mkdirSync(join(daan, 'knowledge/references'), { recursive: true })
    mkdirSync(join(daan, 'knowledge/fupan'), { recursive: true })
    mkdirSync(join(daan, 'knowledge/xiaop'), { recursive: true })
    mkdirSync(join(stepuuu, 'data'), { recursive: true })
    mkdirSync(join(kaogong, 'skills/kaogong/references'), { recursive: true })
    mkdirSync(vault, { recursive: true })
    mkdirSync(otherVault, { recursive: true })

    const longSampleBody =
      '# 标题\n\n' + '这是用于端到端测试的高质量行测方法与知识文档正文内容。'.repeat(15)
    for (const rel of [
      'knowledge/references/strategy.md',
      'knowledge/references/beikao-jihua.md',
      'knowledge/references/ziliao-fenxi.md',
      'knowledge/references/ziliao-susuan.md',
      'knowledge/references/ziliao-zonghe.md',
      'knowledge/references/panduan-tuili.md',
      'knowledge/references/panduan-tuxing.md',
      'knowledge/references/panduan-guilv.md',
      'knowledge/references/yanyu-lianjie.md',
      'knowledge/references/yanyu-zhuanxiang.md',
      'knowledge/references/yanyu-ciyu.md',
      'knowledge/references/shuliang-guanxi.md',
      'knowledge/references/shuliang-gongshi.md',
      'knowledge/references/changshi-panduan.md',
      'knowledge/references/zhenti-shili.md',
      'knowledge/references/shizheng-redian.md',
      'knowledge/references/cuoti-muban.md',
      'knowledge/fupan/图推复盘流程.md',
      'knowledge/fupan/判断推理复盘流程.md',
      'knowledge/fupan/言语复盘流程.md',
      'knowledge/xiaop/SKILL.md',
      'knowledge/xiaop/formal-logic-arrangement.md',
      'knowledge/xiaop/argumentation.md',
      'knowledge/xiaop/analogy-definition.md',
      'knowledge/xiaop/graphics-spatial.md'
    ]) {
      writeFileSync(join(daan, rel), longSampleBody, 'utf8')
    }
    for (const rel of ['xingce.md', 'shizheng.md', 'review.md']) {
      writeFileSync(join(kaogong, 'skills/kaogong/references', rel), longSampleBody, 'utf8')
    }

    const longPoint = '这是足够详细的测试考点解析，涵盖命题规律与实操步骤对照。'.repeat(6)
    writeFileSync(
      join(stepuuu, 'data/methods.js'),
      `export const methods = [{ title: '言语', section: '言语理解', summary: '抓重点', steps: [${JSON.stringify(longPoint)}], pitfall: ${JSON.stringify(longPoint)} }]\n`,
      'utf8'
    )
    writeFileSync(
      join(stepuuu, 'data/teachers.js'),
      `export const teacherNotes = [{ name: '老师A', topic: '主旨', approach: ${JSON.stringify(longPoint)}, exercise: ${JSON.stringify(longPoint)} }]\n`,
      'utf8'
    )
    writeFileSync(
      join(stepuuu, 'data/idiom-lab.js'),
      `export const idiomPairs = [{ a: 'A', b: 'B', difference: '区别', example: '例句' }]\n`,
      'utf8'
    )
    writeFileSync(
      join(stepuuu, 'data/order-lab.js'),
      `export const orderPatterns = [{ title: '指代捆绑', clue: ${JSON.stringify(longPoint)} }]\n`,
      'utf8'
    )
    writeFileSync(
      join(stepuuu, 'data/knowledge-study.js'),
      `export const knowledgeUnits = ['law','economics','earth-space','technology','physics','chemistry','life-science','history-culture','literature'].map((id) => ({ topicId: id, title: id, points: [${JSON.stringify(longPoint)}], pitfall: ${JSON.stringify(longPoint)}, example: 'e' }))\n`,
      'utf8'
    )
    writeFileSync(
      join(stepuuu, 'data/politics-study.js'),
      `export const politicsUnits = ['methodology','democracy','party-history','development','economic-policy'].map((id) => ({ topicId: id, title: id, points: [${JSON.stringify(longPoint)}], pitfall: ${JSON.stringify(longPoint)}, example: 'e' }))\n`,
      'utf8'
    )

    const dbPath = join(dir, 'workbench.sqlite')
    const db = new DatabaseSync(dbPath)
    db.exec(
      `CREATE TABLE vault_registry (id TEXT PRIMARY KEY, path TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 0, document_count INTEGER NOT NULL DEFAULT 0, last_indexed_at TEXT);
       CREATE TABLE documents (id TEXT PRIMARY KEY, vault_id TEXT NOT NULL, subject TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL, content TEXT NOT NULL, tags_json TEXT NOT NULL, file_path TEXT NOT NULL, indexed_at TEXT NOT NULL);`
    )
    db.prepare('INSERT INTO vault_registry (id, path, active) VALUES (?, ?, 1)').run(
      'v-other',
      otherVault
    )
    db.close()

    await expect(
      runImportXingceDocs({ daan, stepuuu, kaogong, vault, sqlite: dbPath })
    ).rejects.toThrow(/未找到匹配的 vault_registry 记录/)

    // 写入匹配路径的 vault 记录后，首次写入全量，二次运行跳过未变化条目
    const db2 = new DatabaseSync(dbPath)
    db2.prepare('UPDATE vault_registry SET active = 0;').run()
    db2
      .prepare('INSERT INTO vault_registry (id, path, active) VALUES (?, ?, 1)')
      .run('v-main', vault)
    db2.close()

    const first = await runImportXingceDocs({ daan, stepuuu, kaogong, vault, sqlite: dbPath })
    expect(first.sqliteSynced).toBeGreaterThan(20)
    const second = await runImportXingceDocs({ daan, stepuuu, kaogong, vault, sqlite: dbPath })
    expect(second.sqliteSynced).toBe(0)
    expect(
      readFileSync(join(vault, 'xingce-knowledge/xc-doc-stepuuu-methods.md'), 'utf8')
    ).toContain('generatedBy: "import-xingce-docs"')
  })
})
