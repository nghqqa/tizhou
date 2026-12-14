import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

/** 敏感凭据（API Key 等）的加解密器：明文与密文都是字符串，密文直接落 encrypted_key 列 */
export interface SecretCipher {
  /** 当前环境能否加解密；不可用时 encrypt / decrypt 必须抛错而不是明文落盘 */
  isAvailable(): boolean
  encrypt(plainText: string): string
  decrypt(cipherText: string): string
}

/** 密文信封前缀：base64 字符集不含「.」，与桌面端 safeStorage 已落库的 base64 密文天然互斥，不会误读 */
export const AESGCM_ENVELOPE_PREFIX = 'aesgcm:v1:'

/** 服务端主密钥的环境变量名：只从环境显式注入，绝无默认密钥 */
export const SECRET_KEY_ENV_VAR = 'TIZHOU_SECRET_KEY'

const IV_BYTES = 12
const AUTH_TAG_BYTES = 16
const MASTER_KEY_BYTES = 32

/** Node 的 base64 解码会静默丢弃非法字符，用解码回编比对强制校验，防止垃圾输入伪装成合法数据 */
function tryDecodeStrictBase64(value: string): Buffer | null {
  const decoded = Buffer.from(value, 'base64')
  if (decoded.toString('base64').replace(/=+$/, '') !== value.replace(/=+$/, '')) return null
  return decoded
}

/** 纯 Node 环境的 AES-256-GCM 加解密器：供无 Electron 的服务端使用，主密钥必须显式提供 */
export class AesGcmSecretCipher implements SecretCipher {
  constructor(private readonly masterKey: Buffer) {
    if (masterKey.length !== MASTER_KEY_BYTES)
      throw new Error(
        `主密钥必须为 ${MASTER_KEY_BYTES} 字节（AES-256），当前为 ${masterKey.length} 字节`
      )
  }

  isAvailable(): boolean {
    return true
  }

  encrypt(plainText: string): string {
    // 每次加密取全新随机 IV：同一明文两次加密产生不同密文，避免密文比对泄露相同 Key
    const iv = randomBytes(IV_BYTES)
    const cipher = createCipheriv('aes-256-gcm', this.masterKey, iv)
    const ciphertext = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()])
    const sealed = Buffer.concat([iv, ciphertext, cipher.getAuthTag()])
    return `${AESGCM_ENVELOPE_PREFIX}${sealed.toString('base64')}`
  }

  decrypt(cipherText: string): string {
    if (!cipherText.startsWith(AESGCM_ENVELOPE_PREFIX))
      throw new Error('密文格式无效：需要 aesgcm:v1: 信封前缀的 base64 数据')
    const blob = tryDecodeStrictBase64(cipherText.slice(AESGCM_ENVELOPE_PREFIX.length))
    if (!blob || blob.length < IV_BYTES + AUTH_TAG_BYTES)
      throw new Error('密文格式无效：需要 aesgcm:v1: 信封的合法 base64 数据（iv+密文+校验标签）')
    const iv = blob.subarray(0, IV_BYTES)
    const authTag = blob.subarray(blob.length - AUTH_TAG_BYTES)
    const ciphertext = blob.subarray(IV_BYTES, blob.length - AUTH_TAG_BYTES)
    const decipher = createDecipheriv('aes-256-gcm', this.masterKey, iv)
    decipher.setAuthTag(authTag)
    try {
      // GCM 的 update() 产出未校验字节，必须等 final() 校验通过后才允许返回明文
      const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()])
      return plain.toString('utf8')
    } catch {
      throw new Error('密钥不匹配或密文已被篡改，无法解密')
    }
  }

  /** 从环境变量读取主密钥：接受 base64 或 hex 编码的 32 字节密钥，缺失、格式错误或长度不对都直接抛错 */
  static fromEnv(env: NodeJS.ProcessEnv = process.env): AesGcmSecretCipher {
    const raw = env[SECRET_KEY_ENV_VAR]?.trim()
    if (!raw)
      throw new Error(
        `环境变量 ${SECRET_KEY_ENV_VAR} 未设置：请提供 base64 或 hex 编码的 32 字节主密钥（可用 AesGcmSecretCipher.generateMasterKey() 生成）`
      )
    const key = /^[0-9a-fA-F]{64}$/.test(raw) ? Buffer.from(raw, 'hex') : tryDecodeStrictBase64(raw)
    if (!key) throw new Error(`环境变量 ${SECRET_KEY_ENV_VAR} 不是有效的 base64 或 hex 编码`)
    if (key.length !== MASTER_KEY_BYTES)
      throw new Error(
        `环境变量 ${SECRET_KEY_ENV_VAR} 解码后必须为 ${MASTER_KEY_BYTES} 字节，当前为 ${key.length} 字节`
      )
    return new AesGcmSecretCipher(key)
  }

  /** 生成一条可直接写入环境变量的主密钥，方便运维初始化 */
  static generateMasterKey(encoding: 'base64' | 'hex' = 'base64'): string {
    return randomBytes(MASTER_KEY_BYTES).toString(encoding)
  }
}
