/** 命令行参数解析：只支持 `--key value`、`--key=value` 与布尔 `--flag`，不引入依赖 */
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export type CliFlagValue = string | true
export type CliFlags = Record<string, CliFlagValue>

export class CliUsageError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CliUsageError'
  }
}

export interface ParseCliFlagsOptions {
  /** 允许显式传空字符串的选项（形如 `--web ""` 或 `--web=`），用来表达「关闭」；其余选项传空值仍然报错 */
  allowEmpty?: readonly string[]
}

export function parseCliFlags(
  argv: readonly string[],
  spec: Readonly<Record<string, 'string' | 'boolean'>>,
  options: ParseCliFlagsOptions = {}
): CliFlags {
  const allowEmpty = new Set(options.allowEmpty ?? [])
  const flags: CliFlags = {}
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!
    if (!token.startsWith('--') || token === '--')
      throw new CliUsageError(`无法识别的参数：${token}`)
    const equals = token.indexOf('=')
    const name = equals === -1 ? token.slice(2) : token.slice(2, equals)
    if (!Object.hasOwn(spec, name)) throw new CliUsageError(`未知的选项：--${name}`)
    if (spec[name] === 'boolean') {
      if (equals !== -1) throw new CliUsageError(`--${name} 不接受值`)
      flags[name] = true
      continue
    }
    const value = equals === -1 ? argv[index + 1] : token.slice(equals + 1)
    if (equals === -1) index += 1
    if (value === undefined || (value === '' && !allowEmpty.has(name)))
      throw new CliUsageError(`--${name} 需要一个值`)
    flags[name] = value
  }
  return flags
}

export function flagString(flags: CliFlags, key: string): string | undefined {
  const value = flags[key]
  return typeof value === 'string' ? value : undefined
}

/** 当前模块是否作为脚本被直接执行（打包后为 dist-server/index.js 等）；被测试或其他模块导入时为 false */
export function isDirectExecution(importMetaUrl: string): boolean {
  const entry = process.argv[1]
  if (!entry) return false
  const invoked = resolve(entry)
  const self = fileURLToPath(importMetaUrl)
  // Windows 盘符大小写因启动方式而异，比较时不区分大小写
  return process.platform === 'win32'
    ? invoked.toLowerCase() === self.toLowerCase()
    : invoked === self
}
