import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { isDirectExecution, parseCliFlags } from './cli'
import { resolveServerConfig } from './config'
import { createWorkbenchServer } from './http-server'

const USAGE = [
  '题舟 Node 服务端：为网页端提供只读题库、白名单 RPC、SSE 实时事件与图片附件',
  '',
  '用法：npm run start:server -- [选项]（开发模式用 npm run dev:server，参数相同）',
  '',
  '  --port <端口>       监听端口，默认 8787',
  '  --host <地址>       监听地址，默认 127.0.0.1；对外服务需显式指定 0.0.0.0',
  '  --bank <目录>       题库发布产物目录（server:build-bank 的输出），默认 server-data/catalog',
  '  --data <目录>       服务端数据目录（用户库、备份），默认 server-data',
  '  --web <目录>        网页端静态产物目录（dist-web），存在时单端口托管；传空字符串可关闭',
  '  --origins <来源>    允许跨域访问的网页来源，逗号分隔（形如 https://tizhou.example.com）；',
  '                      不指定时只接受本机回环主机名上的同源请求。对外部署时必须把网页端',
  '                      与接口各自的来源都列进来：服务端只响应这些主机名与 127.0.0.1 / localhost',
  '  --help              显示本说明',
  '',
  '环境变量（命令行优先）：TIZHOU_PORT、TIZHOU_HOST、TIZHOU_BANK_DIR、TIZHOU_DATA_DIR、',
  'TIZHOU_STATIC_DIR、TIZHOU_WEB_ORIGIN、TIZHOU_SECRET_KEY（加密 API Key 的主密钥，对外部署时必须设置）'
].join('\n')

/** 命令行入口：启动服务端并挂起直到进程收到中断信号，返回进程退出码 */
export async function runServerCli(
  argv: readonly string[],
  io: {
    log?: (line: string) => void
    error?: (line: string) => void
  } = {}
): Promise<number> {
  const log = io.log ?? ((line: string) => console.log(line))
  const error = io.error ?? ((line: string) => console.error(line))
  try {
    const flags = parseCliFlags(argv, {
      port: 'string',
      host: 'string',
      bank: 'string',
      data: 'string',
      web: 'string',
      origins: 'string',
      help: 'boolean'
    })
    if (flags.help) {
      log(USAGE)
      return 0
    }
    const config = resolveServerConfig(flags)
    let staticDir = config.staticDir
    if (staticDir && !existsSync(join(staticDir, 'index.html'))) {
      log(
        `未找到 ${join(staticDir, 'index.html')}：本次不托管网页端（执行 npm run build:web 后重启即可）`
      )
      staticDir = undefined
    }
    const handle = await createWorkbenchServer({
      host: config.host,
      port: config.port,
      bankDir: config.bankDir,
      dataDir: config.dataDir,
      staticDir,
      allowedOrigins: config.allowedOrigins,
      log
    })
    const bank = handle.catalog
    const format = new Intl.NumberFormat('zh-CN')
    log(`题舟服务端 v${handle.runtime.version} 已启动`)
    log(`  接口地址    ${handle.origin}`)
    log(
      staticDir
        ? `  网页端      ${handle.origin}/ （单端口托管 ${staticDir}）`
        : '  网页端      未托管静态文件（开发时由 npm run dev:web 提供，/api 代理到本服务）'
    )
    log(
      `  题库        ${bank.vault.name} · ${format.format(bank.questionCount)} 题 · ${format.format(bank.documentCount)} 文档 · ${format.format(handle.assetCount)} 个图片附件`
    )
    log(`  发布 ID     ${bank.bankId}（构建于 ${bank.builtAt}）`)
    log(`  数据目录    ${config.dataDir}`)
    // 本阶段没有登录鉴权：监听非回环地址等于把学习数据接口暴露给整个网段，必须明确提示
    if (config.host !== '127.0.0.1' && config.host !== 'localhost' && config.host !== '::1')
      log(
        `  警告        当前版本未启用登录鉴权，却监听了 ${config.host}：同一网络内的任何设备都能读写这里的学习数据`
      )
    else log('  提示        当前版本未启用登录鉴权，仅监听本机回环地址')

    await new Promise<void>((resolveClosed) => {
      const shutdown = (reason: string): void => {
        log(`${reason}，正在关闭服务端…`)
        void handle.close().then(
          () => resolveClosed(),
          () => resolveClosed()
        )
      }
      process.once('SIGINT', () => shutdown('收到 SIGINT'))
      process.once('SIGTERM', () => shutdown('收到 SIGTERM'))
      // 开发模式由 scripts/dev-server.mjs 托管，stdin 是通往父进程的管道：父进程被强制结束时管道随之关闭，
      // 服务端据此自行退出，不会留下占着端口的孤儿进程。只在显式标记时启用，
      // 避免在 stdin 天生就是关闭状态的托管环境里误退出
      if (process.env.TIZHOU_DEV_SUPERVISOR === '1') {
        process.stdin.once('end', () => shutdown('开发托管进程已退出'))
        process.stdin.resume()
      }
    })
    return 0
  } catch (caught: unknown) {
    error(`服务端启动失败：${caught instanceof Error ? caught.message : String(caught)}`)
    return 1
  }
}

if (isDirectExecution(import.meta.url)) {
  void runServerCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code
    },
    (caught: unknown) => {
      console.error(caught instanceof Error ? (caught.stack ?? caught.message) : String(caught))
      process.exitCode = 1
    }
  )
}
