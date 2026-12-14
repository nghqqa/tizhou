import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { AesGcmSecretCipher, SECRET_KEY_ENV_VAR } from '../main/services/secret-cipher'

/** 数据目录主密钥文件名：环境变量缺省时使用 */
const DATA_DIR_KEY_FILE = 'secret.key'

/** 开启后，对外监听却没有显式主密钥时拒绝启动（而不是只告警） */
export const STRICT_SECRET_ENV_VAR = 'TIZHOU_STRICT_SECRET_KEY'

/**
 * 解析服务端主密钥。优先环境变量 TIZHOU_SECRET_KEY（对外部署时必须显式设置，AesGcmSecretCipher.fromEnv 没有默认密钥）；
 * 未设置时回退到数据目录下的 secret.key：首次启动随机生成并落盘，之后每次启动复用。
 * 这只是把密钥的存放位置从环境变量换成本机文件，适合本机自用的开发与验证；
 * 文件一旦丢失，库里已保存的 API Key 密文就无法再解开，需要重新填写。
 */
export function resolveSecretCipher(
  env: NodeJS.ProcessEnv,
  dataDir: string,
  log: (line: string) => void = () => {}
): AesGcmSecretCipher {
  if (env[SECRET_KEY_ENV_VAR]?.trim()) return AesGcmSecretCipher.fromEnv(env)
  mkdirSync(dataDir, { recursive: true })
  const keyPath = join(dataDir, DATA_DIR_KEY_FILE)
  if (existsSync(keyPath)) {
    try {
      return AesGcmSecretCipher.fromEnv({ [SECRET_KEY_ENV_VAR]: readFileSync(keyPath, 'utf8') })
    } catch {
      throw new Error(
        `数据目录主密钥文件 ${keyPath} 内容无效：请删除该文件后重启（库中已保存的 API Key 需要重新填写），或改用环境变量 ${SECRET_KEY_ENV_VAR}`
      )
    }
  }
  const generated = AesGcmSecretCipher.generateMasterKey()
  // 仅文件所有者可读写；Windows 上 mode 只影响只读位，目录权限由系统接管
  writeFileSync(keyPath, `${generated}\n`, { encoding: 'utf8', mode: 0o600 })
  // 写入后立刻读回复核：磁盘有问题就现在失败，不要带着无法再次读取的密钥继续运行
  if (readFileSync(keyPath, 'utf8').trim() !== generated)
    throw new Error(`数据目录主密钥文件写入后复核失败：${keyPath}`)
  log(
    `未设置 ${SECRET_KEY_ENV_VAR}：已在数据目录生成主密钥 ${keyPath}（仅适合本机自用；对外部署请显式设置环境变量并妥善保管）`
  )
  return AesGcmSecretCipher.fromEnv({ [SECRET_KEY_ENV_VAR]: generated })
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])

/**
 * 安全启动检查：监听非回环地址（局域网或公网可达）却用着数据目录里自动生成的主密钥时给出强告警；
 * 开启 TIZHOU_STRICT_SECRET_KEY 后直接拒绝启动。密钥与数据放在同一块磁盘上，拿到数据目录就等于拿到
 * 全部用户的 API Key 密文与令牌哈希的解密能力，对外服务不应处于这种状态
 */
export function warnInsecureSecret(
  env: NodeJS.ProcessEnv,
  host: string,
  log: (line: string) => void = () => {},
  cipherInjected = false
): void {
  if (cipherInjected || env[SECRET_KEY_ENV_VAR]?.trim() || LOOPBACK_HOSTS.has(host)) return
  const warning = [
    '════════════════════════════════════════════════════════════════',
    `  安全警告：服务端监听 ${host}（本机之外可达），但没有设置 ${SECRET_KEY_ENV_VAR}。`,
    '  当前使用的是数据目录里自动生成的主密钥，它与用户数据存放在同一块磁盘上：',
    '  任何能读到数据目录的人都能解密全部用户的 API Key 密文。',
    `  对外部署请显式设置 ${SECRET_KEY_ENV_VAR}（可用 AesGcmSecretCipher.generateMasterKey() 生成），`,
    `  并设置 ${STRICT_SECRET_ENV_VAR}=1 让缺少显式密钥时拒绝启动。`,
    '════════════════════════════════════════════════════════════════'
  ].join('\n')
  if (env[STRICT_SECRET_ENV_VAR]?.trim() === '1')
    throw new Error(
      `已开启 ${STRICT_SECRET_ENV_VAR}：监听 ${host} 时必须显式设置 ${SECRET_KEY_ENV_VAR}，拒绝启动`
    )
  log(warning)
}
