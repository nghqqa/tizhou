#!/usr/bin/env node
// 题库高质量扩容与申论修补工具（零 LLM API 费用，幂等、可 --dry-run 预演）：
//   1. 申论原位修补 + 净增入库（源自 ProfessorZhi/gwy-zhenti 934 份申论真题）：
//      - 高置信匹配既有 kgst-sl-* / kg-sl-* 题目并原位升级残缺材料、残损题干、缺失参考答案与解析（保留原 ID 与用户作答历史）；
//      - 将未收录的净增申论真题写入 <vault>/gwy-zhenti-shenlun/（含配图资产拷贝）。
//   2. 行测净增入库 + 联考卷次 papers 回填（源自 ProfessorZhi/gwy-zhenti 735 份行测真题）：
//      - 跨库严格/宽松/资料题干三级去重，跳过官方标注未对齐的待核题号与占位缺题；
//      - 完整提取材料组（groupId / groupOrder）、多选题、题图/选项图，写入 <vault>/gwy-zhenti-xingce/；
//      - 向既有重叠原题安全回填 { paper, order }，补全真题原卷模考的整卷题量。
//   3. LogiQA 2.0 中文版逻辑/阅读题净增入库（源自 Stepuuu/gongkao-lianxi/data/open-bank.js，CC BY-NC-SA 4.0）：
//      - 清洗首字误植标点与「下面？项」OCR 错字，跨库去重后写入 <vault>/logiqa2-zh/。

import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { argv, exit } from 'node:process'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import matter from 'gray-matter'
import {
  looseSignature,
  questionMarkdown,
  questionSignature,
  stripPunct
} from './lib/import-core.mjs'
import { classifyXzShenlunType, normalizeXzRegion } from './direct-import.mjs'
import { inspectShenlunMaterialQuality, normalizeShenlunText } from '../src/shared/shenlun.ts'
import { normalizeXingceModule } from '../src/shared/study-constants.ts'

// 北京 2025 行测中来源明确标注“答案与题面尚未逐题锚定”的 18 道待核题号，按安全策略跳过
const BEIJING_2025_UNVERIFIED_NUMS = new Set([
  1, 6, 7, 8, 9, 15, 23, 25, 26, 27, 28, 31, 67, 68, 69, 70, 71, 78
])

const ALLOWED_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.jfif', '.gif', '.webp'])

function parseArgs(args) {
  const opts = {
    gwy: '',
    openbank: '',
    vault: '',
    catalog: '',
    dryRun: false,
    report: ''
  }
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === '--dry-run') opts.dryRun = true
    else if (arg === '--gwy') opts.gwy = args[++i] ?? ''
    else if (arg === '--openbank') opts.openbank = args[++i] ?? ''
    else if (arg === '--vault') opts.vault = args[++i] ?? ''
    else if (arg === '--catalog') opts.catalog = args[++i] ?? ''
    else if (arg === '--report') opts.report = args[++i] ?? ''
  }
  return opts
}

function sha1(text) {
  return createHash('sha1').update(text).digest('hex')
}

function normReg(raw) {
  const t = String(raw ?? '').trim()
  if (!t) return ''
  if (/国考|国家公务员|中央机关/.test(t)) return '国考'
  return t.replace(/(?:省|市|自治区|回族|维吾尔|壮族)$/g, '')
}

function diceBigrams(a, b) {
  if (a.length < 4 || b.length < 4) return 0
  const setA = new Set()
  for (let i = 0; i < a.length - 1; i += 1) setA.add(a.slice(i, i + 2))
  const setB = new Set()
  for (let i = 0; i < b.length - 1; i += 1) setB.add(b.slice(i, i + 2))
  let hit = 0
  for (const bg of setA) if (setB.has(bg)) hit += 1
  return (2 * hit) / (setA.size + setB.size)
}

/** 构造可拷贝并重写的本地图片句柄；若未落盘仅在 dryRun 时返回确定性虚拟路径 */
function createAssetCopier({ dryRun }) {
  const hashBySrc = new Map()
  let copiedCount = 0
  let missingCount = 0
  const missingSamples = []

  function rewriteMarkdownImages(text, paperDir, assetsOutDir) {
    if (!text) return ''
    const convertOne = (rawSrc, alt = '') => {
      const cleanSrc = String(rawSrc ?? '')
        .split(/[?#]/, 1)[0]
        .trim()
      if (!cleanSrc || /^https?:\/\/|^data:/i.test(cleanSrc)) return null
      let decodedSrc = cleanSrc
      try {
        decodedSrc = decodeURIComponent(cleanSrc)
      } catch {
        // 保持原始相对路径尝试定位
      }
      const absSrc = resolve(paperDir, decodedSrc)
      if (!existsSync(absSrc)) {
        missingCount += 1
        if (missingSamples.length < 15) missingSamples.push(`${paperDir} -> ${cleanSrc}`)
        return ''
      }
      let ext = extname(absSrc).toLowerCase()
      if (!ALLOWED_IMAGE_EXTS.has(ext)) {
        return ''
      }
      let hashedName = hashBySrc.get(absSrc)
      if (!hashedName) {
        const buf = readFileSync(absSrc)
        const hex = createHash('sha1').update(buf).digest('hex')
        hashedName = `${hex}${ext}`
        hashBySrc.set(absSrc, hashedName)
      }
      if (!dryRun) {
        const dest = join(assetsOutDir, hashedName)
        if (!existsSync(dest)) {
          mkdirSync(assetsOutDir, { recursive: true })
          copyFileSync(absSrc, dest)
          copiedCount += 1
        }
      }
      return `![${alt}](assets/${hashedName})`
    }

    let out = String(text)
    out = out.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (full, alt, src) => {
      const replaced = convertOne(src, alt)
      return replaced === null ? full : replaced
    })
    out = out.replace(/<img\b[^>]*src=["']([^"']+)["'][^>]*>/gi, (full, src) => {
      const altMatch = full.match(/alt=["']([^"']*)["']/i)
      const replaced = convertOne(src, altMatch?.[1] ?? '')
      return replaced === null ? '' : `\n${replaced}\n`
    })
    return out
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  }

  return {
    rewriteMarkdownImages,
    stats: () => ({ copiedCount, uniqueAssets: hashBySrc.size, missingCount, missingSamples })
  }
}

function extractDetails(blockText) {
  const m = blockText.match(/<details>\s*<summary>([\s\S]*?)<\/summary>([\s\S]*?)<\/details>/i)
  if (!m) return { beforeDetails: blockText.trim(), detailsBody: '' }
  return {
    beforeDetails: (blockText.slice(0, m.index) + blockText.slice(m.index + m[0].length)).trim(),
    detailsBody: m[2].trim()
  }
}

function parseAnswerAndExp(detailsBody) {
  if (!detailsBody || /\*\*答案状态\*\*[：:]\s*unknown/i.test(detailsBody)) {
    return { answerText: '', explanationText: '', unknown: true, kaodian: '' }
  }
  const lines = detailsBody.split(/\r?\n/)
  let mode = ''
  const ansLines = []
  const expLines = []
  let kaodian = ''

  for (const line of lines) {
    const t = line.trim()
    if (/^\*\*(?:参考)?答案(?:（[^）]*）)?\*\*(?:[：:]\s*(.*))?$/.test(t)) {
      mode = 'ans'
      const inline = t.replace(/^\*\*(?:参考)?答案(?:（[^）]*）)?\*\*[：:]?\s*/, '').trim()
      if (inline) ansLines.push(inline)
      continue
    }
    if (/^\*\*(?:官方)?解析(?:（[^）]*）)?\*\*(?:[：:]\s*(.*))?$/.test(t)) {
      mode = 'exp'
      const inline = t.replace(/^\*\*(?:官方)?解析(?:（[^）]*）)?\*\*[：:]?\s*/, '').trim()
      if (inline) expLines.push(inline)
      continue
    }
    if (/^\*\*考点\*\*[：:]/.test(t)) {
      kaodian = t.replace(/^\*\*考点\*\*[：:]\s*/, '').trim()
      continue
    }
    if (/^\*\*来源\*\*[：:]/.test(t)) {
      continue
    }
    if (t.includes('粉笔对本题只提供解析视频入口') || t.includes('会员推广位')) {
      continue
    }
    if (mode === 'ans') ansLines.push(line)
    else if (mode === 'exp') expLines.push(line)
  }

  return {
    answerText: ansLines.join('\n').trim(),
    explanationText: expLines.join('\n').trim(),
    unknown: false,
    kaodian
  }
}

function parseGwyHeadTitle(content, fm, entry) {
  const h1 = content.match(/^#\s+(.+)$/m)?.[1]?.trim()
  if (h1) return h1.replace(/\s+/g, ' ')
  const year = fm['年份'] || entry.year || ''
  const area = fm['地区'] || entry.area || ''
  const subj = fm['科目'] || entry.subject || ''
  const variant = fm['卷型'] || entry.paper_type || ''
  return `${year}年${area === '国考' ? '国家' : area}公务员录用考试《${subj}》题${variant ? `（${variant}）` : ''}`
}

function parseGwyXingceOptions(beforeDetails) {
  const lines = beforeDetails.split('\n')
  const opts = []
  const stemLines = []
  let curOpt = null

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i]
    // 支持 `- **A**. ...`、`**A**. ...`、`A. ...`、`A．...`、`A、...`
    const mBold = rawLine.match(/^\s*(?:-\s+)?\*\*([A-H])\*\*(?:\s*[.、．:]\s*|\s+)(.*)$/)
    const mPlain = rawLine.match(
      /^\s*([A-H])(?:\s*[.．]\s*(?!\d)|\s*、\s*(?![A-H]\s*[、,，与和]))(.*)$/
    )
    const m = mBold || mPlain
    if (m) {
      const key = m[1].toUpperCase()
      const expectedNext =
        opts.length === 0 ? 'A' : String.fromCharCode(opts[opts.length - 1].key.charCodeAt(0) + 1)
      if (key === expectedNext) {
        if (opts.length === 0 && !mBold) {
          // 防题干首句写 `A、B两架飞机...` 被误当成选项 A：
          // 如果后续还有 B 之前出现了另一个以 `A.`/`A、` 开头的真选项行，或全文压根没有 B 选项行，就当正文处理
          const rest = lines.slice(i + 1)
          const bIdx = rest.findIndex((nl) => /^\s*(?:-\s+)?(?:\*\*)?B(?:\*\*)?\s*[.．、]/.test(nl))
          if (bIdx < 0) {
            stemLines.push(rawLine)
            continue
          }
          const laterA = rest
            .slice(0, bIdx)
            .some((nl) => /^\s*(?:-\s+)?(?:\*\*)?A(?:\*\*)?\s*[.．、]/.test(nl))
          if (laterA) {
            stemLines.push(rawLine)
            continue
          }
        }
        curOpt = { key, text: (m[2] || '').replace(/\s*✅\s*$/, '').trim() }
        opts.push(curOpt)
        continue
      }
    }
    if (curOpt) curOpt.text = (curOpt.text + '\n' + rawLine).trim()
    else stemLines.push(rawLine)
  }

  // 兜底：GFM 表格形式的选项（如 `| A. 选项一 | ... |`）
  if (opts.length < 2) {
    const tOpts = []
    const tStem = []
    for (const rawLine of lines) {
      const tm = rawLine.match(/^\|\s*([A-H])[.、．]\s*(.+?)\s*\|$/)
      if (tm) {
        const key = tm[1].toUpperCase()
        const expected =
          tOpts.length === 0
            ? 'A'
            : String.fromCharCode(tOpts[tOpts.length - 1].key.charCodeAt(0) + 1)
        if (key === expected) {
          tOpts.push({ key, text: tm[2].replace(/\s*\|\s*/g, ' | ').trim() })
          continue
        }
      }
      tStem.push(rawLine)
    }
    if (tOpts.length >= 2) {
      return { stem: tStem.join('\n').trim(), opts: tOpts }
    }
  }

  return { stem: stemLines.join('\n').trim(), opts }
}

/** 支持题干/选项图文混排与纯图片选项格式归一化 */
function normalizeOptionWithAssets(opt, paperDir, assetsOutDir, copier) {
  const rewritten = copier.rewriteMarkdownImages(opt.text, paperDir, assetsOutDir)
  const onlyImgMatch = rewritten.match(/^!\[[^\]]*\]\((assets\/[^)]+)\)$/)
  if (onlyImgMatch) {
    return { key: opt.key, text: '', image: onlyImgMatch[1] }
  }
  const trailingImg = rewritten.match(/^([\s\S]*?)\n*!\[[^\]]*\]\((assets\/[^)]+)\)$/)
  if (trailingImg && trailingImg[1].trim() && !/!\[/.test(trailingImg[1])) {
    return { key: opt.key, text: trailingImg[1].trim(), image: trailingImg[2] }
  }
  return { key: opt.key, text: rewritten || opt.key }
}

/** 自定义带完整 frontmatter（含 opt.image 支持）的题目 Markdown 生成 */
function renderQuestionMarkdown(q) {
  const hasAnyOptImage = q.options.some((o) => Boolean(o.image))
  if (!hasAnyOptImage) return questionMarkdown(q)
  const fm = [
    '---',
    `id: ${JSON.stringify(q.id)}`,
    `subject: ${JSON.stringify(q.subject)}`,
    `category: ${JSON.stringify(q.category)}`,
    `tags: ${JSON.stringify(q.tags)}`,
    `source: ${JSON.stringify(q.source)}`,
    `sourceFile: ${JSON.stringify(q.sourceFile)}`,
    'confidence: 1.00',
    'reviewStatus: "approved"',
    `generatedBy: ${JSON.stringify(q.generatedBy || 'import-expansion-banks')}`,
    ...(q.year ? [`year: ${q.year}`] : []),
    ...(q.region ? [`region: ${JSON.stringify(q.region)}`] : []),
    ...(q.paper ? [`paper: ${JSON.stringify(q.paper)}`] : []),
    ...(q.groupId ? [`groupId: ${JSON.stringify(q.groupId)}`] : []),
    ...(q.groupOrder ? [`groupOrder: ${q.groupOrder}`] : []),
    'kind: "question"',
    `questionType: ${JSON.stringify(q.questionType)}`,
    `difficulty: ${q.difficulty}`,
    ...(q.material ? [`material: ${JSON.stringify(q.material)}`] : []),
    `stem: ${JSON.stringify(q.stem)}`,
    `options: ${JSON.stringify(q.options)}`,
    `answer: ${JSON.stringify(q.answer)}`,
    `explanation: ${JSON.stringify(q.explanation)}`,
    ...(q.papers?.length ? [`papers: ${JSON.stringify(q.papers)}`] : []),
    '---'
  ]
  const body = [
    '',
    ...(q.material ? ['# 材料', '', q.material, ''] : []),
    '# 题目',
    '',
    q.stem,
    '',
    '## 选项',
    '',
    ...q.options.map((opt) =>
      opt.image
        ? `${opt.key}. ${opt.text ? `${opt.text} ` : ''}![](${opt.image})`
        : `${opt.key}. ${opt.text}`
    ),
    '',
    '## 答案',
    '',
    q.answer.join('、'),
    '',
    '## 解析',
    '',
    q.explanation || '该题暂未提供解析。'
  ]
  return [...fm, ...body].join('\n') + '\n'
}

function cleanShenlunStemWrapper(rawStem) {
  let s = String(rawStem ?? '')
    .replace(/\r\n/g, '\n')
    .trim()
  // 去掉首行/整题题干的 `**...**` 加粗框壳，同时保留内部合法局部加粗
  s = s.replace(/^\*\*([^\n*]+)\*\*(?=\s*(?:\n|$))/m, '$1')
  s = s.replace(/\n{3,}/g, '\n\n').trim()
  return s
}

/** 尽量把 gwy-zhenti 中的「题号范围表」与「<sub>模块</sub>」归并到题舟标准行测分类 */
function resolveXingceCategory(modFromRange, subLabel, kaodian) {
  const candidates = [modFromRange, subLabel, kaodian]
    .map((s) => String(s ?? '').trim())
    .filter(Boolean)
  for (const cand of candidates) {
    if (cand === '政治理论') return '政治理论'
    const normalized = normalizeXingceModule(cand)
    if (['常识判断', '言语理解与表达', '数量关系', '判断推理', '资料分析'].includes(normalized)) {
      return normalized
    }
  }
  return '常识判断'
}

/** 从文本列表或材料头解析题号范围（如 `第10、11题共用` / `第10-15题`） */
function parseExplicitQuestionNumbers(headerText) {
  const nums = new Set()
  const m = String(headerText ?? '').match(/第\s*([\d、,，和与及\-～~—–\s]+)题/)
  if (!m) return nums
  for (const token of m[1].split(/[、,，和与及\s]+/)) {
    const range = token.match(/^(\d+)\s*[-～~—–]\s*(\d+)$/)
    if (range) {
      const a = Number(range[1])
      const b = Number(range[2])
      if (a > 0 && b >= a && b - a <= 15) {
        for (let k = a; k <= b; k += 1) nums.add(k)
      }
    } else if (/^\d+$/.test(token)) {
      nums.add(Number(token))
    }
  }
  return nums
}

/** 给既有磁盘 .md 文件安全回填 papers 归属成员（无论原本是否已有 papers 行） */
function mergePapersIntoFile(filePath, additions) {
  if (!existsSync(filePath) || additions.length === 0) return 0
  const raw = readFileSync(filePath, 'utf8')
  const parsed = matter(raw)
  const data = parsed.data
  const current = Array.isArray(data.papers)
    ? data.papers.filter((p) => p && typeof p.paper === 'string')
    : data.paper
      ? [{ paper: String(data.paper), order: 1 }]
      : []
  const key = (item) => `${item.paper}@${item.order}`
  const seen = new Set(current.map(key))
  const toAdd = additions.filter((item) => item.paper && !seen.has(key(item)))
  if (toAdd.length === 0) return 0

  const merged = [...current, ...toAdd]
  if (/^papers:\s*.*$/m.test(raw)) {
    const updated = raw.replace(/^papers:\s*.*$/m, `papers: ${JSON.stringify(merged)}`)
    if (updated === raw) return 0
    writeFileSync(filePath, updated, 'utf8')
    return toAdd.length
  }
  // 原本没有 papers 行：插入在 frontmatter 结束 `---` 之前
  const fmEnd = raw.indexOf('\n---', 4)
  if (fmEnd < 0) return 0
  const updated = `${raw.slice(0, fmEnd)}\npapers: ${JSON.stringify(merged)}${raw.slice(fmEnd)}`
  writeFileSync(filePath, updated, 'utf8')
  return toAdd.length
}

function cleanLogiqaStem(raw) {
  let s = String(raw ?? '')
    .replace(/\r\n/g, '\n')
    .trim()
  s = s.replace(/^[，。、,.：:\s]+/, '')
  s = s.replace(/(下面|以下)？项/g, '$1哪项')
  return s.trim()
}

const LOGIQA_CATEGORY_MAP = {
  definition: ['判断推理-定义判断', '定义判断'],
  strengthen: ['判断推理-逻辑判断', '逻辑判断'],
  weaken: ['判断推理-逻辑判断', '逻辑判断'],
  'formal-logic': ['判断推理-逻辑判断', '逻辑判断'],
  truth: ['判断推理-逻辑判断', '逻辑判断'],
  'ordering-logic': ['判断推理-逻辑判断', '逻辑判断'],
  'main-idea': ['言语理解与表达-片段阅读', '片段阅读'],
  'author-intent': ['言语理解与表达-片段阅读', '片段阅读'],
  'reading-title': ['言语理解与表达-片段阅读', '片段阅读'],
  'reading-detail': ['言语理解与表达-片段阅读', '片段阅读'],
  'next-paragraph': ['言语理解与表达-片段阅读', '片段阅读'],
  'multi-fill': ['言语理解与表达-选词填空', '选词填空'],
  'sentence-ordering': ['言语理解与表达-语句表达', '语句表达']
}

export async function runImportExpansionBanks(opts) {
  const gwyDir = resolve(opts.gwy)
  const openBankPath = resolve(opts.openbank)
  const vaultDir = resolve(opts.vault)
  const catalogPath = resolve(opts.catalog)

  for (const [label, p] of [
    ['--gwy', gwyDir],
    ['--openbank', openBankPath],
    ['--vault', vaultDir],
    ['--catalog', catalogPath]
  ]) {
    if (!existsSync(p)) throw new Error(`${label} 不存在：${p}`)
  }

  const copier = createAssetCopier({ dryRun: opts.dryRun })
  const db = new DatabaseSync(catalogPath, { readOnly: true })

  // 1. 加载现有 catalog.sqlite 索引
  const existingSl = []
  const existingXzStrict = new Set()
  const existingXzLoose = new Set()
  const existingXzZiliao = new Set()
  const existingXzFileByLoose = new Map() // looseSig -> { relPath, year, region, paper, papers }
  const existingPaperByKey = new Map() // `${year}|${areaNorm}|${variant}` -> paperTitle

  for (const row of db
    .prepare(
      'SELECT id, subject, category, year, region, paper, papers_json, stem, material, options_json, explanation, file_path, tags_json, source, difficulty FROM questions'
    )
    .iterate()) {
    const shortId = String(row.id).replace(/^[^:]+:/, '')
    const relPath = String(row.file_path ?? '')
    if (row.subject === 'shenlun') {
      existingSl.push({
        shortId,
        relPath,
        absPath: join(vaultDir, relPath),
        category: String(row.category ?? ''),
        year: row.year ? Number(row.year) : undefined,
        region: row.region ? String(row.region) : '',
        paper: row.paper ? String(row.paper) : '',
        papers: (() => {
          try {
            return JSON.parse(row.papers_json || '[]')
          } catch {
            return []
          }
        })(),
        stem: String(row.stem ?? ''),
        material: String(row.material ?? ''),
        explanation: String(row.explanation ?? ''),
        tags: (() => {
          try {
            return JSON.parse(row.tags_json || '[]')
          } catch {
            return []
          }
        })(),
        source: String(row.source ?? ''),
        difficulty: Number(row.difficulty || 3)
      })
    } else {
      let optsArr = []
      try {
        optsArr = JSON.parse(row.options_json || '[]')
      } catch {}
      const mat = String(row.material ?? '')
      const strict = questionSignature(row.stem, optsArr, mat)
      const loose = looseSignature(row.stem, mat, optsArr[0]?.text || '')
      existingXzStrict.add(strict)
      existingXzLoose.add(loose)
      // 资料分析跨组或无材料匹配也记录带/不带材料两个宽松签名，避免重复导入无图表版
      const looseNoMat = looseSignature(row.stem, '', optsArr[0]?.text || '')
      existingXzLoose.add(looseNoMat)
      const stemKey = stripPunct(row.stem)
      if (String(row.category || '').startsWith('资料分析') && stemKey.length >= 20) {
        existingXzZiliao.add(stemKey)
      }
      if (!existingXzFileByLoose.has(loose)) {
        existingXzFileByLoose.set(loose, relPath)
      }
      if (!existingXzFileByLoose.has(looseNoMat)) {
        existingXzFileByLoose.set(looseNoMat, relPath)
      }
      if (row.year && row.paper) {
        const reg = normReg(row.region || (String(row.paper).includes('国家') ? '国考' : ''))
        const varMatch = String(row.paper).match(/（([^）]+)）/)
        const k = `${row.year}|${reg}|${varMatch?.[1]?.replace(/网友回忆版/, '') || ''}`
        if (!existingPaperByKey.has(k)) existingPaperByKey.set(k, String(row.paper))
      }
    }
  }
  db.close()

  // 2. 读取 gwy-zhenti 清单并分别解析申论 / 行测
  const manifest = readFileSync(join(gwyDir, 'catalog/manifest.jsonl'), 'utf8')
    .trim()
    .split(/\r?\n/)
    .map((l) => JSON.parse(l))

  // ============ Part A: 申论（解析全量 934 卷 -> 原位修补既有 3,551 题 + 净增入库）============
  const gwySlByYear = new Map()
  const gwySlAll = []

  for (const entry of manifest) {
    if (entry.subject !== '申论') continue
    const absPath = join(gwyDir, entry.path)
    const paperDir = dirname(absPath)
    const parsed = matter(readFileSync(absPath, 'utf8'))
    const fm = parsed.data
    const content = parsed.content.replace(/\r\n/g, '\n')
    const paperTitle = parseGwyHeadTitle(content, fm, entry)
    const year = Number(fm['年份'] || entry.year) || undefined
    const rawArea = String(fm['地区'] || entry.area || '').trim()
    const areaNorm = normReg(rawArea)
    const variant = String(fm['卷型'] || entry.paper_type || '').trim()

    const headings = [...content.matchAll(/^(#{2,3})\s+(.+)$/gm)]
    const mats = new Map()
    const qs = []
    for (let i = 0; i < headings.length; i += 1) {
      const h = headings[i]
      const level = h[1].length
      const title = h[2].trim()
      const startIdx = h.index + h[0].length
      const mm = title.match(/^材料\s*(\d+)/)
      if (mm) {
        const nextIdx = i + 1 < headings.length ? headings[i + 1].index : content.length
        mats.set(Number(mm[1]), content.slice(startIdx, nextIdx).trim())
        continue
      }
      const qm = title.match(/^第\s*(\d+)\s*题/)
      if (qm) {
        let qEnd = content.length
        for (let j = i + 1; j < headings.length; j += 1) {
          if (
            headings[j][1].length <= level ||
            /^第\s*\d+\s*题|^材料\s*\d+/.test(headings[j][2].trim())
          ) {
            qEnd = headings[j].index
            break
          }
        }
        qs.push({ num: Number(qm[1]), block: content.slice(startIdx, qEnd).trim() })
      }
    }

    for (const q of qs) {
      const det = extractDetails(q.block)
      const refNums = []
      const stemLines = []
      for (const l of det.beforeDetails.split('\n')) {
        const gm = l.trim().match(/^关联材料[：:]\s*(.+)$/)
        if (gm) {
          for (const nm of gm[1].matchAll(/(\d+)/g)) refNums.push(Number(nm[1]))
          continue
        }
        stemLines.push(l)
      }
      const cleanStem = cleanShenlunStemWrapper(stemLines.join('\n'))
      if (!cleanStem || /粉笔暂未收录/.test(cleanStem)) continue
      const pickedMats = refNums.length
        ? refNums.map((n) => `### 材料 ${n}\n\n${mats.get(n) || ''}`).filter((s) => s.length > 15)
        : [...mats.entries()].sort((a, b) => a[0] - b[0]).map(([n, t]) => `### 材料 ${n}\n\n${t}`)
      const rawMaterial = pickedMats.join('\n\n').trim()
      const { answerText, explanationText, kaodian } = parseAnswerAndExp(det.detailsBody)
      const rawExp = [
        answerText && `【参考答案】\n${answerText}`,
        explanationText && `【解析】\n${explanationText}`
      ]
        .filter(Boolean)
        .join('\n\n')

      const item = {
        path: entry.path,
        paperDir,
        paperTitle,
        year,
        rawArea,
        areaNorm,
        variant,
        num: q.num,
        kaodian,
        stem: cleanStem,
        stemCore: stripPunct(
          cleanStem
            .replace(/（\d+分）|要求[\s\S]*|作答要求[\s\S]*/g, '')
            .replace(/(?:给定)?(?:资料|材料)\s*\d*/g, '')
        ),
        rawMaterial,
        matClean: stripPunct(rawMaterial),
        rawExp
      }
      gwySlAll.push(item)
      if (!gwySlByYear.has(year || 0)) gwySlByYear.set(year || 0, [])
      gwySlByYear.get(year || 0).push(item)
    }
  }

  const matchedGwySl = new Set()
  const slStats = {
    existingTotal: existingSl.length,
    matchedExisting: 0,
    updatedFiles: 0,
    repairedIncomplete: 0,
    stillIncompleteAfterRepair: 0,
    addedRefAnswers: 0,
    enrichedExistingAnswers: 0,
    netNewWritten: 0,
    netNewSkippedIncomplete: 0,
    netNewPapers: new Set()
  }

  // 原位修补现有 3,551 道申论
  for (const ex of existingSl) {
    const yr = ex.year || 0
    const exReg = normReg(ex.region || ex.paper || '')
    const isGenericReg =
      !exReg || /^(?:选调生|公安招警|联考|省考|综合)/.test(exReg) || /公安招警/.test(ex.region)

    const yearList = gwySlByYear.get(yr) || []
    let candidates = yearList.filter(
      (c) =>
        !exReg ||
        !c.areaNorm ||
        exReg === c.areaNorm ||
        exReg.includes(c.areaNorm) ||
        c.areaNorm.includes(exReg)
    )
    if ((!candidates.length || isGenericReg) && yr > 0) {
      candidates = yearList
    }

    const exCore = stripPunct(
      ex.stem
        .replace(/（\d+分）|要求[\s\S]*|作答要求[\s\S]*/g, '')
        .replace(/(?:给定)?(?:资料|材料)\s*\d*/g, '')
    )
    const exMatClean = stripPunct(ex.material || '')

    let best = null
    let bestCombined = 0
    let bestStemS = 0
    let bestMatS = 0
    for (const c of candidates) {
      const sScore = diceBigrams(exCore, c.stemCore)
      if (sScore < 0.35) continue
      let mScore = 0
      if (exMatClean.length >= 40 && c.matClean.length >= 40) {
        const anchor = exMatClean.slice(20, 80)
        const hit = anchor.length >= 20 && c.matClean.includes(anchor) ? 1 : 0
        mScore = Math.max(hit, diceBigrams(exMatClean.slice(0, 1200), c.matClean.slice(0, 1200)))
      }
      const combined = sScore * 0.65 + mScore * 0.35
      if (combined > bestCombined) {
        bestCombined = combined
        best = c
        bestStemS = sScore
        bestMatS = mScore
      }
    }

    const highMatch =
      best &&
      (bestStemS >= 0.7 ||
        (bestStemS >= 0.42 && bestMatS >= 0.55) ||
        (isGenericReg && bestMatS >= 0.85 && bestStemS >= 0.45))

    if (!highMatch || !best) continue
    slStats.matchedExisting += 1
    matchedGwySl.add(`${best.path}#${best.num}`)

    const assetsOutDir = join(dirname(ex.absPath), 'assets')
    const rewrittenMat = normalizeShenlunText(
      copier.rewriteMarkdownImages(best.rawMaterial, best.paperDir, assetsOutDir)
    )
    const rewrittenStem = normalizeShenlunText(
      copier.rewriteMarkdownImages(best.stem, best.paperDir, assetsOutDir)
    )
    const rewrittenExp = normalizeShenlunText(
      copier.rewriteMarkdownImages(best.rawExp, best.paperDir, assetsOutDir)
    )

    const beforeRep = inspectShenlunMaterialQuality(ex.material, {
      explanation: ex.explanation,
      category: ex.category,
      stem: ex.stem
    })
    const candidateMat = rewrittenMat || ex.material
    const candidateStem =
      /资料、资料/.test(ex.stem) || bestStemS >= 0.72 || bestMatS >= 0.85 ? rewrittenStem : ex.stem
    const afterMatRep = inspectShenlunMaterialQuality(candidateMat, {
      explanation: rewrittenExp || ex.explanation,
      category: ex.category,
      stem: candidateStem
    })

    // 决不用残缺材料覆盖原先完好材料
    let nextMaterial = ex.material
    if (
      beforeRep.level === 'incomplete'
        ? afterMatRep.level !== 'incomplete' ||
          afterMatRep.issues.length < beforeRep.issues.length ||
          (afterMatRep.issues.length === beforeRep.issues.length &&
            candidateMat.length > ex.material.length + 50)
        : afterMatRep.level !== 'incomplete' && candidateMat.length >= ex.material.length * 0.85
    ) {
      nextMaterial = candidateMat
    }

    const expCheckBefore = beforeRep.hasReferenceAnswer
    const nextExplanation =
      !expCheckBefore && rewrittenExp
        ? rewrittenExp
        : rewrittenExp && rewrittenExp.length > ex.explanation.length + 40
          ? rewrittenExp
          : ex.explanation

    const finalRep = inspectShenlunMaterialQuality(nextMaterial, {
      explanation: nextExplanation,
      category: ex.category,
      stem: candidateStem
    })

    if (beforeRep.level === 'incomplete' && finalRep.level !== 'incomplete') {
      slStats.repairedIncomplete += 1
    } else if (finalRep.level === 'incomplete') {
      slStats.stillIncompleteAfterRepair += 1
    }
    if (!beforeRep.hasReferenceAnswer && finalRep.hasReferenceAnswer) {
      slStats.addedRefAnswers += 1
    } else if (nextExplanation !== ex.explanation) {
      slStats.enrichedExistingAnswers += 1
    }

    const changed =
      nextMaterial !== ex.material ||
      candidateStem !== ex.stem ||
      nextExplanation !== ex.explanation

    if (changed) {
      slStats.updatedFiles += 1
      if (!opts.dryRun) {
        const origMatter = matter(readFileSync(ex.absPath, 'utf8')).data
        const nextTags = [...new Set([...(ex.tags || []), 'gwy-zhenti-repaired'])]
        const nextMd = questionMarkdown({
          id: ex.shortId,
          subject: 'shenlun',
          category: ex.category,
          tags: nextTags,
          source: origMatter.source || ex.source || '开源真题/kaogong-shuati',
          sourceFile: origMatter.sourceFile || best.path,
          year: ex.year,
          region: ex.region || undefined,
          paper: ex.paper || undefined,
          papers: Array.isArray(origMatter.papers) ? origMatter.papers : undefined,
          questionType: 'essay',
          difficulty: ex.difficulty || 3,
          material: nextMaterial,
          stem: candidateStem,
          options: [],
          answer: [],
          explanation: nextExplanation
        })
        writeFileSync(ex.absPath, nextMd, 'utf8')
      }
    }
  }

  // 净增申论入库（未匹配任何既有题目的高质量真题）
  const slNetOutDir = join(vaultDir, 'gwy-zhenti-shenlun')
  const slNetAssetsDir = join(slNetOutDir, 'assets')
  const existingSlCores = new Set(
    existingSl.map((e) =>
      stripPunct(
        e.stem
          .replace(/（\d+分）|要求[\s\S]*|作答要求[\s\S]*/g, '')
          .replace(/(?:给定)?(?:资料|材料)\s*\d*/g, '')
      )
    )
  )
  const seenNetSlSig = new Set()

  for (const item of gwySlAll) {
    if (matchedGwySl.has(`${item.path}#${item.num}`)) continue
    if (existingSlCores.has(item.stemCore)) continue
    const sig = `${item.stemCore}|${item.matClean.slice(0, 120)}`
    if (seenNetSlSig.has(sig)) continue
    seenNetSlSig.add(sig)

    const mat = normalizeShenlunText(
      copier.rewriteMarkdownImages(item.rawMaterial, item.paperDir, slNetAssetsDir)
    )
    const stem = normalizeShenlunText(
      copier.rewriteMarkdownImages(item.stem, item.paperDir, slNetAssetsDir)
    )
    const exp =
      normalizeShenlunText(
        copier.rewriteMarkdownImages(item.rawExp, item.paperDir, slNetAssetsDir)
      ) || '暂无参考答案；可在「申论作答」页配合 AI 批改或本地规则评分练习。'
    if (mat.length < 40) continue

    const cat = classifyXzShenlunType(item.kaodian, stem)
    const rep = inspectShenlunMaterialQuality(mat, {
      explanation: exp,
      category: cat,
      stem
    })
    // 净增申论优先收入完整材料（或至少附有完整参考答案），避免往库内新增无答案的残缺题
    if (rep.level === 'incomplete' && !rep.hasReferenceAnswer) {
      slStats.netNewSkippedIncomplete += 1
      continue
    }

    const reg = item.areaNorm === '国考' ? '国考' : normalizeXzRegion(item.rawArea) || undefined
    const qId = `gwy-sl-${sha1(`${item.path}\n${item.num}\n${item.stemCore}`).slice(0, 16)}`
    slStats.netNewWritten += 1
    slStats.netNewPapers.add(item.paperTitle)

    if (!opts.dryRun) {
      mkdirSync(slNetOutDir, { recursive: true })
      const md = questionMarkdown({
        id: qId,
        subject: 'shenlun',
        category: cat,
        tags: [reg || '未标注', ...(item.year ? [`${item.year}`] : []), 'gwy-zhenti'],
        source: `开源真题/gwy-zhenti/${item.paperTitle}`,
        sourceFile: item.path,
        year: item.year,
        region: reg,
        paper: item.paperTitle,
        papers: [{ paper: item.paperTitle, order: item.num }],
        questionType: 'essay',
        difficulty: 3,
        material: mat,
        stem,
        options: [],
        answer: [],
        explanation: exp
      })
      writeFileSync(join(slNetOutDir, `${qId}.md`), md, 'utf8')
    }
  }

  // ============ Part B: 行测（gwy-zhenti 735 卷净增 + 既有重叠题 papers 回填）============
  const xzNetOutDir = join(vaultDir, 'gwy-zhenti-xingce')
  const xzNetAssetsDir = join(xzNetOutDir, 'assets')
  const newXzByLoose = new Map() // looseSig -> questionObj (可在跨省联考中合入多套 papers)
  const pendingBackfills = new Map() // existingRelPath -> [{ paper, order }]

  const xzStats = {
    papersScanned: 0,
    totalParsed: 0,
    skippedUnverifiedBj: 0,
    skippedNoAnsOrPlaceholder: 0,
    skippedInvalidOpts: 0,
    overlapExisting: 0,
    overlapIntraGwyMergedPaper: 0,
    backfilledExistingFiles: 0,
    backfilledPaperEntries: 0,
    netNewWritten: 0,
    netNewMultipleChoice: 0,
    netNewWithGroup: 0,
    netNewByYear: {},
    netNewByCategory: {}
  }

  for (const entry of manifest) {
    if (entry.subject !== '行测') continue
    xzStats.papersScanned += 1
    const absPath = join(gwyDir, entry.path)
    const paperDir = dirname(absPath)
    const parsed = matter(readFileSync(absPath, 'utf8'))
    const fm = parsed.data
    const content = parsed.content.replace(/\r\n/g, '\n')
    const year = Number(fm['年份'] || entry.year) || undefined
    const rawArea = String(fm['地区'] || entry.area || '').trim()
    const areaNorm = normReg(rawArea)
    const variant = String(fm['卷型'] || entry.paper_type || '').trim()
    const isBj2025 = entry.path === '省考/北京/2025/行测-统考.md'

    // 优先沿用既有数据库中同年份+同地区+同卷型的标准试卷标题，避免原卷模考列表中一份卷拆成两条
    const paperMatchKey = `${year || ''}|${areaNorm}|${variant.replace(/网友回忆版/, '')}`
    const paperTitle =
      existingPaperByKey.get(paperMatchKey) || parseGwyHeadTitle(content, fm, entry)

    // 读取概览表模块题号区间
    const rangeModules = []
    for (const rm of content.matchAll(
      /^\|\s*([^|\n]+?)\s*\|\s*\d+\s*\|\s*(\d+)\s*[–—-]\s*(\d+)\s*\|/gm
    )) {
      const mod = rm[1].trim()
      if (mod === '合计' || mod === '题型模块' || /^[-:]+$/.test(mod)) continue
      rangeModules.push({ mod, start: Number(rm[2]), end: Number(rm[3]) })
    }
    const moduleForNum = (num) => {
      for (const r of rangeModules) {
        if (num >= r.start && num <= r.end) return r.mod
      }
      return ''
    }

    const blocks = [
      ...content.matchAll(
        /^(#{2,3})\s+(材料\s*\d+[^\n]*|第\s*\d+\s*题[^\n]*)\n([\s\S]*?)(?=^#{2,3}\s+(?:材料\s*\d+|第\s*\d+\s*题)|(?![\s\S]))/gm
      )
    ]

    let activeMat = null
    let matIdx = 0

    for (const b of blocks) {
      const heading = b[2].trim()
      if (heading.startsWith('材料')) {
        matIdx += 1
        const matNumMatch = heading.match(/^材料\s*(\d+)/)
        const matNum = matNumMatch ? Number(matNumMatch[1]) : matIdx
        const explicitNums = parseExplicitQuestionNumbers(heading)
        const matBody = copier.rewriteMarkdownImages(b[3].trim(), paperDir, xzNetAssetsDir)
        activeMat = matBody
          ? {
              matNum,
              groupId: `gwy-${sha1(entry.path).slice(0, 10)}-m${matNum}`,
              text: matBody,
              explicitNums,
              firstModule: '',
              count: 0
            }
          : null
        continue
      }

      const qm = heading.match(/^第\s*(\d+)\s*题(?:\s*[　 ]*<sub>(.*?)<\/sub>)?/)
      if (!qm) continue
      const qNum = Number(qm[1])
      const subText = (qm[2] || '').replace(/qid\s*\d+\s*·?\s*/i, '').trim()

      if (isBj2025 && BEIJING_2025_UNVERIFIED_NUMS.has(qNum)) {
        xzStats.skippedUnverifiedBj += 1
        continue
      }

      const rawQ = b[3]
      const det = extractDetails(rawQ)
      const { answerText, explanationText, unknown, kaodian } = parseAnswerAndExp(det.detailsBody)
      if (unknown || !answerText || /粉笔暂未收录/.test(det.beforeDetails)) {
        xzStats.skippedNoAnsOrPlaceholder += 1
        continue
      }

      const ansClean = answerText.replace(/[^A-H]/gi, '').toUpperCase()
      const answerArr = [...new Set(ansClean.split(''))]
      if (answerArr.length === 0) {
        xzStats.skippedNoAnsOrPlaceholder += 1
        continue
      }

      const { stem: rawStem, opts: rawOpts } = parseGwyXingceOptions(det.beforeDetails)
      if (!rawStem || rawOpts.length < 2) {
        xzStats.skippedInvalidOpts += 1
        continue
      }

      // 剥离 `关联材料：材料 N` 标记行
      let explicitRefMat = false
      const stemCleanedLines = []
      for (const l of rawStem.split('\n')) {
        if (/^关联材料[：:]/.test(l.trim())) {
          explicitRefMat = true
          continue
        }
        stemCleanedLines.push(l)
      }

      const stem = copier.rewriteMarkdownImages(
        stemCleanedLines.join('\n').trim(),
        paperDir,
        xzNetAssetsDir
      )
      const options = rawOpts.map((o) =>
        normalizeOptionWithAssets(o, paperDir, xzNetAssetsDir, copier)
      )
      const validKeys = new Set(options.map((o) => o.key))
      if (!stem || answerArr.some((k) => !validKeys.has(k))) {
        xzStats.skippedInvalidOpts += 1
        continue
      }

      const modFromRange = moduleForNum(qNum)
      const category = resolveXingceCategory(modFromRange, subText, kaodian)

      // 绑定共用材料（严格防串组：不同模块立刻切断、超过5题且无显式题号区间/关联标记立刻切断）
      let material = undefined
      let groupId = undefined
      let groupOrder = undefined
      if (activeMat) {
        if (activeMat.explicitNums.size > 0) {
          if (activeMat.explicitNums.has(qNum)) {
            activeMat.count += 1
            material = activeMat.text
            groupId = activeMat.groupId
            groupOrder = activeMat.count
          }
        } else {
          if (!activeMat.firstModule) activeMat.firstModule = category
          const moduleSame = category === activeMat.firstModule
          const withinCap = activeMat.count < 5 || explicitRefMat
          if (moduleSame && withinCap) {
            activeMat.count += 1
            material = activeMat.text
            groupId = activeMat.groupId
            groupOrder = activeMat.count
          } else {
            activeMat = null
          }
        }
      }

      xzStats.totalParsed += 1

      const strict = questionSignature(stem, options, material ?? '')
      const loose = looseSignature(stem, material ?? '', options[0]?.text || '')
      const looseNoMat = looseSignature(stem, '', options[0]?.text || '')
      const stemKey = stripPunct(stem)

      if (
        existingXzStrict.has(strict) ||
        existingXzLoose.has(loose) ||
        existingXzLoose.has(looseNoMat) ||
        (category === '资料分析' && stemKey.length >= 20 && existingXzZiliao.has(stemKey))
      ) {
        xzStats.overlapExisting += 1
        const existingRel =
          existingXzFileByLoose.get(loose) || existingXzFileByLoose.get(looseNoMat)
        if (existingRel) {
          const list = pendingBackfills.get(existingRel) || []
          list.push({ paper: paperTitle, order: qNum })
          pendingBackfills.set(existingRel, list)
        }
        continue
      }

      if (newXzByLoose.has(loose) || newXzByLoose.has(looseNoMat)) {
        xzStats.overlapIntraGwyMergedPaper += 1
        const existingNew = newXzByLoose.get(loose) || newXzByLoose.get(looseNoMat)
        if (!existingNew.papers.some((p) => p.paper === paperTitle && p.order === qNum)) {
          existingNew.papers.push({ paper: paperTitle, order: qNum })
        }
        continue
      }

      const expBody = copier.rewriteMarkdownImages(explanationText, paperDir, xzNetAssetsDir)
      const explanation = [expBody || '该题暂未提供详细解析。', kaodian ? `考点：${kaodian}` : '']
        .filter(Boolean)
        .join('\n\n')

      const region = areaNorm === '国考' ? '国考' : normalizeXzRegion(rawArea) || undefined
      const questionType = answerArr.length > 1 ? 'multiple' : 'single'
      if (questionType === 'multiple') xzStats.netNewMultipleChoice += 1
      if (groupId) xzStats.netNewWithGroup += 1

      const qId = `gwy-xz-${sha1(`${entry.path}\n${qNum}\n${loose}`).slice(0, 18)}`
      const qObj = {
        id: qId,
        subject: 'xingce',
        category,
        tags: [region || '未标注', ...(year ? [`${year}`] : []), 'gwy-zhenti'],
        source: `开源真题/gwy-zhenti/${paperTitle}`,
        sourceFile: entry.path,
        year,
        region,
        paper: paperTitle,
        papers: [{ paper: paperTitle, order: qNum }],
        groupId,
        groupOrder,
        questionType,
        difficulty: 2,
        material,
        stem,
        options,
        answer: answerArr,
        explanation,
        generatedBy: 'import-expansion-banks'
      }
      newXzByLoose.set(loose, qObj)
      newXzByLoose.set(looseNoMat, qObj)
    }
  }

  // 写出净增行测题（去重后的唯一题目对象）
  const uniqueNewXz = [...new Set(newXzByLoose.values())]
  for (const qObj of uniqueNewXz) {
    xzStats.netNewWritten += 1
    const yKey = String(qObj.year || 'unknown')
    xzStats.netNewByYear[yKey] = (xzStats.netNewByYear[yKey] || 0) + 1
    xzStats.netNewByCategory[qObj.category] = (xzStats.netNewByCategory[qObj.category] || 0) + 1
    if (!opts.dryRun) {
      mkdirSync(xzNetOutDir, { recursive: true })
      writeFileSync(join(xzNetOutDir, `${qObj.id}.md`), renderQuestionMarkdown(qObj), 'utf8')
    }
  }

  // 回填 papers 至既有重叠题
  for (const [relPath, additions] of pendingBackfills.entries()) {
    if (opts.dryRun) {
      xzStats.backfilledExistingFiles += 1
      xzStats.backfilledPaperEntries += additions.length
    } else {
      const n = mergePapersIntoFile(join(vaultDir, relPath), additions)
      if (n > 0) {
        xzStats.backfilledExistingFiles += 1
        xzStats.backfilledPaperEntries += n
      }
    }
  }

  // ============ Part C: LogiQA 2.0 中文版净增逻辑/阅读题 ============
  const { openBankQuestions } = await import(pathToFileURL(openBankPath).href)
  const lqOutDir = join(vaultDir, 'logiqa2-zh')
  const lqStats = {
    total: openBankQuestions.length,
    overlapWithExistingOrGwy: 0,
    skippedInvalid: 0,
    netNewWritten: 0,
    byCategory: {}
  }

  for (const item of openBankQuestions) {
    const stem = cleanLogiqaStem(item.stem)
    const rawOpts = Array.isArray(item.options) ? item.options : []
    const ansIdx = Number(item.answer)
    if (
      !stem ||
      rawOpts.length < 2 ||
      !Number.isInteger(ansIdx) ||
      ansIdx < 0 ||
      ansIdx >= rawOpts.length
    ) {
      lqStats.skippedInvalid += 1
      continue
    }
    const options = rawOpts.map((text, idx) => ({
      key: String.fromCharCode(65 + idx),
      text: String(text ?? '').trim()
    }))
    const strict = questionSignature(stem, options, '')
    const loose = looseSignature(stem, '', options[0]?.text || '')

    if (existingXzStrict.has(strict) || existingXzLoose.has(loose) || newXzByLoose.has(loose)) {
      lqStats.overlapWithExistingOrGwy += 1
      continue
    }
    newXzByLoose.set(loose, true) // 防止自身内部重复

    const [cat, subTag] = LOGIQA_CATEGORY_MAP[item.topicId] || ['判断推理-逻辑判断', '逻辑判断']
    const ansKey = String.fromCharCode(65 + ansIdx)
    const qId = `lq2-${String(item.id).replace(/[^a-zA-Z0-9_-]/g, '')}`
    const explanation = [
      String(item.explanation ?? '').trim() ||
        '数据集未提供逐项解析，请对照前提条件与结论链路复盘。',
      item.sourceTitle ? `出处：${item.sourceTitle}` : ''
    ]
      .filter(Boolean)
      .join('\n\n')

    lqStats.netNewWritten += 1
    lqStats.byCategory[cat] = (lqStats.byCategory[cat] || 0) + 1

    if (!opts.dryRun) {
      mkdirSync(lqOutDir, { recursive: true })
      const md = questionMarkdown({
        id: qId,
        subject: 'xingce',
        category: cat,
        tags: ['全国', 'LogiQA2.0', subTag],
        source: '开源逻辑/LogiQA2.0中文版 (CC BY-NC-SA 4.0)',
        sourceFile: item.sourceUrl || 'open-bank.js',
        questionType: 'single',
        difficulty: 4,
        stem,
        options,
        answer: [ansKey],
        explanation
      })
      writeFileSync(join(lqOutDir, `${qId}.md`), md, 'utf8')
    }
  }

  const summary = {
    dryRun: opts.dryRun,
    shenlun: {
      ...slStats,
      netNewPapersCount: slStats.netNewPapers.size,
      netNewPapers: undefined
    },
    xingceGwy: xzStats,
    logiqa2: lqStats,
    assets: copier.stats(),
    projectedNetNewTotal: slStats.netNewWritten + xzStats.netNewWritten + lqStats.netNewWritten
  }

  if (opts.report) {
    writeFileSync(opts.report, JSON.stringify(summary, null, 2), 'utf8')
  }
  return summary
}

const isDirectMain =
  import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, '/')}` ||
  process.argv[1]?.endsWith('import-expansion-banks.mjs')

if (isDirectMain) {
  const opts = parseArgs(argv.slice(2))
  if (!opts.gwy || !opts.openbank || !opts.vault || !opts.catalog) {
    console.error(
      '用法: node tools/import-expansion-banks.mjs --gwy <gwy-zhenti目录> --openbank <open-bank.js路径> --vault <merged-bank目录> --catalog <catalog.sqlite路径> [--dry-run] [--report <json路径>]'
    )
    exit(1)
  }
  const summary = await runImportExpansionBanks(opts)
  console.log(JSON.stringify(summary, null, 2))
}
