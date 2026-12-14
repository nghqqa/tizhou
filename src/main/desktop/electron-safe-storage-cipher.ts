import { safeStorage } from 'electron'
import type { SecretCipher } from '../services/secret-cipher'

/** 桌面端主机适配器：经 Electron safeStorage 走操作系统密钥链加解密，密文以 base64 存 encrypted_key 列 */
export class ElectronSafeStorageCipher implements SecretCipher {
  isAvailable(): boolean {
    return safeStorage.isEncryptionAvailable()
  }

  encrypt(plainText: string): string {
    return safeStorage.encryptString(plainText).toString('base64')
  }

  decrypt(cipherText: string): string {
    return safeStorage.decryptString(Buffer.from(cipherText, 'base64'))
  }
}
