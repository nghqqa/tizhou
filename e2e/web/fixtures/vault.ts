// 网页端 E2E 的题库夹具：在服务端共用的夹具（4 道带图题 + 1 篇文档）之上，
// 补足走通「刷题作答 → 错题本」所需的纯文字题、同材料连题与申论题。
// 文字题答案一律是 A，E2E 里点 B 就是稳定的「答错」
import { join } from 'node:path'
import {
  createFixtureVault,
  type FixtureVault
} from '../../../tests/support/server-bank-fixture'

function frontmatter(fields: Record<string, string | number>): string {
  return `---\n${Object.entries(fields)
    .map(([key, value]) => `${key}: ${value}`)
    .join('\n')}\n---\n`
}

function textQuestion(id: string, index: number): string {
  return (
    frontmatter({
      kind: 'question',
      id,
      subject: 'xingce',
      category: '言语理解',
      type: 'single',
      answer: 'A',
      difficulty: 1,
      tags: '[E2E]'
    }) +
    [
      '# 题目',
      '',
      `E2E 言语题 ${index}：下列句子中画线成语使用恰当的一项是？`,
      '',
      'A. 这篇文章立意高远，结尾处更是画龙点睛',
      'B. 他做事总是指鹿为马，深得大家信任',
      'C. 想靠熬夜一周补完全年进度，无异于缘木求鱼',
      'D. 形势早已变化，再用老办法无异于刻舟求剑',
      '',
      '## 解析',
      '',
      'E2E 解析：正确答案是 A。其余选项中的成语都与语境相悖。',
      ''
    ].join('\n')
  )
}

const LONG_MATERIAL = [
  '2023 年，某市实现地区生产总值 4860 亿元，比上年增长 5.6%。',
  '其中，第一产业增加值 320 亿元，增长 3.1%；第二产业增加值 1980 亿元，增长 4.8%；',
  '第三产业增加值 2560 亿元，增长 6.4%。三次产业结构为 6.6 : 40.7 : 52.7。',
  '',
  '全年完成一般公共预算收入 462 亿元，比上年增长 7.2%；一般公共预算支出 815 亿元，增长 5.9%。',
  '年末全市常住人口 912 万人，比上年末增加 6.3 万人，其中城镇常住人口 746 万人。',
  '常住人口城镇化率为 81.8%，比上年末提高 0.5 个百分点。',
  '',
  '全年居民消费价格比上年上涨 0.8%。工业生产者出厂价格下降 1.2%。',
  '全年社会消费品零售总额 3210 亿元，比上年增长 6.1%；',
  '固定资产投资比上年增长 3.4%，其中房地产开发投资下降 6.8%。',
  '进出口总额 1180 亿元，增长 2.3%。其中出口 760 亿元，增长 5.1%；进口 420 亿元，下降 2.4%。'
].join('\n')

function materialQuestion(id: string, index: number, groupOrder: number): string {
  return (
    frontmatter({
      kind: 'question',
      id,
      subject: 'xingce',
      category: '资料分析',
      type: 'single',
      answer: 'A',
      difficulty: 2,
      groupId: 'web-ziliao',
      groupOrder,
      tags: '[E2E]'
    }) +
    [
      '# 题目',
      '',
      index === 1
        ? 'E2E 资料题 1：2023 年该市第三产业增加值约占全市地区生产总值的：'
        : 'E2E 资料题 2：2023 年该市进出口总额同比增长约为：',
      '',
      'A. 一半左右',
      'B. 三成左右',
      'C. 两成左右',
      'D. 一成左右',
      '',
      '## 材料',
      '',
      LONG_MATERIAL,
      '',
      '## 解析',
      '',
      'E2E 解析：根据材料数据估算，正确答案是 A。',
      ''
    ].join('\n')
  )
}

function essayQuestion(id: string): string {
  return (
    frontmatter({
      kind: 'question',
      id,
      subject: 'shenlun',
      category: '申论概括',
      type: 'essay',
      difficulty: 2,
      tags: '[E2E]'
    }) +
    [
      '# 题目',
      '',
      'E2E 申论题：请根据给定资料，概括该市经济发展呈现的主要特点。',
      '',
      '要求：紧扣资料，概括准确，条理清晰，语言简洁，不超过 200 字。',
      '',
      '## 材料',
      '',
      LONG_MATERIAL,
      '',
      '## 解析',
      '',
      'E2E 解析：答题要点包括产业结构持续优化、内需稳步恢复、外贸保持韧性等方面。',
      ''
    ].join('\n')
  )
}

export interface WebVault extends FixtureVault {
  /** 题库发布产物的输出目录（位于夹具目录内，不在题库目录里） */
  bankDir: string
  dataDir: string
}

/** 建一个 E2E 题库：带图题、6 道言语题、一组同材料的两道资料分析、1 道申论题、1 篇文档。
 *  服务端共用夹具里的另外三道题在这里拿掉：它们没有选项，或者独自占着「资料分析」模块，
 *  会让随机抽题的结果不确定（E2E 需要稳定的题数与控件） */
export function createWebVault(): WebVault {
  const fixture = createFixtureVault()
  fixture.remove('xingce/q-plain.md')
  fixture.remove('xingce/q-edge.md')
  fixture.remove('xingce/group/set.md')
  for (let index = 1; index <= 6; index += 1) {
    fixture.write(`xingce/web-yanyu-${index}.md`, Buffer.from(textQuestion(`web-yanyu-${index}`, index), 'utf8'))
  }
  fixture.write('xingce/web-ziliao-1.md', Buffer.from(materialQuestion('web-ziliao-1', 1, 1), 'utf8'))
  fixture.write('xingce/web-ziliao-2.md', Buffer.from(materialQuestion('web-ziliao-2', 2, 2), 'utf8'))
  fixture.write('shenlun/web-shenlun-1.md', Buffer.from(essayQuestion('web-shenlun-1'), 'utf8'))
  return {
    ...fixture,
    bankDir: join(fixture.dir, 'bank'),
    dataDir: join(fixture.dir, 'data')
  }
}
