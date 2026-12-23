#!/usr/bin/env node
/**
 * 统一版本号同步脚本：一次更新根仓、website、Android Gradle 与 iOS Xcode 项目版本号。
 *
 * 用法：
 *   node scripts/bump-version.mjs 1.0.64             同步全部端为 1.0.64（Android versionName 默认加 -preview）
 *   node scripts/bump-version.mjs 1.0.64 --stable    Android versionName 也设为 1.0.64（正式版）
 *   node scripts/bump-version.mjs 1.0.64 --dry-run   仅打印变更，不写入磁盘
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const VERSION_RE = /^\d+\.\d+\.\d+$/

export function computeVersionCode(version) {
  const [major, minor, patch] = version.split('.').map(Number)
  if (!Number.isInteger(major) || !Number.isInteger(minor) || !Number.isInteger(patch)) {
    throw new Error(`非法版本号：${version}`)
  }
  if (minor >= 100 || patch >= 100) {
    throw new Error(`minor/patch 必须 < 100 以保证 versionCode 严格递增：${version}`)
  }
  return major * 10000 + minor * 100 + patch
}

function updateJsonVersion(relPath, nextVersion, dryRun) {
  const full = path.join(ROOT, relPath)
  const data = JSON.parse(fs.readFileSync(full, 'utf8'))
  const prev = data.version
  data.version = nextVersion
  if (data.packages?.['']) data.packages[''].version = nextVersion
  if (!dryRun) fs.writeFileSync(full, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
  console.log(`[bump] ${relPath}: ${prev} -> ${nextVersion}${dryRun ? ' (dry-run)' : ''}`)
}

function updateRegexFile(relPath, replacements, dryRun) {
  const full = path.join(ROOT, relPath)
  let text = fs.readFileSync(full, 'utf8')
  for (const { pattern, replace, label } of replacements) {
    if (!pattern.test(text)) throw new Error(`${relPath} 未匹配到 ${label}`)
    text = text.replace(pattern, replace)
  }
  if (!dryRun) fs.writeFileSync(full, text, 'utf8')
  console.log(`[bump] ${relPath}: 已同步${dryRun ? ' (dry-run)' : ''}`)
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))

if (isDirectRun) {
  const args = process.argv.slice(2)
  const dryRun = args.includes('--dry-run')
  const stable = args.includes('--stable')
  const version = args.find((item) => !item.startsWith('--')) ?? ''
  if (!VERSION_RE.test(version)) {
    console.error('用法：node scripts/bump-version.mjs <X.Y.Z> [--stable] [--dry-run]')
    process.exit(1)
  }
  const versionCode = computeVersionCode(version)
  const androidVersionName = stable ? version : `${version}-preview`

  updateJsonVersion('package.json', version, dryRun)
  updateJsonVersion('package-lock.json', version, dryRun)
  updateJsonVersion('website/package.json', version, dryRun)
  updateJsonVersion('website/package-lock.json', version, dryRun)
  updateRegexFile(
    'android/app/build.gradle',
    [
      { pattern: /versionCode\s+\d+/, replace: `versionCode ${versionCode}`, label: 'versionCode' },
      {
        pattern: /versionName\s+"[^"]+"/,
        replace: `versionName "${androidVersionName}"`,
        label: 'versionName'
      }
    ],
    dryRun
  )
  updateRegexFile(
    'ios/App/App.xcodeproj/project.pbxproj',
    [
      {
        pattern: /CURRENT_PROJECT_VERSION = \d+;/g,
        replace: `CURRENT_PROJECT_VERSION = ${versionCode};`,
        label: 'CURRENT_PROJECT_VERSION'
      },
      {
        pattern: /MARKETING_VERSION = [^;]+;/g,
        replace: `MARKETING_VERSION = ${version};`,
        label: 'MARKETING_VERSION'
      }
    ],
    dryRun
  )
  console.log(
    `[bump] 完成：version=${version}, versionCode=${versionCode}, android=${androidVersionName}`
  )
}
