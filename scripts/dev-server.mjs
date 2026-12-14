#!/usr/bin/env node
// 开发模式的 Node 服务端：监听 src/ 变更 → 用 vite.server.config.ts 重新打包 → 自动重启子进程。
// 与生产共用同一份打包配置，开发时跑的就是将来部署的产物形态；命令行参数原样转给服务端。
import { spawn } from 'node:child_process'
import { build } from 'vite'

const forwardArgs = process.argv.slice(2)
let child
let stopping = false

function stopChild() {
  return new Promise((resolveStopped) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      child = undefined
      resolveStopped()
      return
    }
    child.once('exit', () => {
      child = undefined
      resolveStopped()
    })
    child.kill()
  })
}

async function startChild() {
  await stopChild()
  if (stopping) return
  child = spawn(
    process.execPath,
    ['--enable-source-maps', 'dist-server/index.js', ...forwardArgs],
    {
      // stdin 用管道而不是继承：本进程被强制结束（如 IDE 的停止按钮）时管道随之关闭，
      // 服务端看到 stdin 结束就自行退出，不会留下占着端口的孤儿进程
      stdio: ['pipe', 'inherit', 'inherit'],
      env: { ...process.env, TIZHOU_DEV_SUPERVISOR: '1' }
    }
  )
  child.on('exit', (code) => {
    // 启动失败（如还没构建题库）时保持监听：修好后保存任意源文件即可重启，不必重跑本命令
    if (!stopping && code !== 0)
      console.error(`[dev:server] 服务端已退出（退出码 ${code}）。修复后保存任意源文件会自动重启。`)
    child = undefined
  })
}

const watcher = await build({
  configFile: 'vite.server.config.ts',
  logLevel: 'warn',
  build: { watch: {} }
})

watcher.on('event', (event) => {
  if (event.code === 'END') {
    void startChild()
  } else if (event.code === 'ERROR') {
    const detail = event.error?.message ?? event.error ?? ''
    console.error(`[dev:server] 服务端打包失败，修正后会自动重试：${detail}`)
  }
})

async function shutdown() {
  stopping = true
  await stopChild()
  await watcher.close()
  process.exit(0)
}

process.once('SIGINT', () => void shutdown())
process.once('SIGTERM', () => void shutdown())
