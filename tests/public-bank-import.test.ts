import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { DatabaseService } from '../src/main/services/database'
import {
  DEFAULT_PUBLIC_BANK_MANIFEST_URL,
  PUBLIC_BANK_META_FILE,
  PublicBankImporter,
  validatePublicBankManifest
} from '../src/main/services/public-bank-import'
import { QUESTION_PARSE_VERSION, VaultService } from '../src/main/services/vault'
import { extractTarGz, packTarGz, sanitizeArchiveEntryPath } from '../src/main/utils/tar-gzip'
import { buildBank } from '../src/server/build-bank'
import { packPublicBank } from '../src/server/pack-public-bank'
import type { PublicBankImportStatus } from '../src/shared/contracts'
import { createFixtureVault, PNG_BYTES } from './support/server-bank-fixture'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function buildRawTarHeader(params: {
  name: string
  size?: number
  typeflag?: string
  prefix?: string
}): Buffer {
  const header = Buffer.alloc(512)
  header.write(params.name, 0, Math.min(100, Buffer.byteLength(params.name, 'utf8')), 'utf8')
  header.write('0000644\0', 100, 8, 'ascii')
  header.write('0000000\0', 108, 8, 'ascii')
  header.write('0000000\0', 116, 8, 'ascii')
  header.write(`${(params.size ?? 0).toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii')
  header.write('00000000000\0', 136, 12, 'ascii')
  header.fill(0x20, 148, 156)
  header.write((params.typeflag ?? '0').slice(0, 1), 156, 1, 'ascii')
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')
  if (params.prefix) {
    header.write(
      params.prefix,
      345,
      Math.min(155, Buffer.byteLength(params.prefix, 'utf8')),
      'utf8'
    )
  }
  let sum = 0
  for (let i = 0; i < 512; i += 1) sum += header[i]!
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
  return header
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('tar-gzip（流式打包、解包与路径安全）', () => {
  it('能流式打包并无损解包普通文件、空文件、长路径及大体积跨块文件', async () => {
    const work = makeTempDir('tizhou-tar-')
    const src = join(work, 'src')
    const dst = join(work, 'dst')
    const longNested =
      'assets/deep/目录片段一/子目录二/更深一层目录结构用于测试一百字节上限/' +
      '超长文件名测试abcdefghijklmnopqrstuvwxyz0123456789_中文路径.bin'
    const bigPayload = Buffer.alloc(600 * 1024, 0x5a)

    mkdirSync(join(src, 'empty-holder'), { recursive: true })
    mkdirSync(join(src, 'assets', '01'), { recursive: true })
    writeFileSync(join(src, 'empty.txt'), Buffer.alloc(0))
    writeFileSync(join(src, 'assets', '01', 'img.png'), PNG_BYTES)
    writeFileSync(join(src, 'big.bin'), bigPayload)
    writeFileSync(join(src, 'long.bin'), Buffer.from('long-path-content', 'utf8'))

    const archive = join(work, 'test.tar.gz')
    const packed = await packTarGz({
      entries: [
        { name: 'empty.txt', fullPath: join(src, 'empty.txt') },
        { name: 'assets/01/img.png', fullPath: join(src, 'assets', '01', 'img.png') },
        { name: 'big.bin', fullPath: join(src, 'big.bin') },
        { name: longNested, fullPath: join(src, 'long.bin') }
      ],
      outPath: archive
    })

    expect(packed.entries).toBe(4)
    expect(packed.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(packed.sha256).toBe(createHash('sha256').update(readFileSync(archive)).digest('hex'))

    const extracted = await extractTarGz({ archivePath: archive, destDir: dst })
    expect(extracted.files).toBe(4)
    expect(readFileSync(join(dst, 'empty.txt'))).toEqual(Buffer.alloc(0))
    expect(readFileSync(join(dst, 'assets', '01', 'img.png'))).toEqual(PNG_BYTES)
    expect(readFileSync(join(dst, 'big.bin'))).toEqual(bigPayload)
    expect(readFileSync(join(dst, ...longNested.split('/')), 'utf8')).toBe('long-path-content')
  })

  it('拒绝目录穿越、绝对路径、符号链接及超限归档', async () => {
    expect(() => sanitizeArchiveEntryPath('../secret.txt')).toThrow(/穿越/)
    expect(() => sanitizeArchiveEntryPath('/etc/passwd')).toThrow(/绝对路径/)
    expect(() => sanitizeArchiveEntryPath('C:\\Windows\\win.ini')).toThrow(/绝对路径/)
    expect(() => sanitizeArchiveEntryPath('bad\0path.txt')).toThrow(/NUL/)

    const work = makeTempDir('tizhou-tar-sec-')
    const maliciousTar = join(work, 'evil.tar.gz')
    const dst = join(work, 'dst')

    // 1. ../ 越界条目
    writeFileSync(
      maliciousTar,
      gzipSync(
        Buffer.concat([
          buildRawTarHeader({ name: 'sub/../../outside.txt', size: 0, typeflag: '0' }),
          Buffer.alloc(1024)
        ])
      )
    )
    await expect(extractTarGz({ archivePath: maliciousTar, destDir: dst })).rejects.toThrow(/穿越/)

    // 2. 符号链接条目
    const symlinkTar = join(work, 'symlink.tar.gz')
    writeFileSync(
      symlinkTar,
      gzipSync(
        Buffer.concat([
          buildRawTarHeader({ name: 'link', size: 0, typeflag: '2' }),
          Buffer.alloc(1024)
        ])
      )
    )
    await expect(extractTarGz({ archivePath: symlinkTar, destDir: dst })).rejects.toThrow(
      /不受支持/
    )

    // 3. 限制最大总解压字节数（防 gzip 炸弹）
    const limitSrc = join(work, 'big.txt')
    writeFileSync(limitSrc, Buffer.alloc(64 * 1024, 0x41))
    const limitTar = join(work, 'limit.tar.gz')
    await packTarGz({
      entries: [{ name: 'big.txt', fullPath: limitSrc }],
      outPath: limitTar
    })
    await expect(
      extractTarGz({
        archivePath: limitTar,
        destDir: join(work, 'dst2'),
        limits: { maxTotalBytes: 4096 }
      })
    ).rejects.toThrow(/超过上限/)
  })
})

describe('PublicBankImporter（打包、流式导入、重复更新与回滚）', () => {
  it('清单校验拒绝非法摘要、体积或地址，默认入口仅允许 HTTPS', () => {
    expect(DEFAULT_PUBLIC_BANK_MANIFEST_URL).toMatch(/^https:\/\//)
    expect(() =>
      validatePublicBankManifest({
        version: 1,
        bankId: '../evil',
        name: 'bad',
        fingerprint: 'a'.repeat(64),
        builtAt: '2026-12-15T00:00:00Z',
        questionCount: 1,
        documentCount: 0,
        assetCount: 0,
        bundleFile: 'bank.tar.gz',
        sha256: 'b'.repeat(64),
        bytes: 100
      })
    ).toThrow(/ID/)
    expect(() =>
      validatePublicBankManifest({
        version: 1,
        bankId: 'bank-ok',
        name: 'ok',
        fingerprint: 'a'.repeat(64),
        builtAt: '2026-12-15T00:00:00Z',
        questionCount: 1,
        documentCount: 0,
        assetCount: 0,
        bundleFile: '../bad.tar.gz',
        sha256: 'b'.repeat(64),
        bytes: 100
      })
    ).toThrow(/下载地址/)
  })

  it('一键导入公共题库后可读取配图、保留重导入前的用户错题收藏笔记，并支持本地缓存秒切', async () => {
    const fixture = createFixtureVault()
    tempDirs.push(fixture.dir)
    const bankOutDir = makeTempDir('tizhou-cat-out-')
    const releaseDir = makeTempDir('tizhou-rel-')
    const userDataDir = makeTempDir('tizhou-userdata-')

    const report1 = buildBank({
      vaultPath: fixture.root,
      outDir: bankOutDir,
      bankId: 'bank-public-demo',
      log: () => {}
    })
    let packed = await packPublicBank({
      bankDir: bankOutDir,
      outDir: releaseDir,
      displayName: '题舟公共真题库（测试）',
      log: () => {}
    })

    let bundleHits = 0
    let corruptBundle = false
    let holdSlowChunk = false
    let releaseSlowChunk: (() => void) | undefined

    const server = createServer((req, res) => {
      const pathName = (req.url ?? '/').split('?')[0]!
      if (pathName === '/downloads/tizhou-public-bank.json') {
        const raw = readFileSync(packed.manifestPath, 'utf8')
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(raw)
        return
      }
      if (pathName === `/downloads/${packed.manifest.bundleFile}`) {
        bundleHits += 1
        const buf = readFileSync(packed.archivePath)
        if (corruptBundle) {
          const tampered = Buffer.from(buf)
          tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0xff
          res.writeHead(200, { 'Content-Length': String(tampered.length) })
          res.end(tampered)
          return
        }
        if (holdSlowChunk) {
          res.writeHead(200, { 'Content-Length': String(buf.length) })
          res.write(buf.subarray(0, Math.min(1024, buf.length)))
          void new Promise<void>((resolveHold) => {
            releaseSlowChunk = resolveHold
          }).then(() => {
            if (!res.destroyed) res.end(buf.subarray(Math.min(1024, buf.length)))
          })
          return
        }
        res.writeHead(200, { 'Content-Length': String(buf.length) })
        res.end(buf)
        return
      }
      res.writeHead(404)
      res.end('not found')
    })

    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
    const port = (server.address() as AddressInfo).port
    const manifestUrl = `http://127.0.0.1:${port}/downloads/tizhou-public-bank.json`

    const database = new DatabaseService(
      join(userDataDir, 'workbench.sqlite'),
      userDataDir,
      join(userDataDir, 'backups')
    )
    const vaults = new VaultService(database)
    vaults.ensureBuiltinVault()
    expect(database.getActiveVault()?.isBuiltin).toBe(true)

    const emitted: PublicBankImportStatus[] = []
    const importer = new PublicBankImporter(database, vaults, userDataDir, {
      manifestUrl,
      onStatusChange: (status) => emitted.push(status)
    })

    try {
      // 1. 远端检查
      const checked = await importer.getStatus({ checkRemote: true })
      expect(checked.installed).toBe(false)
      expect(checked.updateAvailable).toBe(true)
      expect(checked.remoteManifest?.questionCount).toBe(report1.questions)

      // 2. 首次一键导入
      importer.startImport()
      const done1 = await importer.waitForIdle()
      expect(done1.error).toBeUndefined()
      expect(done1.phase).toBe('completed')
      expect(done1.installed).toBe(true)
      expect(done1.installedBank?.questionCount).toBe(report1.questions)
      expect(emitted.some((s) => s.phase === 'downloading')).toBe(true)
      expect(emitted.some((s) => s.phase === 'extracting')).toBe(true)
      expect(emitted.some((s) => s.phase === 'importing')).toBe(true)

      const activeVault = database.getActiveVault()!
      expect(activeVault.id).toBe('bank-public-demo')
      expect(activeVault.isBuiltin).toBe(false)
      expect(activeVault.readOnly).toBe(true)
      expect(activeVault.questionCount).toBe(report1.questions)
      expect(database.getMeta(`question_parse_version:${activeVault.id}`)).toBe(
        String(QUESTION_PARSE_VERSION)
      )
      // 中间 catalog.sqlite 导入完毕后自动清理，不占用用户额外空间
      expect(existsSync(join(activeVault.path, 'catalog.sqlite'))).toBe(false)
      expect(existsSync(join(activeVault.path, PUBLIC_BANK_META_FILE))).toBe(true)

      // 3. 清单附件读取与安全边界
      const imageQ = database.getQuestion('bank-public-demo:q-image')!
      expect(imageQ).toBeDefined()
      const dataUrl = vaults.readAssetDataUrl(imageQ.filePath!, '../attachments/fig1.png')
      expect(dataUrl).toMatch(/^data:image\/png;base64,/)
      expect(Buffer.from(dataUrl.split(',')[1]!, 'base64')).toEqual(PNG_BYTES)
      expect(() =>
        vaults.readAssetDataUrl(imageQ.filePath!, '../../../outside/secret.png')
      ).toThrow(/越出/)

      // 只读公共题库不触发自动重解析、就地重索引或修改源文件
      expect(vaults.reindexIfParseVersionStale()).toBeUndefined()
      expect(() => vaults.reindex()).toThrow(/公共/)
      expect(() =>
        vaults.updateQuestion({
          id: imageQ.id,
          stem: '改写',
          category: imageQ.category,
          difficulty: imageQ.difficulty,
          options: imageQ.options,
          answer: imageQ.answer,
          explanation: imageQ.explanation,
          tags: imageQ.tags
        })
      ).toThrow(/只读/)

      // 4. 在保留题与待删题上写学习记录，然后发布新版并再次导入
      const plainQ = database.getQuestion('bank-public-demo:q-plain')!
      const wrongQ = database.getQuestion('bank-public-demo:q-encoded')!
      database.setFavorite(imageQ.id, true)
      database.saveNote(imageQ.id, '这条笔记在升级题库后仍须保留')
      database.submitAttempt({
        questionId: imageQ.id,
        answer: ['B'],
        durationSeconds: 12,
        mode: 'practice'
      })
      database.setFavorite(plainQ.id, true)

      // 切回内置入门库后再点一次「一键启用」，同指纹下应直接秒切而不重下压缩包
      database.switchVault('builtin-vault')
      expect(database.getActiveVault()?.id).toBe('builtin-vault')
      const hitsBeforeSwitch = bundleHits
      importer.startImport()
      const switched = await importer.waitForIdle()
      expect(switched.phase).toBe('completed')
      expect(database.getActiveVault()?.id).toBe('bank-public-demo')
      expect(bundleHits).toBe(hitsBeforeSwitch)

      // 5. 模拟下载包篡改失败：保持既有题库与学习数据完好且清理临时分片
      corruptBundle = true
      importer.startImport({ force: true })
      const errStatus = await importer.waitForIdle()
      expect(errStatus.phase).toBe('error')
      expect(errStatus.error).toContain('SHA-256')
      corruptBundle = false
      const leftovers = readdirSync(join(userDataDir, 'public-banks')).filter((n) =>
        n.startsWith('.')
      )
      expect(leftovers).toEqual([])
      expect(database.getActiveVault()?.id).toBe('bank-public-demo')

      // 6. 发布新指纹公共题库并重导入：删掉 q-plain，修改 q-image 的文件时间，验证数据保留
      fixture.remove('xingce/q-plain.md')
      fixture.write(
        'xingce/q-new.md',
        Buffer.from(
          [
            '---',
            'kind: question',
            'id: q-new',
            'subject: xingce',
            'category: 数量关系',
            'type: single',
            'answer: A',
            'difficulty: 2',
            '---',
            '# 题目',
            '',
            '升级后新增题目。',
            '',
            'A. 一',
            'B. 二',
            ''
          ].join('\n'),
          'utf8'
        )
      )
      const report2 = buildBank({
        vaultPath: fixture.root,
        outDir: bankOutDir,
        bankId: 'bank-public-demo',
        log: () => {}
      })
      packed = await packPublicBank({
        bankDir: bankOutDir,
        outDir: releaseDir,
        displayName: '题舟公共真题库 v2',
        log: () => {}
      })
      expect(report2.fingerprint).not.toBe(report1.fingerprint)

      const updatedCheck = await importer.getStatus({ checkRemote: true })
      expect(updatedCheck.updateAvailable).toBe(true)

      // 先测试下载途中取消
      holdSlowChunk = true
      importer.startImport()
      await new Promise((r) => setTimeout(r, 80))
      const cancelStatus = importer.cancelImport()
      expect(cancelStatus.phase).toBe('cancelled')
      releaseSlowChunk?.()
      await importer.waitForIdle()
      holdSlowChunk = false

      // 真正完成 v2 导入
      importer.startImport()
      const done2 = await importer.waitForIdle()
      expect(done2.phase).toBe('completed')
      expect(done2.installedBank?.fingerprint).toBe(report2.fingerprint)
      expect(database.getActiveVault()?.name).toBe('题舟公共真题库 v2')
      expect(database.getActiveVault()?.questionCount).toBe(report2.questions)
      expect(database.getQuestion('bank-public-demo:q-new')).toBeDefined()
      expect(database.getQuestion('bank-public-demo:q-plain')).toBeUndefined()

      // 核心断言：已有错题、收藏、笔记未因更新重导入而级联丢失，被下架题目的收藏随外键清理
      expect(database.isFavorite(imageQ.id)).toBe(true)
      expect(database.getNote(imageQ.id)).toBe('这条笔记在升级题库后仍须保留')
      expect(database.getQuestion(wrongQ.id)).toBeDefined()
      expect(
        database
          .listQuestionLibrary({ tab: 'wrong' })
          .some((item) => item.question.id === imageQ.id)
      ).toBe(true)
      expect(database.isFavorite(plainQ.id)).toBe(false)
    } finally {
      releaseSlowChunk?.()
      database.close()
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    }
  })
})
