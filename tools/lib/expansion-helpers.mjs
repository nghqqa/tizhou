// 题库扩容与申论修补共享纯函数模块：供 tools/import-expansion-banks.mjs、一次性修补脚本与 Vitest 单元测试共用
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, extname, join, resolve } from 'node:path'
import matter from 'gray-matter'
import {
  looseSignature,
  safeResolveWithin,
  stripPunct,
  unescapeImportedMarkdown
} from './import-core.mjs'
import { inspectShenlunMaterialQuality, normalizeShenlunText } from '../../src/shared/shenlun.ts'
import { normalizeXingceModule } from '../../src/shared/study-constants.ts'

export const ALLOWED_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.jfif', '.gif', '.webp'])

export function sha1(text) {
  return createHash('sha1').update(text).digest('hex')
}

export function normReg(raw) {
  const t = String(raw ?? '').trim()
  if (!t) return ''
  if (/国考|国家公务员|中央机关/.test(t)) return '国考'
  return t.replace(/(?:省|市|自治区|回族|维吾尔|壮族)$/g, '')
}

export function diceBigrams(a, b) {
  if (a.length < 4 || b.length < 4) return 0
  const setA = new Set()
  for (let i = 0; i < a.length - 1; i += 1) setA.add(a.slice(i, i + 2))
  const setB = new Set()
  for (let i = 0; i < b.length - 1; i += 1) setB.add(b.slice(i, i + 2))
  let hit = 0
  for (const bg of setA) if (setB.has(bg)) hit += 1
  return (2 * hit) / (setA.size + setB.size)
}

/** 构造可拷贝并重写的本地图片句柄；带目录边界检查，阻止 `..` 路径穿越越出 rootDir */
export function createAssetCopier({ dryRun, rootDir = '' }) {
  const hashBySrc = new Map()
  let copiedCount = 0
  let missingCount = 0
  let blockedTraversalCount = 0
  const missingSamples = []
  const resolvedRoot = rootDir ? resolve(rootDir) : ''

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
      const boundaryRoot = resolvedRoot || resolve(paperDir)
      const absSrc = safeResolveWithin(boundaryRoot, paperDir, decodedSrc)
      if (!absSrc) {
        blockedTraversalCount += 1
        return ''
      }
      if (!existsSync(absSrc)) {
        missingCount += 1
        if (missingSamples.length < 15) missingSamples.push(`${paperDir} -> ${cleanSrc}`)
        return ''
      }
      const ext = extname(absSrc).toLowerCase()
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
    stats: () => ({
      copiedCount,
      uniqueAssets: hashBySrc.size,
      missingCount,
      blockedTraversalCount,
      missingSamples
    })
  }
}

export function extractDetails(blockText) {
  const m = blockText.match(/<details>\s*<summary>([\s\S]*?)<\/summary>([\s\S]*?)<\/details>/i)
  if (!m) return { beforeDetails: blockText.trim(), detailsBody: '' }
  return {
    beforeDetails: (blockText.slice(0, m.index) + blockText.slice(m.index + m[0].length)).trim(),
    detailsBody: m[2].trim()
  }
}

export function parseAnswerAndExp(detailsBody) {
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
    if (/^\*\*来源\*\*[：:]/.test(t)) continue
    if (t.includes('粉笔对本题只提供解析视频入口') || t.includes('会员推广位')) continue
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

export function parseGwyXingceOptions(beforeDetails) {
  const lines = beforeDetails.split('\n')
  const opts = []
  const stemLines = []
  let curOpt = null

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i]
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

/** 支持题干/选项图文混排与纯图片选项格式归一化（含缺失图片回退标记） */
export function normalizeOptionWithAssets(opt, paperDir, assetsOutDir, copier) {
  const hadRawImage = /!\[[^\]]*\]\([^)]+\)|<img\b/i.test(String(opt.text ?? ''))
  const rewritten = unescapeImportedMarkdown(
    copier.rewriteMarkdownImages(opt.text, paperDir, assetsOutDir)
  )
  const onlyImgMatch = rewritten.match(/^!\[[^\]]*\]\((assets\/[^)]+)\)$/)
  if (onlyImgMatch) {
    return { key: opt.key, text: '', image: onlyImgMatch[1] }
  }
  const trailingImg = rewritten.match(/^([\s\S]*?)\n*!\[[^\]]*\]\((assets\/[^)]+)\)$/)
  if (trailingImg && trailingImg[1].trim() && !/!\[/.test(trailingImg[1])) {
    return { key: opt.key, text: trailingImg[1].trim(), image: trailingImg[2] }
  }
  if (!rewritten && hadRawImage) {
    return { key: opt.key, text: `选项 ${opt.key}（配图缺失）` }
  }
  return { key: opt.key, text: rewritten || opt.key }
}

export function cleanShenlunStemWrapper(rawStem) {
  let s = String(rawStem ?? '')
    .replace(/\r\n/g, '\n')
    .trim()
  s = s.replace(/^\*\*([^\n*]+)\*\*(?=\s*(?:\n|$))/m, '$1')
  s = s.replace(/\n{3,}/g, '\n\n').trim()
  return s
}

export function resolveXingceCategory(modFromRange, subLabel, kaodian) {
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

export function parseExplicitQuestionNumbers(headerText) {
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

/** 合并并去重 papers 数组：不把 paper 字符串伪造成 order: 1，并自动清理与真实题号冲突的同卷合成 order: 1 */
export function buildMergedPapersList(existingPapers, additions) {
  const rawList = [
    ...(Array.isArray(existingPapers)
      ? existingPapers.filter((p) => p && typeof p.paper === 'string')
      : []),
    ...(Array.isArray(additions) ? additions.filter((p) => p && typeof p.paper === 'string') : [])
  ]
  const highestOrderByPaper = new Map()
  for (const p of rawList) {
    const o = Number(p.order)
    if (Number.isFinite(o) && o > 1) {
      highestOrderByPaper.set(p.paper, Math.max(highestOrderByPaper.get(p.paper) ?? 0, o))
    }
  }
  const seen = new Set()
  const out = []
  for (const p of rawList) {
    const o = Number(p.order)
    if (!Number.isFinite(o)) continue
    const order = Math.max(1, Math.round(o))
    if (order === 1 && highestOrderByPaper.has(p.paper)) continue
    const k = `${p.paper}@${order}`
    if (seen.has(k)) continue
    seen.add(k)
    out.push({ paper: p.paper, order })
  }
  return out
}

/** 给既有磁盘 .md 文件安全回填 papers 归属成员（永不合成虚假 order: 1） */
export function mergePapersIntoFile(filePath, additions) {
  if (!existsSync(filePath) || additions.length === 0) return 0
  const raw = readFileSync(filePath, 'utf8')
  const parsed = matter(raw)
  const current = Array.isArray(parsed.data.papers)
    ? parsed.data.papers.filter((p) => p && typeof p.paper === 'string')
    : []
  const merged = buildMergedPapersList(current, additions)
  if (JSON.stringify(merged) === JSON.stringify(current)) return 0

  if (/^papers:\s*.*$/m.test(raw)) {
    const updated = raw.replace(/^papers:\s*.*$/m, `papers: ${JSON.stringify(merged)}`)
    if (updated === raw) return 0
    writeFileSync(filePath, updated, 'utf8')
    return Math.max(1, merged.length - current.length)
  }
  const fmEnd = raw.indexOf('\n---', 4)
  if (fmEnd < 0) return 0
  const updated = `${raw.slice(0, fmEnd)}\npapers: ${JSON.stringify(merged)}${raw.slice(fmEnd)}`
  writeFileSync(filePath, updated, 'utf8')
  return merged.length
}

export function cleanLogiqaStem(raw) {
  let s = String(raw ?? '')
    .replace(/\r\n/g, '\n')
    .trim()
  s = s.replace(/^[，。、,.：:\s]+/, '')
  s = s.replace(/(下面|以下)？项/g, '$1哪项')
  return s.trim()
}

/** 提取题干引用的给定资料编号（如 "给定资料2-4" -> [2, 3, 4]） */
export function extractCitedMaterialNumbers(stem) {
  const text = unescapeImportedMarkdown(String(stem ?? ''))
  const nums = new Set()
  for (const m of text.matchAll(
    /(?:给定)?(?:资料|材料)\s*(\d+)(?:\s*[-—～~至和与及、]+\s*(\d+))?/g
  )) {
    const a = Number(m[1])
    if (a > 0 && a <= 25) nums.add(a)
    if (m[2]) {
      const b = Number(m[2])
      if (b >= a && b <= 25 && b - a <= 12) {
        for (let k = a; k <= b; k += 1) nums.add(k)
      }
    }
  }
  return [...nums].sort((a, b) => a - b)
}

/** 提取材料正文中的 ### 材料 N 编号集合 */
export function extractPresentMaterialNumbers(material) {
  const nums = new Set()
  for (const m of String(material ?? '').matchAll(/^#{2,4}\s*材料\s*(\d+)/gm)) {
    nums.add(Number(m[1]))
  }
  return [...nums].sort((a, b) => a - b)
}

/** 校验题干引用的材料编号是否均存在于材料块中（当材料带编号头且题干明确点名材料号时生效） */
export function hasConsistentMaterialRefs(stem, material) {
  const cited = extractCitedMaterialNumbers(stem)
  const present = extractPresentMaterialNumbers(material)
  if (cited.length === 0 || present.length === 0) return true
  return cited.every((n) => present.includes(n))
}

/** 判断无材料的资料分析题是否为不可作答残缺题（排除自身文本已嵌入完整数据段的独立小题） */
export function isUnanswerableZiliaoStem(material, category, stem) {
  if (String(material ?? '').trim()) return false
  if (!String(category ?? '').startsWith('资料分析')) return false
  const text = unescapeImportedMarkdown(String(stem ?? '')).trim()
  if (!text) return true
  if (
    text.length < 110 &&
    /(?:根据(?:文中|上述|以上|给定)?(?:资料|材料|图表|表格|图形)|与资料相符|文中|表中|图中|以上数据)/.test(
      text
    )
  ) {
    return true
  }
  if (
    text.length < 75 &&
    !/材料[：:]|已知[：:]/.test(text) &&
    (text.match(/\d+(?:\.\d+)?\s*[%％亿元万元人次]|同比|增长|下降/g) ?? []).length < 2
  ) {
    return true
  }
  return text.length < 95 && !/\d+(?:\.\d+)?\s*[%％亿元万元人次]/.test(text)
}

/** 仅当候选与既有题至少有一方无独立材料（或材料头一致）时才允许走去材料签名合并，防止同题干不同图表错配跨卷 */
export function canUseLooseNoMatMatch(candidateMat, existingMat) {
  const a = stripPunct(candidateMat || '').slice(0, 120)
  const b = stripPunct(existingMat || '').slice(0, 120)
  if (!a || !b) return true
  return a === b || a.includes(b.slice(0, 40)) || b.includes(a.slice(0, 40))
}

/** 计算申论原位修补的安全决策：禁止降级、禁止非对称换皮产生编号错位、追加保留原有非空解析 */
export function computeSafeShenlunRepair({
  ex,
  rewrittenStem,
  rewrittenMat,
  rewrittenExp,
  bestStemS,
  bestMatS
}) {
  const beforeRep = inspectShenlunMaterialQuality(ex.material, {
    explanation: ex.explanation,
    category: ex.category,
    stem: ex.stem
  })
  const candidateMat = rewrittenMat || ex.material
  const wantStemReplace = /资料、资料/.test(ex.stem) || bestStemS >= 0.72 || bestMatS >= 0.85
  const candidateStem = wantStemReplace && rewrittenStem ? rewrittenStem : ex.stem

  const afterMatRep = inspectShenlunMaterialQuality(candidateMat, {
    explanation: rewrittenExp || ex.explanation,
    category: ex.category,
    stem: candidateStem
  })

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

  // 一致性保护：避免替换后的题干与保留的旧材料（或反之）在编号上自相矛盾
  let nextStem = candidateStem
  if (!hasConsistentMaterialRefs(nextStem, nextMaterial)) {
    if (
      rewrittenStem &&
      rewrittenMat &&
      hasConsistentMaterialRefs(rewrittenStem, rewrittenMat) &&
      inspectShenlunMaterialQuality(rewrittenMat, { stem: rewrittenStem }).level !== 'incomplete'
    ) {
      nextStem = rewrittenStem
      nextMaterial = rewrittenMat
    } else if (hasConsistentMaterialRefs(ex.stem, ex.material)) {
      nextStem = ex.stem
      nextMaterial = ex.material
    }
  }

  let nextExplanation = ex.explanation
  const hasMeaningfulOldExp =
    Boolean(ex.explanation) && !/暂无参考答案|暂未提供解析/.test(ex.explanation)
  if (rewrittenExp) {
    if (!beforeRep.hasReferenceAnswer || !hasMeaningfulOldExp) {
      nextExplanation = rewrittenExp
    } else if (
      rewrittenExp.length > ex.explanation.length + 40 &&
      !ex.explanation.includes(rewrittenExp.slice(0, 60))
    ) {
      nextExplanation = rewrittenExp.includes(ex.explanation.slice(0, 60))
        ? rewrittenExp
        : `${ex.explanation}\n\n---\n\n【补充参考解析】\n${rewrittenExp}`
    }
  }

  return {
    nextStem: unescapeImportedMarkdown(nextStem),
    nextMaterial: unescapeImportedMarkdown(nextMaterial),
    nextExplanation: unescapeImportedMarkdown(nextExplanation),
    beforeRep,
    finalRep: inspectShenlunMaterialQuality(nextMaterial, {
      explanation: nextExplanation,
      category: ex.category,
      stem: nextStem
    })
  }
}

export { looseSignature, stripPunct, unescapeImportedMarkdown }
