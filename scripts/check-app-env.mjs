#!/usr/bin/env node
// build:app 前置防废包门禁：原生 App 运行在 capacitor:// / https://localhost 源，
// 缺失 VITE_API_BASE_URL 会导致所有 API 请求发往本地壳自身而静默失效。
const apiBaseUrl = (process.env.VITE_API_BASE_URL ?? '').trim()
const allowEmpty = process.env.ALLOW_EMPTY_API_BASE_URL === '1'

if (!apiBaseUrl && !allowEmpty) {
  console.error(
    '[build:app] 缺少环境变量 VITE_API_BASE_URL，已中止构建（防止打出错配废包）。\n' +
      '  示例（PowerShell）：$env:VITE_API_BASE_URL="https://api.tizhou.example.com"; npm run build:app\n' +
      '  示例（bash）：VITE_API_BASE_URL=https://api.tizhou.example.com npm run build:app\n' +
      '  如确需构建空地址包用于离线 UI 调试，请显式设置 ALLOW_EMPTY_API_BASE_URL=1'
  )
  process.exit(1)
}
if (apiBaseUrl) {
  try {
    const parsed = new URL(apiBaseUrl)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('protocol must be http or https')
    }
  } catch {
    console.error(`[build:app] VITE_API_BASE_URL 不是合法的 http(s) 地址：${apiBaseUrl}`)
    process.exit(1)
  }
}
