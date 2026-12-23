import { randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const fsMockState = vi.hoisted(() => ({ deniedDir: undefined as string | undefined }))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    readdirSync: ((p: Parameters<typeof actual.readdirSync>[0], options?: never) => {
      if (fsMockState.deniedDir && String(p) === fsMockState.deniedDir) {
        const err = new Error('permission denied') as NodeJS.ErrnoException
        err.code = 'EACCES'
        throw err
      }
      return actual.readdirSync(p, options)
    }) as typeof actual.readdirSync
  }
})
import { AgentRuntime } from '../src/main/services/agent-runtime'
import { AiService } from '../src/main/services/ai'
import { DatabaseService } from '../src/main/services/database'
import { KnowledgeBuilderService } from '../src/main/services/knowledge-builder'
import { KnowledgeEngineManager } from '../src/main/services/knowledge-builder/engine-manager'
import { mirrorToLegacyPaths } from '../src/main/services/knowledge-builder/job-stages'
import { MigrationService } from '../src/main/services/migration'
import { StudyService } from '../src/main/services/study'
import { cnbFeedUrlFromTag } from '../src/main/services/update-feed'
import { UpdateManager } from '../src/main/services/updater'
import { VaultService } from '../src/main/services/vault'
import { extractTarArchive, packTarArchive } from '../src/main/utils/tar-gzip'
import { AesGcmSecretCipher } from '../src/main/services/secret-cipher'

describe('Phase 4 健壮性与安全纵深回归', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'tizhou-phase4-'))
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('cnbFeedUrlFromTag 只允许标准 SemVer 标签', () => {
    expect(cnbFeedUrlFromTag('v1.0.63')).toContain('/v1.0.63')
    expect(cnbFeedUrlFromTag('v1.0.63-preview.2')).toContain('/v1.0.63-preview.2')
    expect(() => cnbFeedUrlFromTag('../evil')).toThrow(/非法/)
    expect(() => cnbFeedUrlFromTag('v1.0.0?redirect=evil')).toThrow(/非法/)
    expect(() => cnbFeedUrlFromTag('latest')).toThrow(/非法/)
  })

  it('UpdateManager.setup 幂等且 download 立即推送 downloading 状态', async () => {
    const on = vi.fn()
    const statuses: Array<{ downloading: boolean }> = []
    let releaseDownload!: () => void
    const manager = new UpdateManager({
      isE2EMode: false,
      e2eScenario: '',
      getCurrentVersion: () => '1.0.63',
      onStatusChange: (status) => statuses.push({ downloading: status.downloading }),
      resolveFeed: async () => ({ provider: 'github', source: 'github' }),
      loadReleaseNotes: async () => undefined,
      autoUpdater: {
        on,
        checkForUpdates: async () => {
          const call = on.mock.calls.find((c) => c[0] === 'update-available')
          call?.[1]({ version: '1.0.64' })
          return null
        },
        downloadUpdate: async () => {
          await new Promise<void>((resolve) => {
            releaseDownload = resolve
          })
          return []
        }
      }
    })
    manager.setup()
    const countAfterFirst = on.mock.calls.length
    manager.setup()
    expect(on.mock.calls.length).toBe(countAfterFirst)

    await manager.check()
    statuses.length = 0
    const dlPromise = manager.download()
    expect(statuses[0]?.downloading).toBe(true)
    releaseDownload()
    await dlPromise
  })

  it('extractTarArchive 支持 allowEntry 白名单并拒绝覆盖已存在的符号链接', async () => {
    const srcDir = join(root, 'src')
    const outDir = join(root, 'out')
    const archivePath = join(root, 'pack.tar.gz')
    mkdirSync(join(srcDir, 'assets'), { recursive: true })
    mkdirSync(outDir, { recursive: true })
    const okAsset = join(srcDir, 'assets', 'ok.txt')
    const evilFile = join(srcDir, 'evil.txt')
    writeFileSync(okAsset, 'ok', 'utf8')
    writeFileSync(evilFile, 'nope', 'utf8')
    await packTarArchive({
      entries: [
        { fullPath: okAsset, name: 'assets/ok.txt' },
        { fullPath: evilFile, name: 'evil.txt' }
      ],
      outPath: archivePath,
      codec: 'gzip'
    })

    await expect(
      extractTarArchive({
        archivePath,
        codec: 'gzip',
        destDir: outDir,
        allowEntry: (rel) => rel.startsWith('assets/')
      })
    ).rejects.toThrow(/不允许/)

    const outside = join(root, 'outside.txt')
    writeFileSync(outside, 'KEEP', 'utf8')
    const onlyAssetsDir = join(root, 'src-assets')
    const onlyAssetsArchive = join(root, 'assets.tar.gz')
    const destSym = join(root, 'dest-sym')
    mkdirSync(join(onlyAssetsDir, 'assets'), { recursive: true })
    mkdirSync(join(destSym, 'assets'), { recursive: true })
    const overwriteAsset = join(onlyAssetsDir, 'assets', 'ok.txt')
    writeFileSync(overwriteAsset, 'OVERWRITE', 'utf8')
    await packTarArchive({
      entries: [{ fullPath: overwriteAsset, name: 'assets/ok.txt' }],
      outPath: onlyAssetsArchive,
      codec: 'gzip'
    })
    try {
      symlinkSync(outside, join(destSym, 'assets', 'ok.txt'))
    } catch {
      return
    }
    await expect(
      extractTarArchive({
        archivePath: onlyAssetsArchive,
        codec: 'gzip',
        destDir: destSym,
        allowEntry: (rel) => rel.startsWith('assets/')
      })
    ).rejects.toThrow(/符号链接/)
    expect(readFileSync(outside, 'utf8')).toBe('KEEP')
  })

  it('AgentRuntime.executeAction 拒绝未签发的伪造提案 ID', () => {
    const database = new DatabaseService(join(root, 'agent.sqlite'), root, join(root, 'backups'))
    try {
      const ai = new AiService(database, new AesGcmSecretCipher(randomBytes(32)))
      const runtime = new AgentRuntime(database, new StudyService(database, ai), ai)
      expect(() =>
        runtime.executeAction({
          id: 'forged-id',
          kind: 'save_note',
          title: '伪造',
          summary: '伪造',
          reason: '测试',
          status: 'pending',
          payload: { questionId: 'q1', content: 'hack' }
        })
      ).toThrow(/无效或已过期/)
    } finally {
      database.close()
    }
  })

  it('AiService.saveVlmConfig 校验 assertCanSave 并对 lastError 脱敏密钥', () => {
    const database = new DatabaseService(join(root, 'ai.sqlite'), root, join(root, 'backups'))
    try {
      const assertCanSave = vi.fn(() => {
        throw new Error('managed mode forbids saving')
      })
      const ai = new AiService(database, new AesGcmSecretCipher(randomBytes(32)), {
        viewConfig: (c) => c,
        resolveTarget: () => undefined,
        assertCanSave
      })
      expect(() => ai.saveVlmConfig({ enabled: true, mode: 'reuse-main' })).toThrow(/managed/)
      expect(assertCanSave).toHaveBeenCalledTimes(1)

      database.saveAiRecord(
        JSON.stringify({
          provider: 'openai',
          protocol: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          model: 'gpt-4o',
          temperature: 0.2,
          maxTokens: 2048
        }),
        null,
        false,
        new Date().toISOString(),
        'Auth failed: Bearer secret-tok-123 sk-abcdef1234567890 AIzaSyAbCdEfGhIjKlMn'
      )
      const cfg = ai.getConfig()
      expect(cfg.lastError).not.toContain('secret-tok-123')
      expect(cfg.lastError).not.toContain('sk-abcdef1234567890')
      expect(cfg.lastError).not.toContain('AIzaSyAbCdEfGhIjKlMn')
      expect(cfg.lastError).toContain('[REDACTED]')
    } finally {
      database.close()
    }
  })

  it('MigrationService.exportTo 排除 readOnly 公共题库；ocr-worker.py 单页容错并关闭句柄', () => {
    const database = new DatabaseService(join(root, 'mig.sqlite'), root, join(root, 'backups'))
    try {
      const vaults = new VaultService(database)
      vaults.ensureBuiltinVault()
      const roVaultDir = join(root, 'public-bank')
      mkdirSync(roVaultDir, { recursive: true })
      database.upsertVault({
        id: 'pub-bank-1',
        name: '公共题库',
        path: roVaultDir,
        connectedAt: new Date().toISOString(),
        lastIndexedAt: new Date().toISOString(),
        questionCount: 0,
        documentCount: 0,
        warnings: [],
        isBuiltin: false,
        readOnly: true
      })
      database.setMeta('public_bank_vault_id', 'pub-bank-1')
      const exportDir = join(root, 'export')
      new MigrationService(database, root).exportTo(exportDir)
      const manifest = JSON.parse(readFileSync(join(exportDir, 'manifest.json'), 'utf8')) as {
        vaults: Array<{ name: string }>
      }
      expect(manifest.vaults).toHaveLength(0)
    } finally {
      database.close()
    }

    const py = readFileSync(join(process.cwd(), 'tools/ocr-worker.py'), 'utf8')
    expect(py).toContain('except Exception as page_err:')
    expect(py).toContain('bitmap.close()')
    expect(py).toContain('page.close()')
  })

  it('两份 PDF 含同名 images/fig1.png 时，mirrorToLegacyPaths 返回的 raw 引用与落盘镜像文件一一对应', () => {
    const rawDir = join(root, 'job', 'raw')
    const workADir = join(rawDir, 'srcA')
    const workBDir = join(rawDir, 'srcB')
    mkdirSync(join(workADir, 'images'), { recursive: true })
    mkdirSync(join(workBDir, 'images'), { recursive: true })

    const workAPath = join(workADir, 'srcA.md')
    const workBPath = join(workBDir, 'srcB.md')
    const rawAPath = join(rawDir, 'srcA.md')
    const rawBPath = join(rawDir, 'srcB.md')

    writeFileSync(join(workADir, 'images', 'fig1.png'), 'PNG_A', 'utf8')
    writeFileSync(join(workBDir, 'images', 'fig1.png'), 'PNG_B', 'utf8')
    writeFileSync(workAPath, '# A\n\n![](images/fig1.png)\n', 'utf8')
    writeFileSync(workBPath, '# B\n\n![图1](images/fig1.png)\n', 'utf8')

    const mirroredA = mirrorToLegacyPaths(workAPath, rawAPath)
    const mirroredB = mirrorToLegacyPaths(workBPath, rawBPath)

    expect(mirroredA).toBe(readFileSync(rawAPath, 'utf8'))
    expect(mirroredB).toBe(readFileSync(rawBPath, 'utf8'))
    expect(mirroredA).toContain('images/srcA-fig1.png')
    expect(mirroredA).not.toContain('images/fig1.png')
    expect(mirroredB).toContain('images/srcB-fig1.png')
    expect(mirroredB).not.toContain('images/fig1.png')

    const imgA = join(rawDir, 'images', 'srcA-fig1.png')
    const imgB = join(rawDir, 'images', 'srcB-fig1.png')
    expect(existsSync(imgA)).toBe(true)
    expect(existsSync(imgB)).toBe(true)
    expect(readFileSync(imgA, 'utf8')).toBe('PNG_A')
    expect(readFileSync(imgB, 'utf8')).toBe('PNG_B')
  })

  it('KnowledgeBuilderService cancelJob 与 dispose 会取消进行中的 AI 请求', () => {
    const database = new DatabaseService(join(root, 'kb-cancel.sqlite'), root, join(root, 'bak'))
    try {
      const ai = new AiService(database, new AesGcmSecretCipher(randomBytes(32)))
      const cancelSpy = vi.spyOn(ai, 'cancelStream')
      const vaults = new VaultService(database)
      const service = new KnowledgeBuilderService(root, root, ai, vaults)

      const jobId = 'kbjob-11111111-1111-1111-1111-111111111111'
      const jobDir = join(root, 'knowledge-builder', 'jobs', jobId)
      mkdirSync(jobDir, { recursive: true })
      writeFileSync(
        join(jobDir, 'job.json'),
        JSON.stringify({
          id: jobId,
          sourcePath: root,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          status: 'running',
          options: {
            mode: 'questions',
            subject: 'xingce',
            quality: 'standard',
            tags: [],
            instruction: '',
            rightsConfirmed: true
          },
          files: [],
          artifactIds: [],
          cancelRequested: false,
          outputPath: jobDir
        }),
        'utf8'
      )

      const internal = service as unknown as {
        runningJobId?: string
        activeAiRequestIds: Map<string, string>
      }
      internal.runningJobId = jobId
      internal.activeAiRequestIds.set('req-job-1', jobId)
      internal.activeAiRequestIds.set('req-other', 'kbjob-22222222-2222-2222-2222-222222222222')

      service.cancelJob(jobId)
      expect(cancelSpy).toHaveBeenCalledWith('req-job-1')
      expect(cancelSpy).not.toHaveBeenCalledWith('req-other')
      expect(internal.activeAiRequestIds.has('req-job-1')).toBe(false)

      service.dispose()
      expect(cancelSpy).toHaveBeenCalledWith('req-other')
      expect(internal.activeAiRequestIds.size).toBe(0)
    } finally {
      database.close()
    }
  })

  it('KnowledgeEngineManager.runPipInstall 注册并注销 running child 供进程树清理', async () => {
    const manager = new KnowledgeEngineManager(join(root, 'engine'), root)
    const calls: Array<unknown> = []
    await expect(
      manager.runPipInstall(
        process.execPath,
        'markitdown',
        { url: 'https://example.invalid/simple', label: 'invalid' },
        0,
        10,
        'test',
        (child) => calls.push(child)
      )
    ).rejects.toThrow()
    expect(calls.length).toBe(2)
    expect(calls[0]).toBeTruthy()
    expect(calls[1]).toBeUndefined()
  })

  it('VaultService.walkMarkdown 跳过无权限目录并记录警告而不中断扫描', () => {
    const database = new DatabaseService(join(root, 'vault-walk.sqlite'), root, join(root, 'bak'))
    try {
      const vaultRoot = join(root, 'vault')
      const deniedDir = join(vaultRoot, 'denied')
      const okDir = join(vaultRoot, 'ok')
      mkdirSync(deniedDir, { recursive: true })
      mkdirSync(okDir, { recursive: true })
      const okFile = join(okDir, 'note.md')
      writeFileSync(okFile, '# ok\n', 'utf8')

      fsMockState.deniedDir = deniedDir
      try {
        const vaults = new VaultService(database)
        const warnings: string[] = []
        const files = (
          vaults as unknown as { walkMarkdown: (r: string, w: string[]) => string[] }
        ).walkMarkdown(vaultRoot, warnings)
        expect(files).toEqual([okFile])
        expect(warnings.some((w) => w.includes('denied') && w.includes('无法读取'))).toBe(true)
      } finally {
        fsMockState.deniedDir = undefined
      }
    } finally {
      database.close()
    }
  })
})
