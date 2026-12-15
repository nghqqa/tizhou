import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { isDirectExecution, parseCliFlags } from './cli'
import { loadDotEnv, resolveServerConfig } from './config'
import { createWorkbenchServer } from './http-server'

const USAGE = [
  '题舟 Node 服务端：为网页端提供账号与云同步、按用户隔离的学习库、只读题库、白名单 RPC、SSE 实时事件与图片附件',
  '',
  '用法：npm run start:server -- [选项]（开发模式用 npm run dev:server，参数相同）',
  '',
  '  --port <端口>       监听端口，默认 8787',
  '  --host <地址>       监听地址，默认 127.0.0.1；对外服务需显式指定 0.0.0.0',
  '  --bank <目录>       题库发布产物目录（server:build-bank 的输出），默认 server-data/catalog',
  '  --data <目录>       服务端数据目录（账号库、用户学习库），默认 server-data',
  '  --web <目录>        网页端静态产物目录（dist-web），存在时单端口托管；传空字符串可关闭',
  '  --origins <来源>    允许跨域访问的网页来源，逗号分隔（形如 https://tizhou.example.com）；',
  '                      服务端默认放行 Capacitor 移动壳来源（capacitor://localhost、https://localhost、http://localhost）',
  '  --public-hosts <主机> 允许作为 Host 头访问服务端的公开主机白名单，逗号分隔',
  '                      （形如 api.tizhou.com 或 192.168.1.5:8787）；App 或分域名访问外部后端时必须设置',
  '  --help              显示本说明',
  '',
  '配置来自环境变量与启动目录下的 .env（已在环境里设置的优先）。完整清单见仓库根目录的 .env.example，常用项：',
  '  TIZHOU_SECRET_KEY           加密用户 API Key 的主密钥，对外部署时必须设置',
  '  TIZHOU_AI_MODE              byok（用户自带 Key）| managed（平台统一提供）| hybrid（优先自带，否则平台）',
  '  TIZHOU_AI_PLATFORM_*        平台模型的服务类型、接口地址、模型名与 Key（managed / hybrid 需要）',
  '  TIZHOU_WEB_ORIGIN           允许跨域的网页来源，逗号分隔',
  '  TIZHOU_PUBLIC_HOSTS         允许访问的服务端公开 Host 白名单，逗号分隔'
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
    const flags = parseCliFlags(
      argv,
      {
        port: 'string',
        host: 'string',
        bank: 'string',
        data: 'string',
        web: 'string',
        origins: 'string',
        'public-hosts': 'string',
        help: 'boolean'
      },
      // --web "" 是「关闭静态托管」的约定写法
      { allowEmpty: ['web'] }
    )
    if (flags.help) {
      log(USAGE)
      return 0
    }
    // 先加载 .env 再解析配置：环境变量文件里的值要能参与后续所有配置项
    loadDotEnv()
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
      publicHosts: config.publicHosts,
      aiPolicy: config.aiPolicy,
      auth: config.auth,
      log
    })
    const bank = handle.catalog
    const format = new Intl.NumberFormat('zh-CN')
    const loopback =
      config.host === '127.0.0.1' || config.host === 'localhost' || config.host === '::1'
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
    log(`  数据目录    ${config.dataDir}（账号库 auth.sqlite，学习库 users/<用户>.sqlite）`)
    log(`  AI 策略     ${describeAiMode(config.aiPolicy)}`)
    log(
      loopback
        ? '  访问范围    仅本机回环地址'
        : `  访问范围    ${config.host}（局域网或公网可达）。所有接口均需登录令牌；请确认已设置 TIZHOU_SECRET_KEY 与 TIZHOU_WEB_ORIGIN`
    )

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

function describeAiMode(policy: ReturnType<typeof resolveServerConfig>['aiPolicy']): string {
  const limits = `每日限额 访客 ${policy.guestDailyLimit} 次 / 注册用户 ${policy.userDailyLimit} 次`
  if (policy.mode === 'byok')
    return `byok（用户自带 Key）${policy.platform ? '；平台模型已配置但未启用' : ''}`
  if (!policy.platform) return `${policy.mode}`
  return `${policy.mode}（平台模型 ${policy.platform.model}；${limits}）`
}

if (isDirectExecution(import.meta.url)) {
  process.on('unhandledRejection', (reason) => {
    console.error(
      `[tizhou-server] unhandledRejection: ${
        reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)
      }`
    )
  })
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
