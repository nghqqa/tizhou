#!/usr/bin/env node
// 从三个公开考公知识/方法仓库提取并清洗行测方法、行测知识与跨模块规律文档，
// 按题舟契约写入 <vault>/xingce-knowledge/*.md（全部标注 subject: "xingce"，kind: method | knowledge | pattern）：
//   1. wookat/daan (knowledge/references, fupan, xiaop) — 花生十三体系行测手册、小P判断推理、图推/判断/言语复盘规律
//   2. Stepuuu/gongkao-lianxi (data/*.js) — 国考大纲九大题型三步法、七位名师微例题、16组易混成语、政治理论与常识精讲、排序规律
//   3. KeWang0622/kaogong-skill (skills/kaogong/references) — 行测考纲全景、时政五维分析框架、证据归因复测闭环

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync
} from 'node:fs'
import { join, resolve } from 'node:path'
import { argv, exit } from 'node:process'
import { DatabaseSync } from 'node:sqlite'
import matter from 'gray-matter'
import { loadExportedJsData, yamlQuote } from './lib/import-core.mjs'

function parseArgs(args) {
  const opts = {
    daan: '',
    stepuuu: '',
    kaogong: '',
    vault: '',
    sqlite: '',
    allowActiveFallback: false,
    dryRun: false
  }
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === '--dry-run') opts.dryRun = true
    else if (arg === '--daan') opts.daan = args[++i] ?? ''
    else if (arg === '--stepuuu') opts.stepuuu = args[++i] ?? ''
    else if (arg === '--kaogong') opts.kaogong = args[++i] ?? ''
    else if (arg === '--vault') opts.vault = args[++i] ?? ''
    else if (arg === '--sqlite') opts.sqlite = args[++i] ?? ''
    else if (arg === '--allow-active-fallback') opts.allowActiveFallback = true
  }
  return opts
}

function cleanPlainText(text) {
  return String(text ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[#>*_`[\]|~]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

export function extractSummary(markdownBody, fallbackTitle) {
  const lines = String(markdownBody ?? '')
    .replace(/\r\n/g, '\n')
    .split('\n')
  const picked = []
  let inCodeFence = false
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (line.startsWith('```')) {
      inCodeFence = !inCodeFence
      continue
    }
    if (inCodeFence) continue
    if (!line) {
      if (picked.length > 0) break
      continue
    }
    if (/^#{1,6}\s/.test(line) || /^[-*_]{3,}$/.test(line) || /^\|[-:\s|]+\|$/.test(line)) {
      if (picked.length > 0) break
      continue
    }
    const plain = cleanPlainText(line)
    if (plain) picked.push(plain)
    if (picked.join(' ').length >= 130) break
  }
  const summary = picked.join(' ').slice(0, 136).trim()
  if (summary) return summary
  return cleanPlainText(markdownBody).slice(0, 136).trim() || fallbackTitle
}

export function buildDocMarkdown({
  id,
  subject = 'xingce',
  kind,
  title,
  summary,
  tags,
  sourceLabel,
  body
}) {
  const normalizedBody = String(body ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/^(?:[ \t]*\n)+/, '')
    .trimEnd()

  return [
    '---',
    `id: ${yamlQuote(id)}`,
    `subject: ${yamlQuote(subject)}`,
    `kind: ${yamlQuote(kind)}`,
    `title: ${yamlQuote(title)}`,
    `summary: ${yamlQuote(summary)}`,
    `tags: ${JSON.stringify(tags)}`,
    `source: ${yamlQuote(sourceLabel)}`,
    'reviewStatus: "approved"',
    'generatedBy: "import-xingce-docs"',
    '---',
    '',
    normalizedBody,
    ''
  ].join('\n')
}

function stripFrontmatter(raw) {
  const text = String(raw ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
  if (!text.startsWith('---\n')) return text
  const end = text.indexOf('\n---\n', 4)
  return end >= 0 ? text.slice(end + 5) : text
}

/** 删去指定标题起的整个区块，直到下一个同级或更高级非代码块标题（含前导分隔线） */
export function removeMarkdownSection(text, headingRegex) {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  let inFence = false
  let start = -1
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim()
    if (trimmed.startsWith('```')) {
      inFence = !inFence
      continue
    }
    if (!inFence && headingRegex.test(lines[i])) {
      start = i
      break
    }
  }
  if (start < 0) return text
  const level = (lines[start].match(/^(#+)\s/) || ['', '##'])[1].length
  let end = lines.length
  inFence = false
  for (let i = start + 1; i < lines.length; i += 1) {
    const trimmed = lines[i].trim()
    if (trimmed.startsWith('```')) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const match = lines[i].match(/^(#+)\s/)
    if (match && match[1].length <= level) {
      end = i
      break
    }
  }
  const sliceStart = start > 0 && /^---+$/.test(lines[start - 1].trim()) ? start - 1 : start
  return [...lines.slice(0, sliceStart), ...lines.slice(end)].join('\n')
}

const MD_CROSSREF_TITLES = {
  '`panduan-tuili.md`': '《判断推理总体方法论（花生十三体系）》',
  '`panduan-guilv.md`': '《判断推理规律速查字典》',
  '`shuliang-guanxi.md`': '《数量关系总体策略与高频题型》',
  '`yanyu-lianjie.md`': '《言语理解与表达总体方法论（花生十三体系）》',
  '`yanyu-ciyu.md`': '《言语理解高频成语与实词辨析汇编》',
  '`ziliao-fenxi.md`': '《资料分析核心方法论（ABRX 四要素）》',
  '`ziliao-susuan.md`': '《资料分析速算方法进阶》'
}

function replaceDaanCrossRefs(text) {
  let out = text.replace(/\r\n/g, '\n')
  for (const [token, title] of Object.entries(MD_CROSSREF_TITLES)) {
    out = out.replaceAll(token, title)
  }
  return out
}

export function cleanDaanStrategy(raw) {
  let out = replaceDaanCrossRefs(raw)
  out = removeMarkdownSection(out, /^## 九、申论时间分配/)
  out = out.replace(/^## 十、真题示例/m, '## 九、真题示例')
  out = out.replace(/^## 十一、配套速记口诀/m, '## 十、配套速记口诀')
  return out
}

function cleanDaanZhentiShili(raw) {
  let out = replaceDaanCrossRefs(raw)
  out = out.replace(
    /^# 真题示例与实战解析（花生十三体系）/m,
    '# 行测各模块真题示例与实战解析（花生十三体系）'
  )
  out = removeMarkdownSection(out, /^## 五、申论真题示例/)
  out = out.replace(/^## 六、配套速记口诀/m, '## 五、配套速记口诀')
  out = out
    .replace(/^- \*\*申论\*\*：.*$/gm, '')
    .replace(/^- \*\*大作文\*\*：.*$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
  return out
}

function cleanDaanShizheng(raw) {
  return raw
    .replace(/\r\n/g, '\n')
    .replace('是常识判断和申论素材的"积累库"', '是行测常识判断与政治理论考前积累的核心手册')
}

function cleanDaanCuotiMuban(raw) {
  let out = raw.replace(/\r\n/g, '\n')
  out = removeMarkdownSection(out, /^### 3\.5 申论错题本/)
  out = out
    .replace(/^- 申论：XX 分\n?/gm, '')
    .replace(/^- 申论：XX → XX\n?/gm, '')
    .replace(/\n{3,}/g, '\n\n')
  return out
}

function cleanXiaopSkill(raw) {
  let out = stripFrontmatter(raw)
  out = out.replace(/^# 小P判断推理$/m, '# 小P判断推理考场破题总纲')
  out = out.replace(
    /按题型加载一份参考：\n\n[\s\S]*?只读与当前题型对应的文件，不要一次加载全部参考。/,
    [
      '按题型对照对应专项方法完成破题：',
      '- 形式逻辑、真假话、组合排列：先画确定范围并建立推理链条（见《形式逻辑与组合排列速解方法》）。',
      '- 加强削弱、因果、论证模型、逻辑谬误：先拆论据与论点并定位论证断点（见《论证推理与加强削弱方法》）。',
      '- 类比推理、定义判断：先造句定关系、先核硬性定义要件（见《类比推理与定义判断破题法》）。',
      '- 图形规律、拼合、六面体、视图截面：先判结构与观察优先级（见《图形规律、拼合与空间推理方法》）。'
    ].join('\n')
  )
  out = removeMarkdownSection(out, /^### 第六步：按考场格式作答/)
  return out.replace(/\n{3,}/g, '\n\n')
}

export function cleanFupanTuxing(raw) {
  let out = stripFrontmatter(raw)
  out = out.replace(
    /^> \[\[做题总纲\]\].*\n(?:>.*\n)*/m,
    '> 基于刘义恒 3+3 体系整理，适合每完成 10–20 道图形推理后复盘。\n'
  )
  out = removeMarkdownSection(out, /^## 三、归档体系（Obsidian文件结构）/)
  out = out.replace(
    /^## 四、积累体系（特征信号→条件反射）/m,
    '## 三、积累体系（特征信号→条件反射）'
  )
  out = out.replace(/^## 五、复盘频率建议/m, '## 四、复盘频率建议')
  out = out.replace(/\*此流程由 Hermes[\s\S]*$/m, '').trimEnd()
  return out.replace(/\n{3,}/g, '\n\n')
}

function cleanFupanPanduan(raw) {
  let out = stripFrontmatter(raw)
  out = out.replace(
    /^> \[\[做题总纲\]\].*\n(?:>.*\n)*/m,
    '> 基于判断推理论证与逻辑框架整理，适合每完成 20–40 道判断推理后复盘。\n'
  )
  out = removeMarkdownSection(out, /^## 五、错题记录格式/)
  out = out.replace(/^## 六、汇总复盘（练完一组后）/m, '## 五、汇总复盘（练完一组后）')
  out = removeMarkdownSection(out, /^## 七、归档路径/)
  out = out.replace(/^## 八、改进计划/m, '## 六、改进计划')
  out = out.replace(/\*此流程由 Hermes[\s\S]*$/m, '').trimEnd()
  return out.replace(/\n{3,}/g, '\n\n')
}

function cleanFupanYanyu(raw, orderPatterns) {
  let out = stripFrontmatter(raw)
  out = out.replace(
    /^> \[\[做题总纲\]\].*\n(?:>.*\n)*/m,
    '> 基于言语理解文段结构体系整理，适合每完成 15–25 道言语题后复盘。\n'
  )
  out = removeMarkdownSection(out, /^### 第三章 逻辑填空/)
  out = removeMarkdownSection(out, /^## 三、逐题复盘模板/)
  out = out.replace(/^## 四、汇总复盘（练完一组后）/m, '## 三、汇总复盘（练完一组后）')
  out = removeMarkdownSection(out, /^## 五、归档路径/)
  out = out.replace(/^## 六、复盘频率建议/m, '## 四、复盘频率建议')
  out = out.replace(/\*此流程由 Hermes[\s\S]*$/m, '').trimEnd()

  if (orderPatterns?.length) {
    out += [
      '',
      '---',
      '',
      '## 五、语句排序高频绑定线索（6条复盘清单）',
      '',
      ...orderPatterns.map((item, idx) => `${idx + 1}. **${item.title}**：${item.clue}`)
    ].join('\n')
  }
  return out.replace(/\n{3,}/g, '\n\n')
}

export function cleanKaogongXingce(raw) {
  return raw
    .replace(/\r\n/g, '\n')
    .replace(/🟢\s*/g, '')
    .replace(
      '[shizheng.md](shizheng.md)',
      '《时政热点五维分析框架与重点政策清单》（见行测知识中心）'
    )
    .replace(/\n*---\s*\n*> 返回 \[SKILL\.md\][\s\S]*$/m, '')
    .replace(/\n*> 返回 \[SKILL\.md\][\s\S]*$/m, '')
    .trimEnd()
}

function cleanKaogongShizheng(raw) {
  return raw
    .replace(/\r\n/g, '\n')
    .replace(
      /先明确用户所说“近期”的日期范围。[\s\S]*?下列为教学分析框架，不要求每个事件凑齐五个维度。/,
      '分析任何年度热点时，优先对照官方原文核对发布日期、文件名与适用周期，区分事实原文与命题切入角度；下面为通用的五维分析框架（按材料侧重取用，无需硬凑全部维度）。'
    )
    .replace(/\n*---\s*\n*> 返回 \[SKILL\.md\][\s\S]*$/m, '')
    .trimEnd()
}

function cleanKaogongReview(raw) {
  let out = raw
    .replace(/\r\n/g, '\n')
    .replace(/以下是本项目教学设计[\s\S]*?\n\n/, '')
    .replace(
      /短卡应包含足够恢复训练的题干或可访问来源[\s\S]*$/m,
      '短卡应包含足够恢复训练的题干或可访问来源，不能只留“第 3 题错了”。复盘完成后隔日、数日及一周后抽测变式题，检查同类失分点是否真正消除。'
    )
    .trimEnd()
  out = out.replace(
    /^# 错题复盘与学习记录\n+/m,
    '# 错题复盘与学习记录\n\n用可检验的作答证据区分知识缺口、审题遗漏、计算失误与方法熟练度，每次错题复盘落实一条纠正动作并用变式题复测确认。\n\n'
  )
  return out
}

function formatSources(sources) {
  if (!Array.isArray(sources) || !sources.length) return []
  return sources.map((src) => {
    const label = src.url ? `[${src.title}](${src.url})` : src.title
    return src.note ? `- ${label}：${src.note}` : `- ${label}`
  })
}

function formatStepuuuMethods(methods) {
  const lines = [
    '# 行测九大题型三步解题法与避坑对照',
    '',
    '对照 2027 年度国考公共科目笔试大纲拆分行测九大核心模块，提炼每类题型的可操作三步动作与高频失分陷阱，适合考前速览与方法查漏。',
    ''
  ]
  methods.forEach((m, index) => {
    lines.push(`## ${index + 1}. ${m.title}（${m.section}）`, '')
    lines.push(`> **一句话核心**：${m.summary}`, '')
    lines.push('**三步动作**：', ...m.steps.map((s, i) => `${i + 1}. ${s}`), '')
    lines.push(`- **常见避坑**：${m.pitfall}`, '')
    const srcs = formatSources(m.sources)
    if (srcs.length) {
      lines.push('**参考依据与扩展资料**：', ...srcs, '')
    }
  })
  return lines.join('\n').trimEnd()
}

function formatStepuuuTeachers(teacherNotes) {
  const lines = [
    '# 行测名师专题解法精选与微例题精讲',
    '',
    '整理七位行测名师代表性破题切入点，配套自编微例题直接验证动作落地，适合快速对照改善单题卡顿。',
    ''
  ]
  teacherNotes.forEach((item, index) => {
    lines.push(`## ${index + 1}. ${item.topic}（${item.name}）`, '')
    lines.push(`**方法要点**：${item.approach}`, '')
    lines.push(`**微例题演练**：${item.exercise}`, '')
    if (item.source) {
      const label = item.source.url
        ? `[${item.source.title}](${item.source.url})`
        : item.source.title
      lines.push(`> 参考出处：${label}${item.source.note ? `（${item.source.note}）` : ''}`, '')
    }
  })
  return lines.join('\n').trimEnd()
}

function formatStepuuuIdiomPairs(idiomPairs) {
  const lines = [
    '# 言语理解高频易混成语 16 组对照精析',
    '',
    '逻辑填空选词的关键不在于死背释义，而在于把近义成语放到可验证的具体场景中，明确适用对象、动作时机与语义侧重。',
    '',
    '| 序号 | 易混成语对照 | 核心区分点 |',
    '|---:|---|---|'
  ]
  idiomPairs.forEach((pair, idx) => {
    lines.push(`| ${idx + 1} | **${pair.a}** vs **${pair.b}** | ${pair.difference} |`)
  })
  lines.push('', '## 逐组语境对照与例句', '')
  idiomPairs.forEach((pair, idx) => {
    lines.push(`### ${idx + 1}. ${pair.a} vs ${pair.b}`, '')
    lines.push(`- **核心差异**：${pair.difference}`)
    lines.push(`- **语境例句**：${pair.example}`, '')
  })
  return lines.join('\n').trimEnd()
}

function formatStudyUnitsDoc(title, intro, units) {
  const lines = [`# ${title}`, '', intro, '']
  units.forEach((unit, idx) => {
    lines.push(`## ${idx + 1}. ${unit.title}`, '')
    lines.push('**核心要点**：', ...unit.points.map((p) => `- ${p}`), '')
    if (unit.pitfall) lines.push(`- **常见误区**：${unit.pitfall}`)
    if (unit.example) lines.push(`- **读题抓手**：${unit.example}`)
    const srcs = formatSources(unit.sources)
    if (srcs.length) lines.push('**权威依据**：', ...srcs)
    lines.push('')
  })
  return lines.join('\n').trimEnd()
}

function buildDaanMethodSpecs(daanDir) {
  const readRef = (rel) => readFileSync(join(daanDir, 'knowledge', rel), 'utf8')
  const specs = [
    {
      id: 'xc-doc-huasheng-strategy',
      outFile: 'xc-doc-huasheng-strategy.md',
      kind: 'method',
      title: '行测答题策略与套题复盘（花生十三体系）',
      tags: ['行测方法', '备考策略', '资料分析', '判断推理', '言语理解', '数量关系', '花生十三'],
      sourceLabel: 'wookat/daan (references/strategy)',
      body: cleanDaanStrategy(readRef('references/strategy.md'))
    },
    {
      id: 'xc-doc-huasheng-beikao',
      outFile: 'xc-doc-huasheng-beikao.md',
      kind: 'method',
      title: '行测系统备考计划与时间安排（3个月 / 1个月 / 在职 / 零基础）',
      tags: ['行测方法', '备考策略', '学习路径', '花生十三'],
      sourceLabel: 'wookat/daan (references/beikao-jihua)',
      body: replaceDaanCrossRefs(readRef('references/beikao-jihua.md'))
    },
    {
      id: 'xc-doc-huasheng-ziliao',
      outFile: 'xc-doc-huasheng-ziliao.md',
      kind: 'method',
      title: '资料分析核心方法论（ABRX 四要素体系）',
      tags: ['行测方法', '资料分析', '花生十三'],
      sourceLabel: 'wookat/daan (references/ziliao-fenxi)',
      body: replaceDaanCrossRefs(readRef('references/ziliao-fenxi.md'))
    },
    {
      id: 'xc-doc-huasheng-susuan',
      outFile: 'xc-doc-huasheng-susuan.md',
      kind: 'method',
      title: '资料分析速算方法进阶（截位直除 / 415 份数 / 假设分配）',
      tags: ['行测方法', '资料分析', '速算技巧', '花生十三'],
      sourceLabel: 'wookat/daan (references/ziliao-susuan)',
      body: replaceDaanCrossRefs(readRef('references/ziliao-susuan.md'))
    },
    {
      id: 'xc-doc-huasheng-zonghe',
      outFile: 'xc-doc-huasheng-zonghe.md',
      kind: 'method',
      title: '资料分析综合分析题专项突破',
      tags: ['行测方法', '资料分析', '综合分析', '花生十三'],
      sourceLabel: 'wookat/daan (references/ziliao-zonghe)',
      body: replaceDaanCrossRefs(readRef('references/ziliao-zonghe.md'))
    },
    {
      id: 'xc-doc-huasheng-panduan',
      outFile: 'xc-doc-huasheng-panduan.md',
      kind: 'method',
      title: '判断推理总体方法论（图推 / 定义 / 类比 / 逻辑）',
      tags: ['行测方法', '判断推理', '花生十三'],
      sourceLabel: 'wookat/daan (references/panduan-tuili)',
      body: replaceDaanCrossRefs(readRef('references/panduan-tuili.md'))
    },
    {
      id: 'xc-doc-huasheng-tuxing',
      outFile: 'xc-doc-huasheng-tuxing.md',
      kind: 'method',
      title: '图形推理专项突破（位置 / 样式 / 数量 / 立体）',
      tags: ['行测方法', '判断推理', '图形推理', '花生十三'],
      sourceLabel: 'wookat/daan (references/panduan-tuxing)',
      body: replaceDaanCrossRefs(readRef('references/panduan-tuxing.md'))
    },
    {
      id: 'xc-doc-huasheng-yanyu',
      outFile: 'xc-doc-huasheng-yanyu.md',
      kind: 'method',
      title: '言语理解与表达总体方法论（花生十三体系）',
      tags: ['行测方法', '言语理解', '花生十三'],
      sourceLabel: 'wookat/daan (references/yanyu-lianjie)',
      body: replaceDaanCrossRefs(readRef('references/yanyu-lianjie.md'))
    },
    {
      id: 'xc-doc-huasheng-yanyu-zx',
      outFile: 'xc-doc-huasheng-yanyu-zx.md',
      kind: 'method',
      title: '言语理解专项突破与提速技巧',
      tags: ['行测方法', '言语理解', '花生十三'],
      sourceLabel: 'wookat/daan (references/yanyu-zhuanxiang)',
      body: replaceDaanCrossRefs(readRef('references/yanyu-zhuanxiang.md'))
    },
    {
      id: 'xc-doc-huasheng-shuliang',
      outFile: 'xc-doc-huasheng-shuliang.md',
      kind: 'method',
      title: '数量关系方法论与十二类高频题型策略',
      tags: ['行测方法', '数量关系', '花生十三'],
      sourceLabel: 'wookat/daan (references/shuliang-guanxi)',
      body: replaceDaanCrossRefs(readRef('references/shuliang-guanxi.md'))
    },
    {
      id: 'xc-doc-huasheng-changshi',
      outFile: 'xc-doc-huasheng-changshi.md',
      kind: 'method',
      title: '常识判断备考策略与巧蒙排除技巧',
      tags: ['行测方法', '常识判断', '花生十三'],
      sourceLabel: 'wookat/daan (references/changshi-panduan)',
      body: replaceDaanCrossRefs(readRef('references/changshi-panduan.md'))
    },
    {
      id: 'xc-doc-huasheng-zhenti',
      outFile: 'xc-doc-huasheng-zhenti.md',
      kind: 'method',
      title: '行测各模块真题示例与实战解析（花生十三体系）',
      tags: ['行测方法', '真题示例', '资料分析', '数量关系', '言语理解', '判断推理', '花生十三'],
      sourceLabel: 'wookat/daan (references/zhenti-shili)',
      body: cleanDaanZhentiShili(readRef('references/zhenti-shili.md'))
    },
    // 小P判断推理体系
    {
      id: 'xc-doc-xiaop-overview',
      outFile: 'xc-doc-xiaop-overview.md',
      kind: 'method',
      title: '判断推理考场破题总纲与降级策略（小P体系）',
      tags: ['行测方法', '判断推理', '小P体系'],
      sourceLabel: 'wookat/daan (xiaop/SKILL)',
      body: cleanXiaopSkill(readRef('xiaop/SKILL.md'))
    },
    {
      id: 'xc-doc-xiaop-logic',
      outFile: 'xc-doc-xiaop-logic.md',
      kind: 'method',
      title: '形式逻辑与组合排列速解方法（小P体系）',
      tags: ['行测方法', '判断推理', '小P体系'],
      sourceLabel: 'wookat/daan (xiaop/formal-logic-arrangement)',
      body: stripFrontmatter(readRef('xiaop/formal-logic-arrangement.md'))
    },
    {
      id: 'xc-doc-xiaop-argument',
      outFile: 'xc-doc-xiaop-argument.md',
      kind: 'method',
      title: '论证推理、加强削弱与逻辑谬误（小P体系）',
      tags: ['行测方法', '判断推理', '小P体系'],
      sourceLabel: 'wookat/daan (xiaop/argumentation)',
      body: stripFrontmatter(readRef('xiaop/argumentation.md'))
    },
    {
      id: 'xc-doc-xiaop-analogy',
      outFile: 'xc-doc-xiaop-analogy.md',
      kind: 'method',
      title: '类比推理与定义判断破题法（小P体系）',
      tags: ['行测方法', '判断推理', '小P体系'],
      sourceLabel: 'wookat/daan (xiaop/analogy-definition)',
      body: stripFrontmatter(readRef('xiaop/analogy-definition.md'))
    },
    {
      id: 'xc-doc-xiaop-graphics',
      outFile: 'xc-doc-xiaop-graphics.md',
      kind: 'method',
      title: '图形规律、拼合与空间推理方法（小P体系）',
      tags: ['行测方法', '判断推理', '图形推理', '小P体系'],
      sourceLabel: 'wookat/daan (xiaop/graphics-spatial)',
      body: stripFrontmatter(readRef('xiaop/graphics-spatial.md'))
    }
  ]

  // kind: knowledge from daan
  specs.push(
    {
      id: 'xc-doc-huasheng-gongshi',
      outFile: 'xc-doc-huasheng-gongshi.md',
      kind: 'knowledge',
      title: '数量关系十大高频题型核心公式速查手册',
      tags: ['行测知识', '数量关系', '公式速查'],
      sourceLabel: 'wookat/daan (references/shuliang-gongshi)',
      body: replaceDaanCrossRefs(readRef('references/shuliang-gongshi.md'))
    },
    {
      id: 'xc-doc-huasheng-ciyu',
      outFile: 'xc-doc-huasheng-ciyu.md',
      kind: 'knowledge',
      title: '言语理解高频成语与实词辨析汇编（200+成语 / 100+实词）',
      tags: ['行测知识', '言语理解', '成语辨析'],
      sourceLabel: 'wookat/daan (references/yanyu-ciyu)',
      body: replaceDaanCrossRefs(readRef('references/yanyu-ciyu.md'))
    },
    {
      id: 'xc-doc-huasheng-shizheng',
      outFile: 'xc-doc-huasheng-shizheng.md',
      kind: 'knowledge',
      title: '时政热点与文史地理法律常识汇编',
      tags: ['行测知识', '常识判断', '时政热点'],
      sourceLabel: 'wookat/daan (references/shizheng-redian)',
      body: cleanDaanShizheng(readRef('references/shizheng-redian.md'))
    }
  )

  return specs
}

export async function runImportXingceDocs(opts) {
  const daanDir = resolve(opts.daan)
  const stepuuuDir = resolve(opts.stepuuu)
  const kaogongDir = resolve(opts.kaogong)
  const vaultDir = resolve(opts.vault)

  for (const [label, dir] of [
    ['--daan', daanDir],
    ['--stepuuu', stepuuuDir],
    ['--kaogong', kaogongDir],
    ['--vault', vaultDir]
  ]) {
    if (!existsSync(dir)) throw new Error(`${label} 目录不存在：${dir}`)
  }

  const readStepuuuData = (rel, exportName) =>
    loadExportedJsData(join(stepuuuDir, 'data', rel), [exportName])[exportName]
  const methods = readStepuuuData('methods.js', 'methods')
  const teacherNotes = readStepuuuData('teachers.js', 'teacherNotes')
  const idiomPairs = readStepuuuData('idiom-lab.js', 'idiomPairs')
  const orderPatterns = readStepuuuData('order-lab.js', 'orderPatterns')
  const knowledgeUnits = readStepuuuData('knowledge-study.js', 'knowledgeUnits')
  const politicsUnits = readStepuuuData('politics-study.js', 'politicsUnits')

  const readDaan = (rel) => readFileSync(join(daanDir, 'knowledge', rel), 'utf8')
  const readKg = (rel) => readFileSync(join(kaogongDir, 'skills/kaogong/references', rel), 'utf8')

  const pickKnowledge = (topicIds) =>
    knowledgeUnits.filter((unit) => topicIds.includes(unit.topicId))
  const pickPolitics = (topicIds) => politicsUnits.filter((unit) => topicIds.includes(unit.topicId))

  const docSpecs = [
    ...buildDaanMethodSpecs(daanDir),

    // Stepuuu & Kaogong-skill (method)
    {
      id: 'xc-doc-stepuuu-methods',
      outFile: 'xc-doc-stepuuu-methods.md',
      kind: 'method',
      title: '行测九大题型三步解题法与避坑对照（大纲版）',
      tags: ['行测方法', '备考策略', '言语理解', '判断推理', '数量关系', '资料分析'],
      sourceLabel: 'Stepuuu/gongkao-lianxi (MIT)',
      body: formatStepuuuMethods(methods)
    },
    {
      id: 'xc-doc-stepuuu-teachers',
      outFile: 'xc-doc-stepuuu-teachers.md',
      kind: 'method',
      title: '行测名师专题解法精选与微例题精讲（7位名师）',
      tags: ['行测方法', '名师精选', '言语理解', '数量关系', '判断推理', '资料分析'],
      sourceLabel: 'Stepuuu/gongkao-lianxi (MIT)',
      body: formatStepuuuTeachers(teacherNotes)
    },
    {
      id: 'xc-doc-kaogong-xingce',
      outFile: 'xc-doc-kaogong-xingce.md',
      kind: 'method',
      title: '行测六大模块考纲结构与训练全景参考',
      tags: ['行测方法', '备考策略', '政治理论'],
      sourceLabel: 'KeWang0622/kaogong-skill (MIT)',
      body: cleanKaogongXingce(readKg('xingce.md'))
    },

    // Stepuuu & Kaogong-skill (knowledge)
    {
      id: 'xc-doc-kaogong-shizheng',
      outFile: 'xc-doc-kaogong-shizheng.md',
      kind: 'knowledge',
      title: '时政热点五维分析框架与重点政策文件清单',
      tags: ['行测知识', '政治理论', '时政热点'],
      sourceLabel: 'KeWang0622/kaogong-skill (MIT)',
      body: cleanKaogongShizheng(readKg('shizheng.md'))
    },
    {
      id: 'xc-doc-stepuuu-idiom-pairs',
      outFile: 'xc-doc-stepuuu-idiom-pairs.md',
      kind: 'knowledge',
      title: '高频易混成语辨析 16 组对照表（含语境例句）',
      tags: ['行测知识', '言语理解', '成语辨析'],
      sourceLabel: 'Stepuuu/gongkao-lianxi (MIT)',
      body: formatStepuuuIdiomPairs(idiomPairs)
    },
    {
      id: 'xc-doc-stepuuu-politics-theory',
      outFile: 'xc-doc-stepuuu-politics-theory.md',
      kind: 'knowledge',
      title: '政治理论精讲（上）：方法论、全过程人民民主与党史坐标',
      tags: ['行测知识', '政治理论', '党史党建'],
      sourceLabel: 'Stepuuu/gongkao-lianxi (MIT)',
      body: formatStudyUnitsDoc(
        '政治理论精讲（上）：方法论、全过程人民民主与党史坐标',
        '依据党的二十大报告、二十届三中全会《决定》、宪法及三个历史决议原文整理核心概念与命题辨析抓手。',
        pickPolitics(['methodology', 'democracy', 'party-history'])
      )
    },
    {
      id: 'xc-doc-stepuuu-politics-economy',
      outFile: 'xc-doc-stepuuu-politics-economy.md',
      kind: 'knowledge',
      title: '政治理论精讲（下）：新发展理念、新质生产力与分配格局',
      tags: ['行测知识', '政治理论', '经济政策'],
      sourceLabel: 'Stepuuu/gongkao-lianxi (MIT)',
      body: formatStudyUnitsDoc(
        '政治理论精讲（下）：新发展理念、新质生产力与分配格局',
        '依据中央文件及权威讲话原文整理高质量发展、新发展格局、新质生产力、三次分配与共同富裕等高频考点辨析。',
        pickPolitics(['development', 'economic-policy'])
      )
    },
    {
      id: 'xc-doc-stepuuu-law',
      outFile: 'xc-doc-stepuuu-law.md',
      kind: 'knowledge',
      title: '常识精讲 · 法律核心考点（宪法 / 民法典 / 行政处罚法）',
      tags: ['行测知识', '常识判断', '法律常识'],
      sourceLabel: 'Stepuuu/gongkao-lianxi (MIT)',
      body: formatStudyUnitsDoc(
        '常识精讲 · 法律核心考点（宪法 / 民法典 / 行政处罚法）',
        '对照《宪法》2018年修正文本、《民法典》与 2021 年修订《行政处罚法》整理权限边界、行为能力与处罚适用规则。',
        pickKnowledge(['law'])
      )
    },
    {
      id: 'xc-doc-stepuuu-econ',
      outFile: 'xc-doc-stepuuu-econ.md',
      kind: 'knowledge',
      title: '常识精讲 · 宏观经济与货币政策（GDP / 降准与流动性）',
      tags: ['行测知识', '常识判断', '经济常识'],
      sourceLabel: 'Stepuuu/gongkao-lianxi (MIT)',
      body: formatStudyUnitsDoc(
        '常识精讲 · 宏观经济与货币政策（GDP / 降准与流动性）',
        '依据国家统计局与央行公开解读整理名义增速、实际增速、货币政策工具与传导口径。',
        pickKnowledge(['economics'])
      )
    },
    {
      id: 'xc-doc-stepuuu-tech-earth',
      outFile: 'xc-doc-stepuuu-tech-earth.md',
      kind: 'knowledge',
      title: '常识精讲 · 科技与地理常识（卫星轨道 / 数字签名 / 昼夜潮汐）',
      tags: ['行测知识', '常识判断', '科技地理'],
      sourceLabel: 'Stepuuu/gongkao-lianxi (MIT)',
      body: formatStudyUnitsDoc(
        '常识精讲 · 科技与地理常识（卫星轨道 / 数字签名 / 昼夜潮汐）',
        '结合航天轨道、密码学数字签名及地球自转公转、潮汐海流机理，梳理易混常识命题条件。',
        pickKnowledge(['earth-space', 'technology'])
      )
    },
    {
      id: 'xc-doc-stepuuu-science',
      outFile: 'xc-doc-stepuuu-science.md',
      kind: 'knowledge',
      title: '常识精讲 · 理化生基础规律（热学电路 / 氧化还原 / 光合遗传）',
      tags: ['行测知识', '常识判断', '理化生常识'],
      sourceLabel: 'Stepuuu/gongkao-lianxi (MIT)',
      body: formatStudyUnitsDoc(
        '常识精讲 · 理化生基础规律（热学电路 / 氧化还原 / 光合遗传）',
        '围绕热力学、串并联电路、物态与化学变化、氧化还原及光合呼吸、孟德尔遗传整理常考机制辨析。',
        pickKnowledge(['physics', 'chemistry', 'life-science'])
      )
    },
    {
      id: 'xc-doc-stepuuu-culture',
      outFile: 'xc-doc-stepuuu-culture.md',
      kind: 'knowledge',
      title: '常识精讲 · 世界遗产、长城遗存与古典文学',
      tags: ['行测知识', '常识判断', '文史常识'],
      sourceLabel: 'Stepuuu/gongkao-lianxi (MIT)',
      body: formatStudyUnitsDoc(
        '常识精讲 · 世界遗产、长城遗存与古典文学',
        '参考联合国教科文组织遗产公约及教学资料，梳理文化遗产与非遗辨析、长城年代脉络与名篇结构。',
        pickKnowledge(['history-culture', 'literature'])
      )
    },

    // Pattern Center (kind: pattern -> /patterns)
    {
      id: 'xc-pat-panduan-guilv',
      outFile: 'xc-pat-panduan-guilv.md',
      kind: 'pattern',
      title: '判断推理规律速查字典（图推 / 定义 / 类比 / 逻辑）',
      tags: ['规律中心', '判断推理', '图形推理', '速查字典'],
      sourceLabel: 'wookat/daan (references/panduan-guilv)',
      body: replaceDaanCrossRefs(readDaan('references/panduan-guilv.md'))
    },
    {
      id: 'xc-pat-fupan-tuxing',
      outFile: 'xc-pat-fupan-tuxing.md',
      kind: 'pattern',
      title: '图形推理 10 秒「六眼顺序」与特征信号条件反射表',
      tags: ['规律中心', '图形推理', '判断推理', '错题复盘'],
      sourceLabel: 'wookat/daan (fupan/图推复盘流程)',
      body: cleanFupanTuxing(readDaan('fupan/图推复盘流程.md'))
    },
    {
      id: 'xc-pat-fupan-panduan',
      outFile: 'xc-pat-fupan-panduan.md',
      kind: 'pattern',
      title: '判断推理复盘三问、四大错因与高频秒杀规律',
      tags: ['规律中心', '判断推理', '错题复盘'],
      sourceLabel: 'wookat/daan (fupan/判断推理复盘流程)',
      body: cleanFupanPanduan(readDaan('fupan/判断推理复盘流程.md'))
    },
    {
      id: 'xc-pat-fupan-yanyu',
      outFile: 'xc-pat-fupan-yanyu.md',
      kind: 'pattern',
      title: '言语理解文段结构图谱、三大错因与语句排序绑定规律',
      tags: ['规律中心', '言语理解', '错题复盘'],
      sourceLabel: 'wookat/daan + Stepuuu/gongkao-lianxi',
      body: cleanFupanYanyu(readDaan('fupan/言语复盘流程.md'), orderPatterns)
    },
    {
      id: 'xc-pat-huasheng-cuoti',
      outFile: 'xc-pat-huasheng-cuoti.md',
      kind: 'pattern',
      title: '行测全模块错题归因维度与周期复盘模板',
      tags: ['规律中心', '错题复盘', '方法模板'],
      sourceLabel: 'wookat/daan (references/cuoti-muban)',
      body: cleanDaanCuotiMuban(readDaan('references/cuoti-muban.md'))
    },
    {
      id: 'xc-pat-kaogong-review',
      outFile: 'xc-pat-kaogong-review.md',
      kind: 'pattern',
      title: '基于作答证据的六维错因诊断与变式复测闭环',
      tags: ['规律中心', '错题复盘', '方法模板'],
      sourceLabel: 'KeWang0622/kaogong-skill (MIT)',
      body: cleanKaogongReview(readKg('review.md'))
    }
  ]

  const outDir = join(vaultDir, 'xingce-knowledge')
  const docs = docSpecs.map((spec) => {
    const body = spec.body.replace(/\r\n/g, '\n').trim()
    const summary = extractSummary(body, spec.title)
    const markdown = buildDocMarkdown({
      id: spec.id,
      subject: 'xingce',
      kind: spec.kind,
      title: spec.title,
      summary,
      tags: spec.tags,
      sourceLabel: spec.sourceLabel,
      body
    })
    const parsed = matter(markdown)
    return {
      ...spec,
      subject: 'xingce',
      summary,
      markdown,
      parsedContent: parsed.content.trim(),
      filePath: join(outDir, spec.outFile),
      chars: body.length
    }
  })

  // 检查遗留问题：重复 ID、空正文、残余 Obsidian wikilink 或未声明相对链接
  const idSet = new Set()
  const issues = []
  for (const doc of docs) {
    if (idSet.has(doc.id)) issues.push(`重复 ID: ${doc.id}`)
    idSet.add(doc.id)
    if (doc.chars < 200) issues.push(`正文过短 (${doc.chars}): ${doc.id}`)
    const wikiHits = doc.parsedContent.match(/\[\[[^\]]+\]\]/g)
    if (wikiHits) issues.push(`${doc.id} 残余 wiki 链接: ${wikiHits.join(', ')}`)
    const relImgHits = doc.parsedContent.match(/!\[[^\]]*\]\((?!https?:\/\/)[^)]+\)/g)
    if (relImgHits) issues.push(`${doc.id} 含相对图片引用: ${relImgHits.join(', ')}`)
    const relLinkHits = doc.parsedContent.match(/\[[^\]]*\]\((?!https?:\/\/|#)[^)]+\)/g)
    if (relLinkHits) issues.push(`${doc.id} 含相对链接: ${relLinkHits.join(', ')}`)
  }
  if (issues.length) {
    throw new Error(`行测文档质量预检未通过：\n- ${issues.join('\n- ')}`)
  }

  const byKind = { method: 0, knowledge: 0, pattern: 0 }
  for (const doc of docs) byKind[doc.kind] += 1

  let sqliteSynced = 0
  if (!opts.dryRun) {
    mkdirSync(outDir, { recursive: true })
    // 清理旧版同类脚本曾写入的失效文件（保留非本批产物以外的清理需求可在此增补）
    const keepNames = new Set(docs.map((d) => d.outFile))
    for (const existing of readdirSync(outDir)) {
      if (existing.startsWith('xc-') && existing.endsWith('.md') && !keepNames.has(existing)) {
        throw new Error(`目标目录存在未预期的旧文档 ${existing}，请先人工核对`)
      }
    }
    for (const doc of docs) {
      const tmpPath = `${doc.filePath}.tmp`
      writeFileSync(tmpPath, doc.markdown, 'utf8')
      renameSync(tmpPath, doc.filePath)
    }

    if (opts.sqlite) {
      const sqlitePath = resolve(opts.sqlite)
      if (!existsSync(sqlitePath)) throw new Error(`未找到 workbench.sqlite：${sqlitePath}`)
      const wb = new DatabaseSync(sqlitePath)
      wb.exec('PRAGMA busy_timeout = 5000;')
      const norm = (p) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p))
      const allVaults = wb.prepare('SELECT id, path, active FROM vault_registry').all()
      const vaultRow =
        allVaults.find((r) => norm(String(r.path)) === norm(vaultDir)) ??
        (opts.allowActiveFallback ? allVaults.find((r) => Number(r.active) === 1) : undefined)
      if (!vaultRow) {
        wb.close()
        throw new Error(`workbench.sqlite 中未找到匹配的 vault_registry 记录（目标：${vaultDir}）`)
      }
      const activeVaultId = String(vaultRow.id)
      const nowIso = new Date().toISOString()
      const existingRows = new Map(
        wb
          .prepare(
            'SELECT id, subject, kind, title, summary, content, tags_json, file_path, indexed_at FROM documents WHERE vault_id = ?'
          )
          .all(activeVaultId)
          .map((r) => [String(r.id), r])
      )
      const upsert = wb.prepare(
        `INSERT OR REPLACE INTO documents(
           id, vault_id, subject, kind, title, summary, content, tags_json, file_path, indexed_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      wb.exec('BEGIN IMMEDIATE')
      try {
        for (const doc of docs) {
          const fullId = `${activeVaultId}:${doc.id}`
          const tagsJson = JSON.stringify(doc.tags)
          const prev = existingRows.get(fullId)
          const unchanged =
            prev &&
            prev.subject === doc.subject &&
            prev.kind === doc.kind &&
            prev.title === doc.title &&
            prev.summary === doc.summary &&
            prev.content === doc.parsedContent &&
            prev.tags_json === tagsJson &&
            prev.file_path === doc.filePath
          if (unchanged) continue
          upsert.run(
            fullId,
            activeVaultId,
            doc.subject,
            doc.kind,
            doc.title,
            doc.summary,
            doc.parsedContent,
            tagsJson,
            doc.filePath,
            nowIso
          )
          sqliteSynced += 1
        }
        if (sqliteSynced > 0) {
          const countRow = wb
            .prepare('SELECT COUNT(*) AS cnt FROM documents WHERE vault_id = ?')
            .get(activeVaultId)
          wb.prepare(
            'UPDATE vault_registry SET document_count = ?, last_indexed_at = ? WHERE id = ?'
          ).run(Number(countRow?.cnt ?? 0), nowIso, activeVaultId)
        }
        wb.exec('COMMIT')
      } catch (error) {
        wb.exec('ROLLBACK')
        throw error
      } finally {
        wb.close()
      }
    }
  }

  return {
    dryRun: opts.dryRun,
    outDir,
    totalDocs: docs.length,
    byKind,
    sqliteSynced,
    samples: docs.map((d) => ({
      id: d.id,
      kind: d.kind,
      title: d.title,
      chars: d.chars,
      tags: d.tags,
      summary: d.summary
    }))
  }
}

const isDirectMain =
  import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, '/')}` ||
  process.argv[1]?.endsWith('import-xingce-docs.mjs')

if (isDirectMain) {
  const opts = parseArgs(argv.slice(2))
  if (!opts.daan || !opts.stepuuu || !opts.kaogong || !opts.vault) {
    console.error(
      '用法: node tools/import-xingce-docs.mjs --daan <daan目录> --stepuuu <gongkao-lianxi目录> --kaogong <kaogong-skill目录> --vault <题库根目录> [--sqlite <workbench.sqlite>] [--dry-run]'
    )
    exit(1)
  }
  const summary = await runImportXingceDocs(opts)
  console.log(JSON.stringify(summary, null, 2))
}
