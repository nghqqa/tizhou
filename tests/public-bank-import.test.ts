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
  statSync,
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
import {
  detectTarCodec,
  extractTarArchive,
  extractTarGz,
  packTarArchive,
  packTarGz,
  sanitizeArchiveEntryPath
} from '../src/main/utils/tar-gzip'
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

  it('brotli / zstd / 不压缩三种编码都能无损往返，解包可跳过已完整存在的文件并原子落盘', async () => {
    const work = makeTempDir('tizhou-tar-codec-')
    const src = join(work, 'src')
    mkdirSync(src, { recursive: true })
    // 高重复度的长文本：模拟题库里同一篇材料被多道题反复引用
    const text = Buffer.from(
      '资料分析材料：某年某省地区生产总值增长百分之七点二。\n'.repeat(6000),
      'utf8'
    )
    const binary = Buffer.alloc(300 * 1024)
    for (let i = 0; i < binary.length; i += 1) binary[i] = i % 251
    writeFileSync(join(src, 'text.txt'), text)
    writeFileSync(join(src, 'binary.bin'), binary)
    const entries = [
      { name: 'assets/01/text.txt', fullPath: join(src, 'text.txt') },
      { name: 'assets/01/binary.bin', fullPath: join(src, 'binary.bin') }
    ]
    const bytesByCodec: Record<string, number> = {}
    for (const [codec, ext] of [
      ['gzip', '.tar.gz'],
      ['brotli', '.tar.br'],
      ['zstd', '.tar.zst'],
      ['none', '.tar']
    ] as const) {
      expect(detectTarCodec(`bundle${ext}`)).toBe(codec)
      const archive = join(work, `bundle${ext}`)
      const packed = await packTarArchive({
        entries,
        outPath: archive,
        codec,
        brotliQuality: 9
      })
      bytesByCodec[codec] = packed.bytes
      const dst = join(work, `dst-${codec}`)
      const extracted = await extractTarArchive({
        archivePath: archive,
        destDir: dst,
        atomic: true
      })
      expect(extracted).toMatchObject({ files: 2, skipped: 0 })
      expect(readFileSync(join(dst, 'assets/01/text.txt')).equals(text)).toBe(true)
      expect(readFileSync(join(dst, 'assets/01/binary.bin')).equals(binary)).toBe(true)

      // 再解一次：两个文件都已完整存在，全部跳过且内容不变
      const again = await extractTarArchive({
        archivePath: archive,
        destDir: dst,
        atomic: true,
        skip: (relPath, size) => {
          const target = join(dst, ...relPath.split('/'))
          return existsSync(target) && statSync(target).size === size
        }
      })
      expect(again).toMatchObject({ files: 0, skipped: 2 })
      expect(readFileSync(join(dst, 'assets/01/text.txt')).equals(text)).toBe(true)
      // 原子模式不留半截临时文件
      expect(readdirSync(join(dst, 'assets/01')).filter((name) => name.includes('.part'))).toEqual(
        []
      )
    }
    // brotli 与 zstd 对高重复文本的压缩率都应明显优于 gzip
    expect(bytesByCodec.brotli!).toBeLessThan(bytesByCodec.gzip! * 0.8)
    expect(bytesByCodec.zstd!).toBeLessThan(bytesByCodec.gzip!)
    expect(bytesByCodec.none!).toBeGreaterThan(bytesByCodec.gzip!)
  })

  it('atomic 模式下频繁中止解包不会产生 unhandledRejection 或死锁残留', async () => {
    const work = makeTempDir('tizhou-tar-abort-')
    const src = join(work, 'src')
    mkdirSync(src, { recursive: true })
    const big = Buffer.alloc(4 * 1024 * 1024, 0x41)
    writeFileSync(join(src, 'a.bin'), big)
    writeFileSync(join(src, 'b.bin'), big)
    const tarPath = join(work, 'pack.tar')
    await packTarArchive({
      entries: [
        { name: 'assets/00/a.bin', fullPath: join(src, 'a.bin') },
        { name: 'assets/00/b.bin', fullPath: join(src, 'b.bin') }
      ],
      outPath: tarPath,
      codec: 'none'
    })
    const unhandled: unknown[] = []
    const onUnhandled = (err: unknown): void => {
      unhandled.push(err)
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      for (let i = 0; i < 10; i += 1) {
        const ac = new AbortController()
        const dst = join(work, `dst-${i}`)
        const p = extractTarArchive({
          archivePath: tarPath,
          destDir: dst,
          codec: 'none',
          atomic: true,
          signal: ac.signal
        })
        setTimeout(() => ac.abort(), 1 + (i % 4))
        await expect(p).rejects.toThrow(/取消/)
      }
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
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

    // 拆分布局是可选字段：合法时被保留，供新客户端只下主体包
    const legacyManifest = {
      version: 1,
      bankId: 'bank-ok',
      name: 'ok',
      fingerprint: 'a'.repeat(64),
      builtAt: '2026-12-15T00:00:00Z',
      questionCount: 1,
      documentCount: 0,
      assetCount: 3,
      bundleFile: 'tizhou-public-bank-aaaaaaaaaaaa.tar.gz',
      sha256: 'b'.repeat(64),
      bytes: 100
    }
    const core = {
      file: 'tizhou-public-bank-aaaaaaaaaaaa-core.tar.br',
      bytes: 40,
      sha256: 'c'.repeat(64),
      uncompressedBytes: 200
    }
    const assetPacks = [
      {
        id: '00',
        file: 'tizhou-public-bank-aaaaaaaaaaaa-assets-00.tar',
        bytes: 50,
        sha256: 'd'.repeat(64),
        assetCount: 3
      }
    ]
    const assetBase = 'tizhou-public-bank-aaaaaaaaaaaa-assets/'
    const split = validatePublicBankManifest({ ...legacyManifest, core, assetPacks, assetBase })
    expect(split.core).toEqual(core)
    expect(split.assetPacks).toEqual(assetPacks)
    expect(split.assetBase).toBe(assetBase)
    // 旧客户端仍能从同一份清单里读到整包
    expect(split.bundleFile).toBe(legacyManifest.bundleFile)

    // 主体包字段写坏（越界路径、非指纹文件名、体积越界）→ 丢弃拆分布局而不是让导入失败
    for (const brokenCore of [
      { ...core, file: '../evil.tar.br' },
      { ...core, file: 'bank-core.tar.br' },
      { ...core, bytes: 0 },
      { ...core, sha256: 'not-hex' }
    ]) {
      const fallback = validatePublicBankManifest({
        ...legacyManifest,
        core: brokenCore,
        assetPacks
      })
      expect(fallback.core).toBeUndefined()
      expect(fallback.assetPacks).toBeUndefined()
      expect(fallback.bundleFile).toBe(legacyManifest.bundleFile)
    }
    // 分包 id 重复或越界且 assetCount > 0 时应整组丢弃拆分布局并回退整包（避免只下主体却锁死图片）
    const duplicatedPacks = validatePublicBankManifest({
      ...legacyManifest,
      core,
      assetPacks: [assetPacks[0], assetPacks[0]]
    })
    expect(duplicatedPacks.core).toBeUndefined()
    expect(duplicatedPacks.assetPacks).toBeUndefined()
    expect(duplicatedPacks.assetBase).toBeUndefined()
    // 0 附件题库允许空分包并保留主体拆分布局
    const emptyAssetSplit = validatePublicBankManifest({
      ...legacyManifest,
      assetCount: 0,
      core,
      assetPacks: []
    })
    expect(emptyAssetSplit.core).toEqual(core)
    expect(emptyAssetSplit.assetPacks).toEqual([])
    // 单图目录前缀只接受同指纹的相对目录
    expect(
      validatePublicBankManifest({
        ...legacyManifest,
        core,
        assetPacks,
        assetBase: '../../etc/'
      }).assetBase
    ).toBeUndefined()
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
    // 这个夹具源只托管整包：顺带覆盖「主体包 404 → 自动回退整包」的旧清单兼容路径
    const importer = new PublicBankImporter(database, vaults, userDataDir, {
      manifestUrl,
      onStatusChange: (status) => emitted.push(status),
      retryDelayScale: 0.01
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

interface ReleaseNetwork {
  /** 这些文件首次请求时只发一半就断开（模拟断线） */
  dropOnce: Set<string>
  /** 无视 Range，一律回 200 整包 */
  ignoreRange: boolean
  /** 图片分包请求挂起，直到 release() 被调用 */
  holdPacks: boolean
  /** 单图直取一律失败（模拟离线） */
  failAssets: boolean
  release: () => void
  /** 等待分包下载请求确实到达服务器并被挂起，避免在慢速 CI 上还未发出就被打断 */
  waitPackHeld: () => Promise<void>
}

/** 把发布目录当静态源托管：支持 Range，并按需注入断线 / 挂起 / 失败等网络状况 */
function createReleaseServer(params: {
  releaseDir: string
  hits: Map<string, number>
  ranges: Array<{ path: string; range: string }>
  network: ReleaseNetwork
}): ReturnType<typeof createServer> {
  const held: Array<() => void> = []
  let heldCount = 0
  const waiters: Array<() => void> = []
  params.network.release = (): void => {
    while (held.length > 0) held.shift()?.()
  }
  params.network.waitPackHeld = async (): Promise<void> => {
    if (heldCount > 0) {
      heldCount -= 1
      return
    }
    await new Promise<void>((resolveWait) => waiters.push(resolveWait))
    if (heldCount > 0) heldCount -= 1
  }
  return createServer((req, res) => {
    void (async () => {
      const pathName = decodeURIComponent((req.url ?? '/').split('?')[0] ?? '/')
      const key = pathName.replace(/^\/downloads\//, '')
      params.hits.set(pathName, (params.hits.get(pathName) ?? 0) + 1)
      let buf: Buffer
      try {
        buf = readFileSync(join(params.releaseDir, ...key.split('/')))
      } catch {
        res.writeHead(404)
        res.end('not found')
        return
      }
      const rangeHeader = req.headers.range
      if (rangeHeader) params.ranges.push({ path: pathName, range: rangeHeader })
      if (params.network.failAssets && /-assets\/./.test(key)) {
        res.writeHead(503)
        res.end('unavailable')
        return
      }
      if (params.network.holdPacks && /-assets-\d+\.tar$/.test(key)) {
        await new Promise<void>((resolveHold) => {
          held.push(resolveHold)
          if (waiters.length > 0) waiters.shift()?.()
          else heldCount += 1
        })
        // 被客户端打断让路的挂起请求：连接已关，直接结束
        if (req.destroyed || res.destroyed) return
      }
      if (params.network.dropOnce.has(key)) {
        params.network.dropOnce.delete(key)
        const half = Math.floor(buf.length / 2)
        // 声明完整长度、发出前一半后直接掐断连接：客户端收到半截字节后立刻报错并续传
        res.writeHead(200, { 'Content-Length': String(buf.length), Connection: 'close' })
        res.write(buf.subarray(0, half), () => {
          setTimeout(() => res.destroy(), 50)
        })
        return
      }
      const match = params.network.ignoreRange ? null : /^bytes=(\d+)-$/.exec(rangeHeader ?? '')
      if (match) {
        const start = Number(match[1])
        res.writeHead(206, {
          'Content-Length': String(buf.length - start),
          'Content-Range': `bytes ${start}-${buf.length - 1}/${buf.length}`
        })
        res.end(buf.subarray(start))
        return
      }
      res.writeHead(200, { 'Content-Length': String(buf.length) })
      res.end(buf)
    })().catch(() => {
      res.destroy()
    })
  })
}

function countFilesRecursively(dir: string): number {
  if (!existsSync(dir)) return 0
  let count = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    count += entry.isDirectory() ? countFilesRecursively(join(dir, entry.name)) : 1
  }
  return count
}

function newSplitQuestionMarkdown(): Buffer {
  return Buffer.from(
    [
      '---',
      'kind: question',
      'id: q-split-new',
      'subject: xingce',
      'category: 数量关系',
      'type: single',
      'answer: A',
      'difficulty: 2',
      '---',
      '# 题目',
      '',
      '拆分发布后新增题目。',
      '',
      'A. 一',
      'B. 二',
      ''
    ].join('\n'),
    'utf8'
  )
}

describe('PublicBankImporter（拆分发布与断点续传）', () => {
  function createNetwork(): ReleaseNetwork {
    return {
      dropOnce: new Set<string>(),
      ignoreRange: false,
      holdPacks: false,
      failAssets: false,
      release: () => {},
      waitPackHeld: async () => {}
    }
  }

  async function setupRelease(network: ReleaseNetwork, bankId: string) {
    const fixture = createFixtureVault()
    tempDirs.push(fixture.dir)
    const bankOutDir = makeTempDir(`tizhou-cat-${bankId}-`)
    const releaseDir = makeTempDir('tizhou-rel-split-')
    const userDataDir = makeTempDir('tizhou-userdata-split-')
    const report = buildBank({ vaultPath: fixture.root, outDir: bankOutDir, bankId, log: () => {} })
    const packed = await packPublicBank({
      bankDir: bankOutDir,
      outDir: releaseDir,
      displayName: `题舟公共真题库（${bankId}）`,
      log: () => {}
    })
    const hits = new Map<string, number>()
    const ranges: Array<{ path: string; range: string }> = []
    const server = createReleaseServer({ releaseDir, hits, ranges, network })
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
    const emitted: PublicBankImportStatus[] = []
    const importer = new PublicBankImporter(database, vaults, userDataDir, {
      manifestUrl,
      onStatusChange: (status) => emitted.push(status),
      retryDelayScale: 0.01
    })
    vaults.setMissingCatalogAssetResolver((context) =>
      importer.fetchMissingCatalogAsset(context.realRoot, context.entry)
    )
    return {
      fixture,
      bankOutDir,
      releaseDir,
      userDataDir,
      report,
      packed,
      hits,
      ranges,
      server,
      database,
      vaults,
      importer,
      emitted
    }
  }

  async function teardownRelease(
    context: Awaited<ReturnType<typeof setupRelease>>,
    network: ReleaseNetwork
  ): Promise<void> {
    network.release()
    try {
      await context.importer.waitForAssetSyncIdle()
    } finally {
      // 数据库句柄必须先关，否则 Windows 下临时目录删不掉
      context.database.close()
      context.server.closeAllConnections()
      await new Promise<void>((resolveClose) => context.server.close(() => resolveClose()))
    }
  }

  it('只下主体包即可刷题：缺图按需直取，图片分包后台补齐，更新题库时沿用已有配图', async () => {
    const network = createNetwork()
    const context = await setupRelease(network, 'bank-split')
    const { fixture, bankOutDir, releaseDir, report, hits, importer, database, vaults, emitted } =
      context
    let { packed } = context
    const core = packed.manifest.core!

    try {
      // 同一指纹重复发布：已存在的产物一律复用（这些地址是永久缓存的，字节不能变）
      const legacyStat = statSync(packed.archivePath)
      const republished = await packPublicBank({
        bankDir: context.bankOutDir,
        outDir: context.releaseDir,
        displayName: '题舟公共真题库（重复发布）',
        log: () => {}
      })
      expect(republished.manifest.sha256).toBe(packed.manifest.sha256)
      expect(republished.manifest.bytes).toBe(packed.manifest.bytes)
      expect(republished.manifest.core?.sha256).toBe(core.sha256)
      expect(republished.assetPackPaths).toEqual(packed.assetPackPaths)
      expect(statSync(packed.archivePath).mtimeMs).toBe(legacyStat.mtimeMs)
      // 复用的整包沿用上一版清单登记的解压体积：旧客户端的解包进度才有百分比
      expect(packed.manifest.uncompressedBytes).toBeGreaterThan(0)
      expect(republished.manifest.uncompressedBytes).toBe(packed.manifest.uncompressedBytes)
      expect(republished.manifest.assetPacks?.map((pack) => pack.sha256)).toEqual(
        packed.manifest.assetPacks?.map((pack) => pack.sha256)
      )

      // 发布产物形态：主体包 + 图片分包 + 单图快照目录 + 旧客户端整包，四样齐全
      const base = `tizhou-public-bank-${report.fingerprint.slice(0, 12)}`
      expect(core.file).toBe(`${base}-core.tar.br`)
      expect(core.uncompressedBytes).toBeGreaterThan(core.bytes)
      expect(packed.manifest.assetPacks?.length).toBeGreaterThan(0)
      expect(packed.manifest.assetBase).toBe(`${base}-assets/`)
      expect(packed.manifest.bundleFile).toBe(`${base}.tar.gz`)
      expect(existsSync(packed.archivePath)).toBe(true)
      expect(existsSync(packed.assetSnapshotDir!)).toBe(true)
      for (const pack of packed.manifest.assetPacks ?? []) {
        expect(pack.file).toMatch(new RegExp(`^${base}-assets-\\d+\\.tar$`))
        expect(existsSync(join(releaseDir, pack.file))).toBe(true)
      }
      // 夹具里 5 处图片引用按内容去重后是 3 个文件
      expect(countFilesRecursively(packed.assetSnapshotDir!)).toBe(3)
      // 主体包只有题库与清单，不含任何图片
      const coreDir = makeTempDir('tizhou-core-check-')
      const coreExtracted = await extractTarArchive({
        archivePath: packed.corePath,
        destDir: coreDir
      })
      expect(coreExtracted.files).toBe(3)
      expect(existsSync(join(coreDir, 'assets'))).toBe(false)
      expect(existsSync(join(coreDir, 'catalog.sqlite'))).toBe(true)

      // 分包先挂起：验证「只下主体包就完成导入」
      network.holdPacks = true
      importer.startImport()
      const done = await importer.waitForIdle()
      expect(done.error).toBeUndefined()
      expect(done.phase).toBe('completed')
      expect(done.message).toContain('后台自动补齐')
      expect(hits.get(`/downloads/${core.file}`)).toBe(1)
      expect(hits.get(`/downloads/${packed.manifest.bundleFile}`)).toBeUndefined()
      const activeVault = database.getActiveVault()!
      expect(activeVault.id).toBe('bank-split')
      expect(activeVault.questionCount).toBe(report.questions)
      const assetsDir = join(activeVault.path, 'assets')
      expect(countFilesRecursively(assetsDir)).toBe(0)
      expect(emitted.find((s) => s.assetSync?.state === 'running')?.assetSync).toMatchObject({
        totalPacks: packed.manifest.assetPacks?.length,
        completedPacks: 0
      })

      // 等后台分包请求真正到达静态源并挂起，再触发按需让路打断（避免在慢速环境还没建连就被取消）
      await network.waitPackHeld()

      // 离线时缺图：补取失败如实报错，且不落盘
      network.failAssets = true
      const imageQ = database.getQuestion('bank-split:q-image')!
      await expect(
        vaults.readAssetDataUrlAsync(imageQ.filePath!, '../attachments/fig1.png')
      ).rejects.toThrow(/下载配图失败/)
      expect(countFilesRecursively(assetsDir)).toBe(0)

      // 联网后缺图按需直取这一张，并落盘供之后离线读取
      network.failAssets = false
      const dataUrl = await vaults.readAssetDataUrlAsync(
        imageQ.filePath!,
        '../attachments/fig1.png'
      )
      expect(Buffer.from(dataUrl.split(',')[1]!, 'base64')).toEqual(PNG_BYTES)
      expect(countFilesRecursively(assetsDir)).toBe(1)
      expect([...hits.keys()].filter((p) => /-assets\/./.test(p))).toHaveLength(1)
      expect(vaults.readAssetDataUrl(imageQ.filePath!, '../attachments/fig1.png')).toMatch(
        /^data:image\/png;base64,/
      )
      // 按需补取只走异步通道：同步读取另一张尚未落盘的图仍然报缺失
      expect(() => vaults.readAssetDataUrl(imageQ.filePath!, '../attachments/opt-a.png')).toThrow(
        /附件文件不存在/
      )

      // 放行分包：后台补齐完成，全部图片离线可用，且不再有新的单图请求
      network.holdPacks = false
      network.release()
      await importer.waitForAssetSyncIdle()
      expect(await importer.getStatus()).toMatchObject({
        assetSync: { state: 'done', completedPacks: packed.manifest.assetPacks?.length }
      })
      expect(countFilesRecursively(assetsDir)).toBe(3)
      for (const pack of packed.manifest.assetPacks ?? []) {
        // 每次按需取图都会打断挂起的分包下载让它让路，取完后重新发起并续传完成：请求数不少于 2
        expect(hits.get(`/downloads/${pack.file}`) ?? 0).toBeGreaterThanOrEqual(2)
      }
      expect(vaults.readAssetDataUrl(imageQ.filePath!, '../attachments/opt-a.png')).toMatch(
        /^data:image\/png;base64,/
      )
      expect([...hits.keys()].filter((p) => /-assets\/./.test(p))).toHaveLength(1)

      // 发布新版（新增一题 → 指纹变化）：已有配图整体沿用，重新导入不需要再联网取图
      fixture.write('xingce/q-split-new.md', newSplitQuestionMarkdown())
      const report2 = buildBank({
        vaultPath: fixture.root,
        outDir: bankOutDir,
        bankId: 'bank-split',
        log: () => {}
      })
      packed = await packPublicBank({
        bankDir: bankOutDir,
        outDir: releaseDir,
        displayName: '题舟公共真题库（拆分 v2）',
        log: () => {}
      })
      expect(report2.fingerprint).not.toBe(report.fingerprint)
      network.holdPacks = true
      importer.startImport()
      const done2 = await importer.waitForIdle()
      expect(done2.phase).toBe('completed')
      expect(done2.installedBank?.fingerprint).toBe(report2.fingerprint)
      expect(database.getQuestion('bank-split:q-split-new')).toBeDefined()
      expect(countFilesRecursively(assetsDir)).toBe(3)
      expect(vaults.readAssetDataUrl(imageQ.filePath!, '../attachments/fig1.png')).toMatch(
        /^data:image\/png;base64,/
      )
      expect([...hits.keys()].filter((p) => /-assets\/./.test(p))).toHaveLength(1)

      // 新指纹的分包里都是已有文件：全部跳过，仍然收敛到「已全部同步」
      network.holdPacks = false
      network.release()
      await importer.waitForAssetSyncIdle()
      expect(await importer.getStatus()).toMatchObject({ assetSync: { state: 'done' } })
      expect(countFilesRecursively(assetsDir)).toBe(3)
      expect(
        readdirSync(join(context.userDataDir, 'public-banks')).filter((n) => n.startsWith('.'))
      ).toEqual([])
    } finally {
      await teardownRelease(context, network)
    }
  })

  it('下载途中断线时用 Range 从断点续传完成导入，而不是从零重下', async () => {
    const network = createNetwork()
    const context = await setupRelease(network, 'bank-resume')
    const { hits, ranges, importer, database } = context
    const corePath = `/downloads/${context.packed.manifest.core!.file}`
    try {
      network.dropOnce.add(context.packed.manifest.core!.file)
      importer.startImport()
      const done = await importer.waitForIdle()
      expect(done.error).toBeUndefined()
      expect(done.phase).toBe('completed')
      // 第一次请求发了半截就断；第二次带着非零偏移的 Range 续上
      expect(hits.get(corePath)).toBe(2)
      const coreRanges = ranges.filter((r) => r.path === corePath)
      expect(coreRanges).toHaveLength(1)
      expect(coreRanges[0]!.range).toMatch(/^bytes=[1-9]\d*-$/)
      expect(database.getActiveVault()?.id).toBe('bank-resume')
    } finally {
      await teardownRelease(context, network)
    }
  })

  it('服务端无视 Range 时自动改为整包重下并完成导入', async () => {
    const network = createNetwork()
    network.ignoreRange = true
    const context = await setupRelease(network, 'bank-norange')
    const { hits, ranges, importer, database } = context
    const corePath = `/downloads/${context.packed.manifest.core!.file}`
    try {
      network.dropOnce.add(context.packed.manifest.core!.file)
      importer.startImport()
      const done = await importer.waitForIdle()
      expect(done.error).toBeUndefined()
      expect(done.phase).toBe('completed')
      expect(hits.get(corePath)).toBe(2)
      expect(ranges.some((r) => r.path === corePath)).toBe(true)
      expect(database.getActiveVault()?.id).toBe('bank-norange')
    } finally {
      await teardownRelease(context, network)
    }
  })

  it('回退整包时清理旧拆分布局，重启不再重下分包', async () => {
    const network = createNetwork()
    const context = await setupRelease(network, 'bank-fallback-clean')
    const { hits, importer, database, userDataDir } = context
    const coreFile = context.packed.manifest.core!.file
    const coreUrlPath = `/downloads/${coreFile}`
    try {
      importer.startImport()
      const first = await importer.waitForIdle()
      expect(first.phase).toBe('completed')
      await importer.waitForAssetSyncIdle()
      expect(database.getMeta('public_bank_asset_layout')).toBeTruthy()

      // 让主体包从服务器上 404，触发强制重导回退到整包
      const origCorePath = join(context.releaseDir, coreFile)
      const coreBackup = `${origCorePath}.bak`
      writeFileSync(coreBackup, readFileSync(origCorePath))
      rmSync(origCorePath)
      try {
        hits.clear()
        importer.startImport({ force: true })
        const fallback = await importer.waitForIdle()
        expect(fallback.phase).toBe('completed')
        expect(hits.get(coreUrlPath)).toBe(1)
        expect(hits.get(`/downloads/${context.packed.manifest.bundleFile}`)).toBe(1)
        expect(database.getMeta('public_bank_asset_layout')).toBe('')
        expect(fallback.assetSync).toBeUndefined()

        // 新建实例模拟重启，resumeAssetSync 不应再拉任何图片分包
        hits.clear()
        const restarted = new PublicBankImporter(database, context.vaults, userDataDir, {
          manifestUrl: `http://127.0.0.1:${(context.server.address() as AddressInfo).port}/downloads/tizhou-public-bank.json`
        })
        await restarted.resumeAssetSync()
        expect(hits.size).toBe(0)
      } finally {
        writeFileSync(origCorePath, readFileSync(coreBackup))
        rmSync(coreBackup, { force: true })
      }
    } finally {
      await teardownRelease(context, network)
    }
  })

  it('主体包取消中断后保留指纹分片，再次导入用 Range 从断点续传并最终清理', async () => {
    const network = createNetwork()
    const context = await setupRelease(network, 'bank-cross-cancel')
    const { hits, ranges, releaseDir, userDataDir, database, vaults } = context
    const coreFile = context.packed.manifest.core!.file
    const corePath = `/downloads/${coreFile}`
    const fullBuf = readFileSync(join(releaseDir, coreFile))
    const half = Math.max(128, Math.floor(fullBuf.length / 2))
    let firstAttempt = true
    let releaseSecondHalf: (() => void) | undefined
    const pauseSrv = createServer((req, res) => {
      const pathName = decodeURIComponent((req.url ?? '/').split('?')[0] ?? '/')
      hits.set(pathName, (hits.get(pathName) ?? 0) + 1)
      if (req.headers.range) {
        ranges.push({ path: pathName, range: req.headers.range })
      }
      if (pathName === corePath && firstAttempt) {
        firstAttempt = false
        res.writeHead(200, { 'Content-Length': String(fullBuf.length) })
        res.write(fullBuf.subarray(0, half))
        void new Promise<void>((r) => {
          releaseSecondHalf = r
        }).then(() => {
          if (!res.destroyed) res.end()
        })
        return
      }
      const key = pathName.replace(/^\/downloads\//, '')
      try {
        const buf = readFileSync(join(releaseDir, ...key.split('/')))
        const m = /^bytes=(\d+)-$/.exec(req.headers.range ?? '')
        if (m) {
          const start = Number(m[1])
          res.writeHead(206, {
            'Content-Length': String(buf.length - start),
            'Content-Range': `bytes ${start}-${buf.length - 1}/${buf.length}`
          })
          res.end(buf.subarray(start))
          return
        }
        res.writeHead(200, { 'Content-Length': String(buf.length) })
        res.end(buf)
      } catch {
        res.writeHead(404)
        res.end('nf')
      }
    })
    await new Promise<void>((r) => pauseSrv.listen(0, '127.0.0.1', r))
    const port = (pauseSrv.address() as AddressInfo).port
    const crossImporter = new PublicBankImporter(database, vaults, userDataDir, {
      manifestUrl: `http://127.0.0.1:${port}/downloads/tizhou-public-bank.json`,
      retryDelayScale: 0.01
    })
    try {
      hits.clear()
      ranges.length = 0
      crossImporter.startImport()
      await new Promise((r) => setTimeout(r, 80))
      const cancelled = crossImporter.cancelImport()
      expect(cancelled.phase).toBe('cancelled')
      releaseSecondHalf?.()
      await crossImporter.waitForIdle()

      // 分片应保留在磁盘上（按内容 sha256 命名），重新点导入直接携带非零 Range 续传
      const partsAfterCancel = readdirSync(join(userDataDir, 'public-banks')).filter((n) =>
        /^\.download-[0-9a-f]{16}\.part$/.test(n)
      )
      expect(partsAfterCancel).toHaveLength(1)
      expect(
        statSync(join(userDataDir, 'public-banks', partsAfterCancel[0]!)).size
      ).toBeGreaterThanOrEqual(half)

      crossImporter.startImport()
      const completed = await crossImporter.waitForIdle()
      expect(completed.phase).toBe('completed')
      expect(ranges.some((r) => r.path === corePath && /^bytes=[1-9]\d*-$/.test(r.range))).toBe(
        true
      )
      await crossImporter.waitForAssetSyncIdle()
      expect(
        readdirSync(join(userDataDir, 'public-banks')).filter((n) => n.startsWith('.'))
      ).toEqual([])
    } finally {
      releaseSecondHalf?.()
      await crossImporter.waitForAssetSyncIdle().catch(() => {})
      pauseSrv.closeAllConnections()
      await new Promise<void>((r) => pauseSrv.close(() => r()))
      await teardownRelease(context, network)
    }
  })

  it('断流前仅收到小块缓冲数据时仍安全落盘，下次 Range 续传不丢进度', async () => {
    const network = createNetwork()
    const context = await setupRelease(network, 'bank-small-flush')
    const { hits, ranges, releaseDir, userDataDir, database, vaults } = context
    const coreFile = context.packed.manifest.core!.file
    const corePath = `/downloads/${coreFile}`
    const fullBuf = readFileSync(join(releaseDir, coreFile))
    const tinyPrefix = Math.min(256, fullBuf.length - 1)
    let firstAttempt = true
    const srv = createServer((req, res) => {
      const pathName = decodeURIComponent((req.url ?? '/').split('?')[0] ?? '/')
      hits.set(pathName, (hits.get(pathName) ?? 0) + 1)
      if (req.headers.range) {
        ranges.push({ path: pathName, range: req.headers.range })
      }
      if (pathName === corePath && firstAttempt) {
        firstAttempt = false
        res.writeHead(200, { 'Content-Length': String(fullBuf.length) })
        res.write(fullBuf.subarray(0, tinyPrefix))
        setTimeout(() => res.socket?.destroy(), 10)
        return
      }
      const key = pathName.replace(/^\/downloads\//, '')
      try {
        const buf = readFileSync(join(releaseDir, ...key.split('/')))
        const m = /^bytes=(\d+)-$/.exec(req.headers.range ?? '')
        if (m) {
          const start = Number(m[1])
          res.writeHead(206, {
            'Content-Length': String(buf.length - start),
            'Content-Range': `bytes ${start}-${buf.length - 1}/${buf.length}`
          })
          res.end(buf.subarray(start))
          return
        }
        res.writeHead(200, { 'Content-Length': String(buf.length) })
        res.end(buf)
      } catch {
        res.writeHead(404)
        res.end('nf')
      }
    })
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
    const port = (srv.address() as AddressInfo).port
    const importer = new PublicBankImporter(database, vaults, userDataDir, {
      manifestUrl: `http://127.0.0.1:${port}/downloads/tizhou-public-bank.json`,
      retryDelayScale: 0.01
    })
    try {
      hits.clear()
      ranges.length = 0
      importer.startImport()
      const done = await importer.waitForIdle()
      expect(done.error).toBeUndefined()
      expect(done.phase).toBe('completed')
      expect(ranges.some((r) => r.path === corePath && r.range === `bytes=${tinyPrefix}-`)).toBe(
        true
      )
    } finally {
      await importer.waitForAssetSyncIdle().catch(() => {})
      srv.closeAllConnections()
      await new Promise<void>((r) => srv.close(() => r()))
      await teardownRelease(context, network)
    }
  })
})
