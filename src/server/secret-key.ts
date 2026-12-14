import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { AesGcmSecretCipher, SECRET_KEY_ENV_VAR } from '../main/services/secret-cipher'

/** 数据目录主密钥文件名：环境变量缺省时使用 */
const DATA_DIR_KEY_FILE = 'secret.key'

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
