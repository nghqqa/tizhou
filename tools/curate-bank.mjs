#!/usr/bin/env node
// 题库「零成本扩容」独立精修命令行：
// - --dry-run 只探测并输出详细变动统计与分布预览，不写磁盘；
// - --apply 将变动原子写回原 Markdown 题目文件（可选 --backup-dir 保存修改前快照）。
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync
} from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { argv, exit } from 'node:process'
import matter from 'gray-matter'
import { questionMarkdown } from './lib/import-core.mjs'
import { curateXingceBankItems } from './lib/bank-curation.mjs'

const SKIP_DIRS = new Set(['assets', 'xingce-knowledge', 'shenlun-knowledge', '.git'])

function parseArgs(args) {
  const opts = {
    vaultDir: '',
    dryRun: true,
    apply: false,
    backupDir: '',
    reportPath: ''
  }
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]
    if (token === '--vault') opts.vaultDir = args[++i] ?? ''
    else if (token === '--apply') {
      opts.apply = true
      opts.dryRun = false
    } else if (token === '--dry-run') {
      opts.dryRun = true
      opts.apply = false
    } else if (token === '--backup-dir') opts.backupDir = args[++i] ?? ''
    else if (token === '--report') opts.reportPath = args[++i] ?? ''
  }
  return opts
}

function walkQuestionFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue
      walkQuestionFiles(join(dir, entry.name), out)
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      out.push(join(dir, entry.name))
    }
  }
  return out
}

function loadQuestionItem(rootDir, absPath) {
  const raw = readFileSync(absPath, 'utf8')
  const parsed = matter(raw)
  const d = parsed.data
  if (!d || d.kind === 'knowledge' || d.kind === 'method' || d.kind === 'pattern') return null
  if (!d.id || !d.subject) return null
  return {
    absPath,
    relPath: relative(rootDir, absPath).replace(/\\/g, '/'),
    raw,
    item: {
      id: String(d.id),
      subject: String(d.subject),
      category: String(d.category ?? ''),
      tags: Array.isArray(d.tags) ? d.tags : [],
      source: String(d.source ?? ''),
      sourceFile: String(d.sourceFile ?? ''),
      ...(d.repairedFrom ? { repairedFrom: String(d.repairedFrom) } : {}),
      generatedBy: String(d.generatedBy ?? 'direct-import'),
      ...(d.year ? { year: Number(d.year) } : {}),
      ...(d.region ? { region: String(d.region) } : {}),
      ...(d.paper ? { paper: String(d.paper) } : {}),
      ...(d.groupId ? { groupId: String(d.groupId) } : {}),
      ...(Number.isFinite(Number(d.groupOrder)) ? { groupOrder: Number(d.groupOrder) } : {}),
      questionType: String(d.questionType ?? 'single'),
      difficulty: Number(d.difficulty ?? 2),
      ...(d.material ? { material: String(d.material) } : {}),
      stem: String(d.stem ?? ''),
      options: Array.isArray(d.options) ? d.options : [],
      answer: Array.isArray(d.answer) ? d.answer : [],
      explanation: String(d.explanation ?? ''),
      ...(Array.isArray(d.papers) ? { papers: d.papers } : {})
    }
  }
}

function itemsEqual(a, b) {
  return (
    a.category === b.category &&
    a.difficulty === b.difficulty &&
    a.paper === b.paper &&
    a.groupId === b.groupId &&
    a.groupOrder === b.groupOrder &&
    a.material === b.material &&
    a.stem === b.stem &&
    a.explanation === b.explanation &&
    JSON.stringify(a.options) === JSON.stringify(b.options) &&
    JSON.stringify(a.papers ?? null) === JSON.stringify(b.papers ?? null)
  )
}

function main() {
  const opts = parseArgs(argv.slice(2))
  if (!opts.vaultDir) {
    console.error(
      '用法：node tools/curate-bank.mjs --vault <目录> [--dry-run | --apply] [--backup-dir <目录>] [--report <路径>]'
    )
    exit(1)
  }
  const vaultRoot = resolve(opts.vaultDir)
  const files = walkQuestionFiles(vaultRoot)
  console.log(`[curate-bank] 扫描 ${files.length} 个 Markdown 文件...`)

  const records = []
  const byId = new Map()
  for (const file of files) {
    const rec = loadQuestionItem(vaultRoot, file)
    if (!rec) continue
    records.push(rec)
    byId.set(rec.item.id, rec)
  }

  const xingceInputs = records.filter((r) => r.item.subject === 'xingce').map((r) => r.item)
  const { items: curated, stats } = curateXingceBankItems(xingceInputs)

  const changedFiles = []
  const catDist = {}
  const diffDist = {}
  for (const nextItem of curated) {
    catDist[nextItem.category] = (catDist[nextItem.category] || 0) + 1
    diffDist[nextItem.difficulty] = (diffDist[nextItem.difficulty] || 0) + 1
    const rec = byId.get(nextItem.id)
    if (!rec || itemsEqual(rec.item, nextItem)) continue
    changedFiles.push({ rec, nextItem })
  }

  const summary = {
    mode: opts.dryRun ? 'dry-run' : 'apply',
    vaultRoot,
    scannedFiles: files.length,
    loadedQuestions: records.length,
    changedFiles: changedFiles.length,
    stats,
    categoryDist: Object.fromEntries(Object.entries(catDist).sort((a, b) => b[1] - a[1])),
    difficultyDist: diffDist
  }

  if (!opts.dryRun && changedFiles.length > 0) {
    const backupRoot = opts.backupDir ? resolve(opts.backupDir) : ''
    let written = 0
    for (const { rec, nextItem } of changedFiles) {
      if (backupRoot) {
        const bPath = join(backupRoot, rec.relPath)
        if (!existsSync(bPath)) {
          mkdirSync(dirname(bPath), { recursive: true })
          writeFileSync(bPath, rec.raw, 'utf8')
        }
      }
      const nextMd = questionMarkdown(nextItem)
      const tmpPath = `${rec.absPath}.${process.pid}.tmp`
      writeFileSync(tmpPath, nextMd, 'utf8')
      renameSync(tmpPath, rec.absPath)
      written += 1
    }
    console.log(
      `[curate-bank] 已原子写回 ${written} 个文件（源文件备份目录：${backupRoot || '未指定'}）`
    )
  } else {
    console.log(`[curate-bank] dry-run 完成，待写回文件：${changedFiles.length}`)
  }

  console.log(JSON.stringify(summary, null, 2))
  if (opts.reportPath) {
    const rp = resolve(opts.reportPath)
    mkdirSync(dirname(rp), { recursive: true })
    writeFileSync(rp, `${JSON.stringify(summary, null, 2)}\n`, 'utf8')
  }
}

main()
