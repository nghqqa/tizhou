#!/usr/bin/env node
/**
 * 独立 smoke 构建验证：
 * - 支持 --unpacked-dir <dir> 直接复用已打好的解包目录（如 dist/win-unpacked），避免发版重复打包
 * - 默认构建并解包到 dist-smoke/（不污染正式 dist/），仅打 win-unpacked（--dir），通过后自动清理
 * - 检测源码是否比 out/main/index.js 更新，避免误测旧 out/ 产物
 * - 使用独立数据目录（不影响真实用户数据），断言 SMOKE_READY + exit 0 + stderr 无致命错误
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'

const ROOT = resolve(import.meta.dirname, '..')
const SMOKE_DIST = join(ROOT, 'dist-smoke')
const SMOKE_DATA_DIR = join(tmpdir(), `tizhou-smoke-${randomUUID().slice(0, 8)}`)
const IS_WIN = process.platform === 'win32'
const NPM_BIN = IS_WIN ? 'npm.cmd' : 'npm'
const NPX_BIN = IS_WIN ? 'npx.cmd' : 'npx'

function parseSmokeArgs(argv) {
  let unpackedDir = ''
  let forceBuild = false
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--rebuild') forceBuild = true
    else if (arg === '--unpacked-dir') unpackedDir = String(argv[++i] ?? '')
    else if (arg.startsWith('--unpacked-dir=')) unpackedDir = arg.slice('--unpacked-dir='.length)
  }
  return { unpackedDir: unpackedDir.trim(), forceBuild }
}

function latestMtimeMs(targetPath) {
  if (!existsSync(targetPath)) return 0
  const st = statSync(targetPath)
  if (!st.isDirectory()) return st.mtimeMs
  let max = st.mtimeMs
  for (const entry of readdirSync(targetPath, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'out') continue
    const childMax = latestMtimeMs(join(targetPath, entry.name))
    if (childMax > max) max = childMax
  }
  return max
}

function isOutStale(outEntry) {
  if (!existsSync(outEntry)) return true
  const outTime = statSync(outEntry).mtimeMs
  const watchTargets = [
    join(ROOT, 'src', 'main'),
    join(ROOT, 'src', 'preload'),
    join(ROOT, 'src', 'shared'),
    join(ROOT, 'src', 'renderer'),
    join(ROOT, 'electron.vite.config.ts'),
    join(ROOT, 'package.json')
  ]
  return watchTargets.some((target) => latestMtimeMs(target) > outTime)
}

const { unpackedDir, forceBuild } = parseSmokeArgs(process.argv.slice(2))
const usingCustomDir = Boolean(unpackedDir)
const targetUnpackedDir = usingCustomDir
  ? resolve(ROOT, unpackedDir)
  : join(SMOKE_DIST, 'win-unpacked')
const exeName = IS_WIN ? '题舟.exe' : 'tizhou'
const smokeExe = join(targetUnpackedDir, exeName)

if (!usingCustomDir) {
  // 1. 清理旧 smoke 产物
  if (existsSync(SMOKE_DIST)) rmSync(SMOKE_DIST, { recursive: true, force: true })
  console.log(`[smoke] 清理 ${SMOKE_DIST}`)

  // 2. 确保 out/ 存在且不陈旧（避免误测旧构建产物）
  const outEntry = join(ROOT, 'out', 'main', 'index.js')
  if (forceBuild || isOutStale(outEntry)) {
    console.log('[smoke] out/ 缺失或已陈旧，先执行 npm run build ...')
    execFileSync(NPM_BIN, ['run', 'build'], {
      cwd: ROOT,
      stdio: 'inherit',
      timeout: 180000,
      shell: IS_WIN
    })
  }

  // 3. 仅解包到 dist-smoke/（避免白打一遍完整 NSIS 安装包，不影响 dist/）
  console.log('[smoke] 解包到 dist-smoke/ ...')
  const targetFlags = IS_WIN ? ['--win', '--dir'] : ['--dir']
  execFileSync(
    NPX_BIN,
    ['electron-builder', ...targetFlags, '--config.directories.output=dist-smoke'],
    { cwd: ROOT, stdio: 'inherit', timeout: 300000, shell: IS_WIN }
  )
} else {
  console.log(`[smoke] 复用已解包目录: ${targetUnpackedDir}`)
}

// 4. 验证可执行文件存在
if (!existsSync(smokeExe)) {
  console.error(`[smoke] FAIL: 未找到 ${smokeExe}`)
  process.exit(1)
}
console.log(`[smoke] exe 存在: ${smokeExe}`)

// 5. 启动 --smoke-test，使用独立数据目录
console.log(`[smoke] 数据目录: ${SMOKE_DATA_DIR}`)
const result = spawnSync(smokeExe, ['--smoke-test'], {
  timeout: 60000,
  encoding: 'utf8',
  env: {
    ...process.env,
    WORKBENCH_SMOKE_DATA_DIR: SMOKE_DATA_DIR
  }
})

// 6. 断言退出码
if (result.status !== 0) {
  console.error(`[smoke] FAIL: 退出码 ${result.status}`)
  console.error('[smoke] stdout:', result.stdout)
  console.error('[smoke] stderr:', result.stderr)
  process.exit(1)
}
console.log('[smoke] 退出码: 0 ✓')

// 7. 断言 stdout 包含 SMOKE_READY
if (!result.stdout.includes('SMOKE_READY')) {
  console.error('[smoke] FAIL: stdout 未包含 SMOKE_READY')
  console.error('[smoke] stdout:', result.stdout)
  process.exit(1)
}
console.log('[smoke] SMOKE_READY ✓')

// 8. 断言 stderr 无致命错误
const stderr = result.stderr || ''
const FATAL_PATTERNS = ['Uncaught Exception', 'SyntaxError', 'SMOKE_FAIL', 'Cannot find module']
for (const pattern of FATAL_PATTERNS) {
  if (stderr.includes(pattern)) {
    console.error(`[smoke] FAIL: stderr 包含 "${pattern}"`)
    console.error('[smoke] stderr:', stderr)
    process.exit(1)
  }
}
console.log('[smoke] stderr 无致命错误 ✓')

// 9. 清理 smoke 临时数据目录；通过后一并清理 dist-smoke/ 避免堆积
try {
  if (existsSync(SMOKE_DATA_DIR)) rmSync(SMOKE_DATA_DIR, { recursive: true, force: true })
  if (!usingCustomDir && existsSync(SMOKE_DIST)) {
    rmSync(SMOKE_DIST, { recursive: true, force: true })
    console.log(`[smoke] 已清理 ${SMOKE_DIST} ✓`)
  }
} catch {
  // 清理失败不阻断
}

console.log('')
console.log('[smoke] 全部断言通过')
process.exit(0)
