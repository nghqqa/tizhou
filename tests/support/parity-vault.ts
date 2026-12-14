// 分库对等测试用的临时 Markdown 题库：内容比 server-bank-fixture 丰富得多，
// 足以让统计、模考、学习报告与能力诊断都有可比较的输出。
// 同一份目录分别走「桌面端连库索引」与「server:build-bank 发布」两条路径，得到内容一致的两个题库。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const PARITY_CATEGORIES = ['言语理解', '判断推理', '资料分析', '数量关系'] as const
/** 每个行测模块的题数 */
export const PARITY_PER_CATEGORY = 8
export const PARITY_XINGCE_COUNT = PARITY_CATEGORIES.length * PARITY_PER_CATEGORY
export const PARITY_SHENLUN_COUNT = 4
const REGIONS = ['国考', '江苏', '广东']

function markdown(frontmatter: string[], body: string): string {
  return `---\n${frontmatter.join('\n')}\n---\n${body}\n`
}

export interface ParityVault {
  readonly dir: string
  readonly root: string
  remove: (relativePath: string) => void
  cleanup: () => void
}

export function createParityVault(): ParityVault {
  const dir = mkdtempSync(join(tmpdir(), 'tizhou-parity-'))
  const root = join(dir, 'vault')
  mkdirSync(join(root, 'xingce'), { recursive: true })
  mkdirSync(join(root, 'shenlun'), { recursive: true })

  let number = 0
  PARITY_CATEGORIES.forEach((category, categoryIndex) => {
    for (let index = 0; index < PARITY_PER_CATEGORY; index += 1) {
      number += 1
      const year = 2023 + (index % 2)
      const region = REGIONS[index % REGIONS.length]!
      const paper = `${year}年${region}公务员考试行测`
      writeFileSync(
        join(root, 'xingce', `q-${number}.md`),
        markdown(
          [
            'kind: question',
            `id: q-${number}`,
            'subject: xingce',
            `category: ${category}`,
            'type: single',
            `answer: ${'ABCD'[number % 4]}`,
            `difficulty: ${(number % 5) + 1}`,
            `year: ${year}`,
            `region: ${region}`,
            `paper: "${paper}"`,
            `tags: [${category}, 对等测试${categoryIndex}]`
          ],
          `# 题目\n\n第 ${number} 题：下列关于${category}知识点 ${number} 的说法正确的是。\n\nA. 选项甲\nB. 选项乙\nC. 选项丙\nD. 选项丁\n\n## 解析\n\n解析内容 ${number}：这是第 ${number} 题的解析。\n`
        ),
        'utf8'
      )
    }
  })
  for (let index = 1; index <= PARITY_SHENLUN_COUNT; index += 1) {
    writeFileSync(
      join(root, 'shenlun', `essay-${index}.md`),
      markdown(
        [
          'kind: question',
          `id: essay-${index}`,
          'subject: shenlun',
          `category: ${index % 2 ? '归纳概括' : '综合分析'}`,
          'type: essay',
          `answer: [要点一${index}, 要点二${index}]`,
          'difficulty: 3',
          'year: 2024',
          'region: 国考',
          'paper: "2024年国考申论"',
          'tags: [申论, 对等测试]'
        ],
        `# 题目\n\n请根据给定材料 ${index}，概括数字化治理的主要做法${index}。\n\n## 解析\n\n围绕要点一${index}与要点二${index}作答。\n`
      ),
      'utf8'
    )
  }
  writeFileSync(
    join(root, 'xingce', 'doc-method.md'),
    markdown(
      ['kind: knowledge', 'id: doc-xingce-method', 'subject: xingce', 'tags: [方法]'],
      '# 行测方法文档\n\n这是行测方法文档的正文，讲解速算技巧。\n'
    ),
    'utf8'
  )
  writeFileSync(
    join(root, 'xingce', 'doc-knowledge.md'),
    markdown(
      ['kind: knowledge', 'id: doc-xingce-knowledge', 'subject: xingce', 'tags: [知识]'],
      '# 行测知识文档\n\n这是行测知识文档的正文。\n'
    ),
    'utf8'
  )
  writeFileSync(
    join(root, 'shenlun', 'doc-figure.md'),
    markdown(
      ['kind: knowledge', 'id: doc-shenlun-method', 'subject: shenlun', 'tags: [方法]'],
      '# 申论方法文档\n\n这是申论方法文档的正文。\n'
    ),
    'utf8'
  )

  return {
    dir,
    root,
    remove: (relativePath) => rmSync(join(root, ...relativePath.split('/')), { force: true }),
    cleanup: () => rmSync(dir, { recursive: true, force: true })
  }
}
