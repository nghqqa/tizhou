// SecretCipher 抽象与两种实现的测试：AES-GCM 信封格式、主密钥来源校验、桌面 safeStorage 适配器委托与 AiService 集成。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { safeStorage } from 'electron'
import { AiService } from '../src/main/services/ai'
import { DatabaseService } from '../src/main/services/database'
import {
  AESGCM_ENVELOPE_PREFIX,
  AesGcmSecretCipher,
  SECRET_KEY_ENV_VAR,
  type SecretCipher
} from '../src/main/services/secret-cipher'
import { ElectronSafeStorageCipher } from '../src/main/desktop/electron-safe-storage-cipher'

vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => true),
    encryptString: vi.fn((value: string) => Buffer.from(`enc:${value}`, 'utf8')),
    decryptString: vi.fn((buffer: Buffer) => buffer.toString('utf8').replace(/^enc:/, ''))
  }
}))

// 固定测试主密钥：32 字节 0x5a，避免用例间互相依赖随机数据
const TEST_KEY = Buffer.alloc(32, 0x5a)
const cipher = new AesGcmSecretCipher(TEST_KEY)

const tempDirs: string[] = []
const openDbs: DatabaseService[] = []

function makeDb(): DatabaseService {
  const dir = mkdtempSync(join(tmpdir(), 'tizhou-cipher-'))
  tempDirs.push(dir)
  const db = new DatabaseService(join(dir, 'workbench.sqlite'), dir, join(dir, 'backups'))
  openDbs.push(db)
  return db
}

afterEach(() => {
  for (const db of openDbs.splice(0)) {
    db.close()
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('AesGcmSecretCipher', () => {
  it('同一密钥下 ASCII、中文与多行明文都能往返', () => {
    const plains = [
      'sk-plain-ascii-key',
      '中文密钥内容，含全角标点！',
      '第一行\n第二行\t带制表符\r\n带回车换行'
    ]
    for (const plain of plains) {
      expect(cipher.decrypt(cipher.encrypt(plain))).toBe(plain)
    }
  })

  it('密文带 aesgcm:v1: 前缀，同一明文两次加密产生不同密文但都能解回', () => {
    const first = cipher.encrypt('sk-secret')
    const second = cipher.encrypt('sk-secret')
    expect(first.startsWith(AESGCM_ENVELOPE_PREFIX)).toBe(true)
    expect(first).not.toBe(second)
    expect(cipher.decrypt(first)).toBe('sk-secret')
    expect(cipher.decrypt(second)).toBe('sk-secret')
  })

  it('错误主密钥解密抛「密钥不匹配」错误且不泄露明文', () => {
    const wrongKeyCipher = new AesGcmSecretCipher(Buffer.alloc(32, 0x5b))
    const envelope = cipher.encrypt('sk-do-not-leak')
    expect(() => wrongKeyCipher.decrypt(envelope)).toThrow('密钥不匹配或密文已被篡改，无法解密')
    try {
      wrongKeyCipher.decrypt(envelope)
    } catch (error) {
      expect(error instanceof Error ? error.message : '').not.toContain('sk-do-not-leak')
    }
  })

  it('篡改密文字节或校验标签、截断密文都会解密失败', () => {
    const envelope = cipher.encrypt('sk-secret')
    const blob = Buffer.from(envelope.slice(AESGCM_ENVELOPE_PREFIX.length), 'base64')
    // 篡改密文区首字节（iv 占 0-11）
    const tamperedCipherText = Buffer.from(blob)
    tamperedCipherText[12] = tamperedCipherText[12]! ^ 0x01
    expect(() =>
      cipher.decrypt(`${AESGCM_ENVELOPE_PREFIX}${tamperedCipherText.toString('base64')}`)
    ).toThrow('密钥不匹配或密文已被篡改')
    // 篡改末尾校验标签
    const tamperedTag = Buffer.from(blob)
    tamperedTag[tamperedTag.length - 1] = tamperedTag[tamperedTag.length - 1]! ^ 0xff
    expect(() =>
      cipher.decrypt(`${AESGCM_ENVELOPE_PREFIX}${tamperedTag.toString('base64')}`)
    ).toThrow('密钥不匹配或密文已被篡改')
    // 截断到不足 iv+tag 的长度
    expect(() =>
      cipher.decrypt(`${AESGCM_ENVELOPE_PREFIX}${blob.subarray(0, 20).toString('base64')}`)
    ).toThrow('密文格式无效')
  })

  it('无前缀的普通 base64 密文按格式无效拒绝，不与桌面 safeStorage 旧密文混淆', () => {
    const legacyBase64 = Buffer.from('enc:sk-legacy', 'utf8').toString('base64')
    expect(() => cipher.decrypt(legacyBase64)).toThrow('密文格式无效')
  })

  it('构造函数拒绝非 32 字节主密钥', () => {
    for (const length of [0, 16, 31, 33, 64]) {
      expect(() => new AesGcmSecretCipher(Buffer.alloc(length))).toThrow('主密钥必须为 32 字节')
    }
  })

  describe('fromEnv', () => {
    const rawKey = Buffer.alloc(32, 0xa5)

    it('接受 base64 编码的 32 字节密钥', () => {
      const instance = AesGcmSecretCipher.fromEnv({
        [SECRET_KEY_ENV_VAR]: rawKey.toString('base64')
      })
      expect(instance.decrypt(instance.encrypt('round-trip'))).toBe('round-trip')
    })

    it('接受 hex 编码的 32 字节密钥', () => {
      const instance = AesGcmSecretCipher.fromEnv({ [SECRET_KEY_ENV_VAR]: rawKey.toString('hex') })
      expect(instance.decrypt(instance.encrypt('round-trip'))).toBe('round-trip')
    })

    it('变量缺失、编码非法或长度不对时抛错', () => {
      expect(() => AesGcmSecretCipher.fromEnv({})).toThrow(`${SECRET_KEY_ENV_VAR} 未设置`)
      expect(() =>
        AesGcmSecretCipher.fromEnv({ [SECRET_KEY_ENV_VAR]: '!!!not-base64###' })
      ).toThrow('不是有效的 base64 或 hex 编码')
      expect(() =>
        AesGcmSecretCipher.fromEnv({ [SECRET_KEY_ENV_VAR]: Buffer.alloc(16).toString('base64') })
      ).toThrow('解码后必须为 32 字节，当前为 16 字节')
    })
  })

  it('generateMasterKey 两种编码产物都是可用主密钥', () => {
    const base64Key = AesGcmSecretCipher.generateMasterKey()
    expect(Buffer.from(base64Key, 'base64').length).toBe(32)
    const fromBase64 = new AesGcmSecretCipher(Buffer.from(base64Key, 'base64'))
    expect(fromBase64.decrypt(fromBase64.encrypt('x'))).toBe('x')

    const hexKey = AesGcmSecretCipher.generateMasterKey('hex')
    expect(hexKey).toMatch(/^[0-9a-f]{64}$/)
    const fromHex = AesGcmSecretCipher.fromEnv({ [SECRET_KEY_ENV_VAR]: hexKey })
    expect(fromHex.decrypt(fromHex.encrypt('x'))).toBe('x')
  })
})

describe('ElectronSafeStorageCipher', () => {
  beforeEach(() => {
    // 只清调用记录，保留工厂里的默认实现
    vi.clearAllMocks()
  })

  it('isAvailable 委托 safeStorage.isEncryptionAvailable', () => {
    const mockedIsAvailable = vi.mocked(safeStorage.isEncryptionAvailable)
    mockedIsAvailable.mockReturnValueOnce(true).mockReturnValueOnce(false)
    const desktop = new ElectronSafeStorageCipher()
    expect(desktop.isAvailable()).toBe(true)
    expect(desktop.isAvailable()).toBe(false)
  })

  it('encrypt 返回 encryptString 产物的 base64', () => {
    const mockedEncryptString = vi.mocked(safeStorage.encryptString)
    const produced = Buffer.from('enc:sk-secret', 'utf8')
    mockedEncryptString.mockReturnValueOnce(produced)
    expect(new ElectronSafeStorageCipher().encrypt('sk-secret')).toBe(produced.toString('base64'))
    expect(mockedEncryptString).toHaveBeenCalledWith('sk-secret')
  })

  it('decrypt 以 base64 解码后交给 decryptString', () => {
    const mockedDecryptString = vi.mocked(safeStorage.decryptString)
    const cipherText = Buffer.from('enc:sk-secret', 'utf8').toString('base64')
    mockedDecryptString.mockReturnValueOnce('sk-secret')
    expect(new ElectronSafeStorageCipher().decrypt(cipherText)).toBe('sk-secret')
    expect(mockedDecryptString).toHaveBeenCalledWith(Buffer.from(cipherText, 'base64'))
  })
})

describe('AiService 与 SecretCipher 集成', () => {
  it('AiService + AesGcmSecretCipher 可保存 API Key，hasApiKey 变为 true 且密文可解回', () => {
    const db = makeDb()
    const ai = new AiService(db, new AesGcmSecretCipher(TEST_KEY))
    ai.saveConfig({
      provider: 'openai-compatible',
      protocol: 'openai-chat',
      baseUrl: 'https://api.example.com/v1',
      model: 'test-model',
      temperature: 0.2,
      maxTokens: 4096,
      apiKey: '  sk-live-secret  '
    })
    expect(ai.getConfig().hasApiKey).toBe(true)
    const stored = db.getAiRecord()?.encrypted_key
    expect(typeof stored).toBe('string')
    // 落库密文就是 AES-GCM 信封，且能解回 trim 后的原文
    expect((stored as string).startsWith(AESGCM_ENVELOPE_PREFIX)).toBe(true)
    expect(cipher.decrypt(stored as string)).toBe('sk-live-secret')
  })

  it('加密器不可用时 saveConfig 拒绝保存且不留任何密钥', () => {
    const db = makeDb()
    const unavailable: SecretCipher = {
      isAvailable: () => false,
      encrypt: () => {
        throw new Error('不可用加密器不应被调用 encrypt')
      },
      decrypt: () => {
        throw new Error('不可用加密器不应被调用 decrypt')
      }
    }
    const ai = new AiService(db, unavailable)
    expect(() =>
      ai.saveConfig({
        provider: 'openai-compatible',
        protocol: 'openai-chat',
        baseUrl: 'https://api.example.com/v1',
        model: 'test-model',
        temperature: 0.2,
        maxTokens: 4096,
        apiKey: 'sk-live-secret'
      })
    ).toThrow('当前系统安全存储不可用，API Key 未保存')
    expect(ai.getConfig().hasApiKey).toBe(false)
    expect(db.getAiRecord()?.encrypted_key).toBeFalsy()
  })
})
