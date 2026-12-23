// 服务端配置与基础设施单测：环境变量解析、.env 加载、安全启动检查、密码哈希、限流、客户端地址识别
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IncomingMessage } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AesGcmSecretCipher } from '../src/main/services/secret-cipher'
import { RateLimiter } from '../src/server/auth/rate-limit'
import { parseCliFlags } from '../src/server/cli'
import { hashPassword, verifyPassword } from '../src/server/auth/password'
import { loadDotEnv, resolveServerConfig, SERVER_ENV } from '../src/server/config'
import { clientAddressOf } from '../src/server/http-utils'
import {
  resolveSecretCipher,
  STRICT_SECRET_ENV_VAR,
  warnInsecureSecret
} from '../src/server/secret-key'

describe('resolveServerConfig', () => {
  it('未设置时全部取默认值：只监听本机回环地址、byok、默认会话与限流参数交给服务端兜底', () => {
    const config = resolveServerConfig({}, {})
    expect(config).toMatchObject({
      host: '127.0.0.1',
      port: 8787,
      allowedOrigins: [],
      publicHosts: [],
      aiPolicy: { mode: 'byok', guestDailyLimit: 5, userDailyLimit: 30 },
      auth: {
        sessionTtlDays: undefined,
        guestTtlDays: undefined,
        recoveryCodeTtlDays: undefined,
        guestRetentionDays: undefined,
        guestPerMinute: undefined,
        attemptsPerMinute: undefined,
        maxOpenUsers: undefined,
        trustProxy: undefined
      }
    })
    expect(config.dataDir.endsWith('server-data')).toBe(true)
    expect(config.bankDir.endsWith(join('server-data', 'catalog'))).toBe(true)
    // 仓库里已有 dist-web 产物时默认托管它，否则不托管
    if (config.staticDir !== undefined) expect(config.staticDir.endsWith('dist-web')).toBe(true)
  })

  it('环境变量逐项生效，命令行优先', () => {
    const env = {
      [SERVER_ENV.port]: '9000',
      [SERVER_ENV.host]: '0.0.0.0',
      [SERVER_ENV.sessionTtlDays]: '7',
      [SERVER_ENV.guestTtlDays]: '30',
      [SERVER_ENV.recoveryCodeTtlDays]: '3',
      [SERVER_ENV.guestRetentionDays]: '7',
      [SERVER_ENV.guestRateLimit]: '2',
      [SERVER_ENV.attemptRateLimit]: '5',
      [SERVER_ENV.maxOpenUsers]: '16',
      [SERVER_ENV.trustProxy]: '1',
      [SERVER_ENV.webOrigins]:
        'https://app.example.com, https://www.example.com, capacitor://localhost',
      [SERVER_ENV.publicHosts]: 'api.tizhou.example.com, 192.168.1.10:8787',
      TIZHOU_AI_MODE: 'managed',
      TIZHOU_AI_GUEST_DAILY_LIMIT: '1',
      TIZHOU_AI_PLATFORM_BASE_URL: 'https://platform.example.com/v1',
      TIZHOU_AI_PLATFORM_MODEL: 'm',
      TIZHOU_AI_PLATFORM_API_KEY: 'k'
    }
    const config = resolveServerConfig({ port: '9100' }, env)
    expect(config).toMatchObject({
      host: '0.0.0.0',
      // 命令行 --port 优先于 TIZHOU_PORT
      port: 9100,
      allowedOrigins: [
        'https://app.example.com',
        'https://www.example.com',
        'capacitor://localhost'
      ],
      publicHosts: ['api.tizhou.example.com', '192.168.1.10:8787'],
      aiPolicy: { mode: 'managed', guestDailyLimit: 1 },
      auth: {
        sessionTtlDays: 7,
        guestTtlDays: 30,
        recoveryCodeTtlDays: 3,
        guestRetentionDays: 7,
        guestPerMinute: 2,
        attemptsPerMinute: 5,
        maxOpenUsers: 16,
        trustProxy: true
      }
    })
    expect(resolveServerConfig({}, { [SERVER_ENV.trustProxy]: '0' }).auth.trustProxy).toBe(false)
    expect(resolveServerConfig({ 'public-hosts': 'API.Example.com:8787' }, {}).publicHosts).toEqual(
      ['api.example.com:8787']
    )
    expect(() =>
      resolveServerConfig({}, { [SERVER_ENV.publicHosts]: 'https://api.example.com' })
    ).toThrow(SERVER_ENV.publicHosts)
    expect(() => resolveServerConfig({}, { [SERVER_ENV.publicHosts]: '*.example.com' })).toThrow(
      SERVER_ENV.publicHosts
    )
  })

  it('不合法的数值与开关拒绝启动，并指出是哪个变量', () => {
    for (const [name, value] of [
      [SERVER_ENV.sessionTtlDays, '0'],
      [SERVER_ENV.guestRetentionDays, '-3'],
      [SERVER_ENV.maxOpenUsers, 'many'],
      [SERVER_ENV.guestRateLimit, '1.5']
    ] as const) {
      expect(() => resolveServerConfig({}, { [name]: value }), `${name}=${value}`).toThrow(name)
    }
    for (const value of ['yes', 'true', '2'])
      expect(() => resolveServerConfig({}, { [SERVER_ENV.trustProxy]: value }), value).toThrow(
        '只能是 0 或 1'
      )
  })

  it('--web 显式传空字符串关闭静态托管；其他选项传空值仍然报错', () => {
    const spec = { web: 'string', port: 'string' } as const
    expect(resolveServerConfig({ web: '' }, {}).staticDir).toBeUndefined()
    // 环境变量为空或没设置时照旧自动检测，不会被当成「关闭」
    expect(resolveServerConfig({}, { [SERVER_ENV.staticDir]: '' }).staticDir).toBe(
      resolveServerConfig({}, {}).staticDir
    )
    // 没有声明 allowEmpty 的调用方：空值照旧是用法错误
    expect(() => parseCliFlags(['--web', ''], spec)).toThrow('需要一个值')
    expect(parseCliFlags(['--web', '', '--port', '9000'], spec, { allowEmpty: ['web'] })).toEqual({
      web: '',
      port: '9000'
    })
    expect(parseCliFlags(['--web='], spec, { allowEmpty: ['web'] })).toEqual({ web: '' })
    // 放开的只有 web：端口传空值仍然报错，不会悄悄退回默认端口
    expect(() => parseCliFlags(['--port', ''], spec, { allowEmpty: ['web'] })).toThrow('需要一个值')
  })
})

describe('loadDotEnv', () => {
  const saved: Record<string, string | undefined> = {}
  const KEYS = ['TIZHOU_DOTENV_PROBE_A', 'TIZHOU_DOTENV_PROBE_B']

  afterEach(() => {
    for (const key of KEYS) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  })

  it('加载启动目录下的 .env；已在环境里设置的变量优先；文件不存在时静默返回 false', () => {
    const directory = mkdtempSync(join(tmpdir(), 'tizhou-dotenv-'))
    try {
      for (const key of KEYS) {
        saved[key] = process.env[key]
        delete process.env[key]
      }
      expect(loadDotEnv(directory)).toBe(false)
      writeFileSync(
        join(directory, '.env'),
        '# 注释行\nTIZHOU_DOTENV_PROBE_A=from_file\nTIZHOU_DOTENV_PROBE_B=from_file\n',
        'utf8'
      )
      process.env.TIZHOU_DOTENV_PROBE_A = 'from_environment'
      expect(loadDotEnv(directory)).toBe(true)
      expect(process.env.TIZHOU_DOTENV_PROBE_A).toBe('from_environment')
      expect(process.env.TIZHOU_DOTENV_PROBE_B).toBe('from_file')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe('warnInsecureSecret（安全启动检查）', () => {
  const logsOf = (): string[] => []
  const SECRET = 'TIZHOU_SECRET_KEY'

  afterEach(() => vi.unstubAllEnvs())

  it('只监听本机回环地址时不告警，也不受严格模式影响', () => {
    for (const host of ['127.0.0.1', 'localhost', '::1']) {
      const logs = logsOf()
      expect(() =>
        warnInsecureSecret({ [STRICT_SECRET_ENV_VAR]: '1' }, host, (line) => logs.push(line))
      ).not.toThrow()
      expect(logs).toEqual([])
    }
  })

  it('对外监听但没有显式主密钥：输出强告警；显式设置了主密钥或由调用方注入时不告警', () => {
    const logs = logsOf()
    warnInsecureSecret({}, '0.0.0.0', (line) => logs.push(line))
    expect(logs.join('\n')).toContain('安全警告')
    expect(logs.join('\n')).toContain(SECRET)
    expect(logs.join('\n')).toContain(STRICT_SECRET_ENV_VAR)
    const quiet = logsOf()
    warnInsecureSecret({ [SECRET]: AesGcmSecretCipher.generateMasterKey() }, '::', (line) =>
      quiet.push(line)
    )
    warnInsecureSecret({}, '192.168.1.10', (line) => quiet.push(line), true)
    expect(quiet).toEqual([])
  })

  it('严格模式：对外监听且没有显式主密钥时拒绝启动', () => {
    expect(() => warnInsecureSecret({ [STRICT_SECRET_ENV_VAR]: '1' }, '0.0.0.0')).toThrow(
      '拒绝启动'
    )
    expect(() => warnInsecureSecret({ [STRICT_SECRET_ENV_VAR]: '0' }, '0.0.0.0')).not.toThrow()
  })

  it('未设置主密钥时在数据目录生成并落盘，之后每次启动复用同一把', () => {
    vi.stubEnv(SECRET, '')
    const directory = mkdtempSync(join(tmpdir(), 'tizhou-secret-'))
    try {
      const logs = logsOf()
      const first = resolveSecretCipher(process.env, directory, (line) => logs.push(line))
      const sealed = first.encrypt('一把需要留住的 Key')
      expect(logs.join('\n')).toContain('已在数据目录生成主密钥')
      // 换一个实例（模拟重启）必须能解开上次加密的内容
      expect(resolveSecretCipher(process.env, directory).decrypt(sealed)).toBe('一把需要留住的 Key')
      const keyPath = join(directory, 'secret.key')
      writeFileSync(keyPath, '这不是一把合法的密钥', 'utf8')
      expect(() => resolveSecretCipher(process.env, directory)).toThrow('内容无效')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe('密码哈希（scrypt）', () => {
  it('同一密码每次加盐不同、都能校验通过；错误密码与被篡改的哈希都通不过', async () => {
    const password = '正确的马-电池-订书钉'
    const first = await hashPassword(password)
    const second = await hashPassword(password)
    expect(first).not.toBe(second)
    expect(first.split('$')).toHaveLength(6)
    expect(first.startsWith('scrypt$')).toBe(true)
    expect(await verifyPassword(password, first)).toBe(true)
    expect(await verifyPassword(password, second)).toBe(true)
    expect(await verifyPassword(`${password} `, first)).toBe(false)
    expect(await verifyPassword('错误密码', first)).toBe(false)
    // 哈希被改动一位：解不出来
    expect(await verifyPassword(password, `${first.slice(0, -2)}AA`)).toBe(false)
  })

  it('格式不合法的哈希记录一律判为不匹配，且不会因为离谱的参数把进程拖死', async () => {
    for (const stored of [
      '',
      'plaintext',
      'scrypt$1$1$1$abc',
      'scrypt$abc$8$3$salt$hash',
      'scrypt$3$8$3$salt$hash',
      'scrypt$999999999999$8$3$salt$hash',
      'md5$5$f4k3'
    ]) {
      expect(await verifyPassword('任意密码', stored), stored).toBe(false)
    }
  })
})

describe('RateLimiter', () => {
  it('窗口内超过上限后拒绝，窗口滑过后恢复；不同的键互不影响', () => {
    const limiter = new RateLimiter(2, 1000)
    expect(limiter.allow('a', 0)).toBe(true)
    expect(limiter.allow('a', 500)).toBe(true)
    expect(limiter.allow('a', 600)).toBe(false)
    expect(limiter.allow('b', 600)).toBe(true)
    // 1000ms 时第一笔已滑出窗口
    expect(limiter.allow('a', 1000)).toBe(true)
    expect(limiter.allow('a', 1001)).toBe(false)
    expect(limiter.allow('a', 1501)).toBe(true)
  })

  it('sweep 清掉窗口内没有记录的键', () => {
    const limiter = new RateLimiter(5, 100)
    limiter.allow('a', 0)
    limiter.allow('b', 50)
    expect(limiter.trackedKeys).toBe(2)
    limiter.sweep(75)
    expect(limiter.trackedKeys).toBe(2)
    // 窗口 100ms：t=151 时两笔记录（t=0 与 t=50）都已滑出窗口
    limiter.sweep(151)
    expect(limiter.trackedKeys).toBe(0)
  })

  it('超过 maxKeys 容量上限时淘汰最旧键，避免无界内存增长', () => {
    const limiter = new RateLimiter(5, 60_000, 3)
    expect(limiter.allow('ip-1', 100)).toBe(true)
    expect(limiter.allow('ip-2', 200)).toBe(true)
    expect(limiter.allow('ip-3', 300)).toBe(true)
    expect(limiter.trackedKeys).toBe(3)
    expect(limiter.allow('ip-4', 400)).toBe(true)
    expect(limiter.trackedKeys).toBe(3)
    expect(limiter.allow('ip-1', 500)).toBe(true)
    expect(limiter.trackedKeys).toBe(3)
  })

  it('参数不合法时拒绝构造', () => {
    expect(() => new RateLimiter(0, 1000)).toThrow('正整数')
    expect(() => new RateLimiter(1, 0)).toThrow('正整数')
    expect(() => new RateLimiter(1.5, 1000)).toThrow('正整数')
  })
})

describe('clientAddressOf（限流用的客户端地址）', () => {
  const request = (headers: Record<string, string>, remoteAddress = '10.0.0.9'): IncomingMessage =>
    ({ headers, socket: { remoteAddress } }) as unknown as IncomingMessage

  it('默认只认连接对端地址：任何人都能伪造 X-Forwarded-For，不能拿它当限流依据', () => {
    expect(clientAddressOf(request({ 'x-forwarded-for': '1.2.3.4' }), false)).toBe('10.0.0.9')
  })

  it('声明前面有可信代理后，取 X-Forwarded-For 里最后一个地址（最靠近服务端的那台代理写下的）', () => {
    expect(clientAddressOf(request({ 'x-forwarded-for': '203.0.113.5, 10.0.0.1' }), true)).toBe(
      '10.0.0.1'
    )
    expect(clientAddressOf(request({ 'x-forwarded-for': '203.0.113.5' }), true)).toBe('203.0.113.5')
    // 没有这个头时退回连接对端地址
    expect(clientAddressOf(request({}), true)).toBe('10.0.0.9')
    expect(clientAddressOf(request({ 'x-forwarded-for': ' , ' }), true)).toBe('10.0.0.9')
  })
})
