import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto'

/** scrypt 工作参数：N=2^15、r=8、p=3，单次哈希约占 32 MB 内存。
 *  格式 scrypt$N$r$p$盐$哈希，参数随哈希一起保存，日后提高强度不影响旧哈希的校验 */
const WORK_FACTOR = 1 << 15
const BLOCK_SIZE = 8
const PARALLELIZATION = 3
const KEY_BYTES = 64
const SALT_BYTES = 16
const MAX_MEMORY_BYTES = 64 * 1024 * 1024
/** 校验时接受的最大 N：防止被篡改的库记录指定一个天文数字把进程拖死 */
const MAX_WORK_FACTOR = 1 << 20

async function derive(
  password: string,
  salt: Buffer,
  workFactor: number,
  blockSize: number,
  parallelization: number
): Promise<Buffer> {
  // 走异步版本：哈希在 libuv 线程池里算，登录高峰时不会把单线程的服务端卡住
  return new Promise((resolve, reject) => {
    scrypt(
      password,
      salt,
      KEY_BYTES,
      { N: workFactor, r: blockSize, p: parallelization, maxmem: MAX_MEMORY_BYTES },
      (error, key) => {
        if (error) reject(error)
        else resolve(key)
      }
    )
  })
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES)
  const derived = await derive(password, salt, WORK_FACTOR, BLOCK_SIZE, PARALLELIZATION)
  return [
    'scrypt',
    WORK_FACTOR,
    BLOCK_SIZE,
    PARALLELIZATION,
    salt.toString('base64url'),
    derived.toString('base64url')
  ].join('$')
}

/** 校验密码。库里的记录格式或参数不合法时一律返回 false，不抛错 */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$')
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false
  const workFactor = Number(parts[1])
  const blockSize = Number(parts[2])
  const parallelization = Number(parts[3])
  if (
    !Number.isInteger(workFactor) ||
    !Number.isInteger(blockSize) ||
    !Number.isInteger(parallelization) ||
    workFactor < 2 ||
    workFactor > MAX_WORK_FACTOR ||
    (workFactor & (workFactor - 1)) !== 0 ||
    blockSize < 1 ||
    parallelization < 1
  )
    return false
  const salt = Buffer.from(parts[4]!, 'base64url')
  const expected = Buffer.from(parts[5]!, 'base64url')
  if (salt.length === 0 || expected.length === 0) return false
  let derived: Buffer
  try {
    derived = await derive(password, salt, workFactor, blockSize, parallelization)
  } catch {
    return false
  }
  // 长度不同直接判否；长度相同时用恒定时间比较，不通过提前返回泄露前缀匹配长度
  return derived.length === expected.length && timingSafeEqual(derived, expected)
}

/** 邮箱不存在时也做一次同成本的哈希运算，登录耗时不会因为「账号是否存在」而不同 */
export async function burnPasswordCheck(password: string): Promise<void> {
  const salt = Buffer.alloc(SALT_BYTES)
  await derive(password, salt, WORK_FACTOR, BLOCK_SIZE, PARALLELIZATION)
}
