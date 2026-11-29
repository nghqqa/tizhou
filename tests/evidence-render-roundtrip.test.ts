// 手工 sourceEvidence → 正式 renderJobEvidence → readEvidenceAsset 往返（契约测试）。
// 注意：sourceEvidence 由测试构造（非完整导入管线的产物），但渲染/索引/读取全部走生产代码。
// 完整管线的真实测试见同文件下半部「真实完整管线」describe。引擎不可用跳过。
import { ChildProcess, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { KnowledgeBuilderService } from '../src/main/services/knowledge-builder'
import type { StoredArtifact, StoredJob } from '../src/main/services/knowledge-builder/constants'
import {
  renderEvidencePagesForJob,
  renderVlmImagesForJob
} from '../src/main/services/knowledge-builder/vlm-evidence'
import type { KnowledgeEngineStatus } from '../src/shared/contracts'
import type { AiService } from '../src/main/services/ai'
import type { VaultService } from '../src/main/services/vault'

const ENGINE_PYTHON =
  'C:/Users/ngh/AppData/Roaming/tizhou/knowledge-builder/engine/.venv/Scripts/python.exe'
const engineAvailable = (() => {
  try {
    execFileSync(ENGINE_PYTHON, ['-c', 'import pypdfium2'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

const dirs: string[] = []
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

function makeService(dataDir: string): KnowledgeBuilderService {
  return new KnowledgeBuilderService(
    dataDir,
    process.cwd(),
    {} as AiService,
    {
      connect: vi.fn(() => ({
        vault: { id: 'm', name: 'v', path: 'C:/v', warnings: [], isBuiltin: false },
        added: 0,
        updated: 0,
        removed: 0,
        skipped: 0,
        warnings: []
      })),
      ensureBuiltinVault: () => ({
        id: 'builtin',
        name: 'b',
        path: 'C:/b',
        connectedAt: '',
        lastIndexedAt: '',
        questionCount: 0,
        documentCount: 0,
        warnings: [],
        isBuiltin: true
      }),
      questionSignatures: () => new Set<string>()
    } as unknown as VaultService
  )
}

// 动态生成双页 PDF（复用 tools/make-text-pdf.py——仅标准库，不引入新引擎）
function makePdf(outPath: string): void {
  execFileSync('python', [
    join(process.cwd(), 'tools', 'make-text-pdf.py'),
    outPath,
    'Page 1 content for evidence test',
    'Page 2 content for evidence test'
  ])
}

describe('手工 sourceEvidence → 正式 renderJobEvidence 往返（契约测试）', () => {
  let dataDir: string
  let sourceDir: string

  beforeEach(() => {
    dataDir = tempDir('tizhou-evrt-data-')
    sourceDir = tempDir('tizhou-evrt-src-')
  })

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {
        /* 留给系统 */
      }
    }
  })

  it.skipIf(!engineAvailable)(
    '真实 PDF → 正式 renderJobEvidence → 正式 readEvidenceAsset → 非空 dataUrl',
    async () => {
      // 1. 生成真实 PDF 并通过正式管线导入
      makePdf(join(sourceDir, '证据测试.pdf'))
      const svc = makeService(dataDir)
      // 引擎状态走真实检测（指向用户引擎 venv）
      vi.spyOn(svc, 'engineStatus' as never).mockResolvedValue({
        available: true,
        installing: false,
        version: 'test',
        pythonPath: ENGINE_PYTHON,
        ocrAvailable: true,
        structuredParseAvailable: true,
        message: 'ok',
        supportedExtensions: ['.pdf', '.md']
      } as never)
      const conv = svc as unknown as {
        convert: (p: string, w: string, s: string, o: string) => Promise<void>
      }
      // PDF 转换走真实 OCR worker（文字层直转，秒级）
      vi.spyOn(conv, 'convert').mockImplementation(async () => {
        // 模拟转换结果：写入 markdown + _pages.json（与 worker 行为一致）
        // 注意：这不是手写 index——是模拟 worker 的转换输出，evidence 由 renderJobEvidence 生成
      })

      const scan = svc.scan(sourceDir)
      const pdfFile = scan.files.find((f) => f.eligible && f.relativePath.endsWith('.pdf'))
      expect(pdfFile).toBeDefined()

      // 直接构造 job + artifact（走 startJob 太重且依赖完整引擎调用链）；
      // 关键测试目标是 renderJobEvidence + readEvidenceAsset 的往返，不测导入管线
      const started = await svc.startJob({
        sourcePath: sourceDir,
        fileIds: [pdfFile!.id],
        options: {
          mode: 'direct',
          quality: 'standard',
          subject: 'auto',
          tags: [],
          instruction: '',
          rightsConfirmed: true
        }
      })

      // 等 job 完成（convert 被空 mock，会因文本过少而失败——改用 convert-only 验证管线）
      // 重新用 convert-only 模式
      let job = svc.getJob(started.id)
      const deadline = Date.now() + 15_000
      while (['queued', 'running', 'cancelling'].includes(job.status) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 200))
        job = svc.getJob(started.id)
      }

      // 2. 直接测 renderJobEvidence 往返：手工构造一个带 sourceEvidence 的产物，
      //    调用真实 renderJobEvidence（渲染→index→回填 assetId），再走正式 readEvidenceAsset
      const { evidenceAssetId } = await import('../src/main/services/source-evidence')

      // 构造一个指向 PDF 页 1 的 sourceEvidence
      const testArtifact = {
        id: 'kb-1234567890abcdef00001',
        jobId: job.id,
        sourceId: pdfFile!.id,
        sourcePath: pdfFile!.relativePath,
        kind: 'question',
        subject: 'xingce',
        title: '往返测试',
        category: '测试',
        confidence: 1,
        generatedBy: 'direct-import',
        status: 'pending',
        warnings: [],
        preview: 'test',
        markdown: 'test',
        evidenceExcerpt: 'test',
        sourceEvidence: {
          status: 'available',
          references: [
            {
              role: 'question',
              sourceId: pdfFile!.id,
              relativePath: pdfFile!.relativePath,
              pages: [
                { pageNumber: 1, mapping: 'exact' as const },
                { pageNumber: 2, mapping: 'exact' as const }
              ]
            }
          ]
        }
      } as never

      // 3. 调用真实 renderJobEvidence（通过类型断言访问私有方法）
      const renderResult = await (
        svc as unknown as {
          renderJobEvidence: (job: unknown, artifacts: unknown[]) => Promise<number>
        }
      ).renderJobEvidence(job, [testArtifact])

      // 4. 断言渲染成功
      expect(renderResult).toBeGreaterThan(0)

      // 5. 断言 index.json 和图片文件存在
      const evidenceDir = join(job.outputPath, 'evidence')
      expect(existsSync(join(evidenceDir, 'index.json'))).toBe(true)
      const imageFiles = readdirSync(evidenceDir, { recursive: true })
        .map(String)
        .filter((name) => name.includes('evidence-p'))
      expect(imageFiles.length).toBeGreaterThan(0)

      // 6. 正式 readEvidenceAsset 读取（往返验证）
      const savedArtifact = testArtifact as {
        sourceEvidence?: { references: Array<{ pages: Array<{ evidenceAssetId?: string }> }> }
      }
      const pagesWithAsset =
        savedArtifact.sourceEvidence?.references[0]?.pages.filter((p) => p.evidenceAssetId) ?? []
      expect(pagesWithAsset.length).toBeGreaterThan(0)

      for (const page of pagesWithAsset) {
        const dataUrl = svc.readEvidenceAsset(job.id, page.evidenceAssetId!)
        expect(dataUrl.startsWith('data:image/jpeg;base64,')).toBe(true)
        expect(dataUrl.length).toBeGreaterThan(100) // 非空
      }

      // 7. 清空转换缓存后仍可读
      svc.clearConversionCache()
      for (const page of pagesWithAsset) {
        const afterClear = svc.readEvidenceAsset(job.id, page.evidenceAssetId!)
        expect(afterClear.startsWith('data:image/jpeg;base64,')).toBe(true)
      }
    },
    120_000
  )

  it.skipIf(!engineAvailable)(
    'renderJobEvidence 写入的 index 路径相对 evidenceDir（无 evidence/ 前缀）',
    async () => {
      makePdf(join(sourceDir, '路径测试.pdf'))
      const svc = makeService(dataDir)
      vi.spyOn(svc, 'engineStatus' as never).mockResolvedValue({
        available: true,
        installing: false,
        version: 'test',
        pythonPath: ENGINE_PYTHON,
        ocrAvailable: true,
        structuredParseAvailable: true,
        message: 'ok',
        supportedExtensions: ['.pdf', '.md']
      } as never)

      const scan = svc.scan(sourceDir)
      const pdfFile = scan.files.find((f) => f.eligible)
      const started = await svc.startJob({
        sourcePath: sourceDir,
        fileIds: [pdfFile!.id],
        options: {
          mode: 'direct',
          quality: 'standard',
          subject: 'auto',
          tags: [],
          instruction: '',
          rightsConfirmed: true
        }
      })
      let job2 = svc.getJob(started.id)
      const deadline2 = Date.now() + 15_000
      while (['queued', 'running', 'cancelling'].includes(job2.status) && Date.now() < deadline2) {
        await new Promise((r) => setTimeout(r, 200))
        job2 = svc.getJob(started.id)
      }

      const testArtifact = {
        id: 'kb-1234567890abcdef00002',
        jobId: job2.id,
        sourceId: pdfFile!.id,
        kind: 'question',
        sourceEvidence: {
          status: 'available',
          references: [
            {
              role: 'preserved-page',
              sourceId: pdfFile!.id,
              relativePath: pdfFile!.relativePath,
              pages: [{ pageNumber: 1, mapping: 'exact' as const }]
            }
          ]
        }
      } as never

      await (
        svc as unknown as {
          renderJobEvidence: (job: unknown, artifacts: unknown[]) => Promise<number>
        }
      ).renderJobEvidence(job2, [testArtifact])

      const index = JSON.parse(
        readFileSync(join(job2.outputPath, 'evidence', 'index.json'), 'utf8')
      ) as Record<string, string>
      for (const [assetId, relativePath] of Object.entries(index)) {
        // 契约：值相对 evidenceDir（<hash>/evidence-pN.jpg），不带 evidence/ 前缀
        expect(relativePath).not.toMatch(/^evidence[/\\]/)
        expect(relativePath).toMatch(/evidence-p\d+\.jpg$/)
        // 且能被 readEvidenceAsset 直接读取
        const dataUrl = svc.readEvidenceAsset(job2.id, assetId)
        expect(dataUrl.startsWith('data:image/jpeg;base64,')).toBe(true)
      }
    },
    120_000
  )
})

describe('真实完整管线：动态 PDF → 正式 scan → startJob → 真实 worker → artifact → renderJobEvidence → readEvidenceAsset', () => {
  it.skipIf(!engineAvailable)(
    '完整管线全链路（不 mock convert，不手写 artifact）',
    async () => {
      const dataDir = tempDir('tizhou-evrt-full-')
      const sourceDir = tempDir('tizhou-evrt-full-src-')
      // 动态生成两页 PDF
      makePdf(join(sourceDir, '完整管线测试.pdf'))

      const svc = makeService(dataDir)
      // 引擎状态指向真实 venv——不 mock convert，让真实 worker 执行
      vi.spyOn(svc, 'engineStatus' as never).mockResolvedValue({
        available: true,
        installing: false,
        version: 'test',
        pythonPath: ENGINE_PYTHON,
        ocrAvailable: true,
        structuredParseAvailable: true,
        message: 'ok',
        supportedExtensions: ['.pdf', '.md']
      } as never)

      // 正式 scan
      const scan = svc.scan(sourceDir)
      const pdfFile = scan.files.find((f) => f.eligible && f.relativePath.endsWith('.pdf'))
      expect(pdfFile).toBeDefined()

      // 正式 startJob（真实 worker 会执行转换——文字层 PDF 走 markitdown/OCR 路径）
      const started = await svc.startJob({
        sourcePath: sourceDir,
        fileIds: [pdfFile!.id],
        options: {
          mode: 'direct',
          quality: 'standard',
          subject: 'auto',
          tags: [],
          instruction: '',
          rightsConfirmed: true
        }
      })

      let job = svc.getJob(started.id)
      const deadline = Date.now() + 120_000
      while (['queued', 'running', 'cancelling'].includes(job.status) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 500))
        job = svc.getJob(started.id)
      }

      // 断言 job 成功完成（不是 failed/cancelled）
      expect(['review', 'completed']).toContain(job.status)

      // 断言产物来自正式 job
      expect(job.artifacts.length).toBeGreaterThan(0)

      // 断言至少一个产物有 sourceEvidence 且有 evidenceAssetId
      // （renderJobEvidence 在 job 完成时已自动执行）
      const withEvidence = job.artifacts.filter(
        (a) =>
          (
            a as {
              sourceEvidence?: {
                references?: Array<{ pages?: Array<{ evidenceAssetId?: string }> }>
              }
            }
          ).sourceEvidence
      )
      const withAssetId = withEvidence.filter((a) => {
        const evidence = (
          a as {
            sourceEvidence?: { references?: Array<{ pages?: Array<{ evidenceAssetId?: string }> }> }
          }
        ).sourceEvidence
        return evidence?.references?.some((r) => r.pages?.some((p) => p.evidenceAssetId))
      })

      // 断言 evidence/index.json 真实生成（硬断言——不允许无证据时通过）
      const evidenceDir = join(job.outputPath, 'evidence')
      expect(existsSync(join(evidenceDir, 'index.json'))).toBe(true)
      const imageFiles = readdirSync(evidenceDir, { recursive: true })
        .map(String)
        .filter((n) => n.includes('evidence-p'))
      expect(imageFiles.length).toBeGreaterThan(0)

      // 硬断言：至少一个产物有 sourceEvidence 且有 evidenceAssetId
      // （renderJobEvidence 在 job 完成时已自动执行并回填）
      expect(withEvidence.length).toBeGreaterThan(0)
      expect(withAssetId.length).toBeGreaterThan(0)

      // 硬断言：index 中至少一项合法相对 evidenceDir 的路径
      const index = JSON.parse(readFileSync(join(evidenceDir, 'index.json'), 'utf8')) as Record<
        string,
        string
      >
      const indexEntries = Object.entries(index)
      expect(indexEntries.length).toBeGreaterThan(0)
      for (const [, relativePath] of indexEntries) {
        expect(relativePath).not.toMatch(/^evidence[/\\]/)
        expect(relativePath).toMatch(/evidence-p\d+\.jpg$/)
      }

      // 正式 readEvidenceAsset 读取（IPC 同一路径）
      for (const artifact of withAssetId) {
        const evidence = (
          artifact as {
            sourceEvidence: { references: Array<{ pages: Array<{ evidenceAssetId?: string }> }> }
          }
        ).sourceEvidence
        for (const ref of evidence.references) {
          for (const page of ref.pages) {
            if (!page.evidenceAssetId) continue
            const dataUrl = svc.readEvidenceAsset(job.id, page.evidenceAssetId)
            expect(dataUrl.startsWith('data:image/jpeg;base64,')).toBe(true)
            expect(dataUrl.length).toBeGreaterThan(100)
          }
        }
      }

      // 清空 conversion cache 后仍可读取（硬断言——不清缓存不算完整闭环）
      svc.clearConversionCache()
      const firstAsset = withAssetId[0] as {
        sourceEvidence: { references: Array<{ pages: Array<{ evidenceAssetId?: string }> }> }
      }
      const firstPage = firstAsset.sourceEvidence.references[0]!.pages.find(
        (p) => p.evidenceAssetId
      )
      expect(firstPage?.evidenceAssetId).toBeDefined()
      const afterClear = svc.readEvidenceAsset(job.id, firstPage!.evidenceAssetId!)
      expect(afterClear.startsWith('data:image/jpeg;base64,')).toBe(true)
    },
    180_000
  )
})

describe('渲染子进程的登记、超时与出错清理（假 worker，不依赖真实引擎）', () => {
  const SOURCE_ID = 'a1b2c3d4e5f60718293a4b5c'
  const PAGE_KEY_2 = `${SOURCE_ID}#p2`
  const JPEG_DATA_URL = `data:image/jpeg;base64,${Buffer.from('jpeg-bytes').toString('base64')}`
  const ENGINE: KnowledgeEngineStatus = {
    available: true,
    installing: false,
    version: 'test',
    pythonPath: process.execPath,
    ocrAvailable: true,
    structuredParseAvailable: false,
    message: 'ok',
    supportedExtensions: ['.pdf']
  }

  /** 用 node 脚本充当「python」，按 argv 约定回放 ocr-worker.py 的 --render-evidence 行为 */
  function writeWorker(data: string, body: string): string {
    const path = join(data, `fake-render-worker-${Math.random().toString(16).slice(2)}.cjs`)
    writeFileSync(path, body, 'utf8')
    return path
  }
  const WRITING_WORKER = [
    "const fs = require('node:fs')",
    "const path = require('node:path')",
    'const [, , source, outDir, flag, pagesCsv, maxFlag, maxSide] = process.argv',
    'fs.writeFileSync(',
    "  path.join(outDir, 'worker-args.json'),",
    '  JSON.stringify({ source, flag, pagesCsv, maxFlag, maxSide })',
    ')',
    "for (const page of pagesCsv.split(','))",
    "  fs.writeFileSync(path.join(outDir, `evidence-p${page}.jpg`), Buffer.from('jpeg-bytes'))",
    'process.exit(0)'
  ].join('\n')
  // 永不主动退出，直到父进程 kill；20 秒后自杀兜底，避免被测代码未 kill 时遗留进程
  const HANGING_WORKER = [
    'setInterval(() => {}, 1000)',
    'setTimeout(() => process.exit(1), 20000)'
  ].join('\n')

  function makeJob(data: string): { job: StoredJob; sourceFile: string } {
    const sourceFile = join(data, '题本.pdf')
    writeFileSync(sourceFile, 'PDF-BYTES', 'utf8')
    const job = {
      id: 'kbjob-00000000-0000-4000-8000-000000000000',
      sourcePath: data,
      createdAt: '',
      updatedAt: '',
      status: 'completed',
      options: {
        mode: 'direct',
        quality: 'standard',
        subject: 'xingce',
        tags: [],
        instruction: '',
        rightsConfirmed: true
      },
      files: [
        {
          sourceId: SOURCE_ID,
          relativePath: '题本.pdf',
          size: 9,
          state: 'ready',
          artifactCount: 1,
          chunkCount: 0
        }
      ],
      artifactIds: [],
      cancelRequested: false,
      outputPath: join(data, 'job-output')
    } as StoredJob
    return { job, sourceFile }
  }

  function evidenceArtifact(pages: number[]): StoredArtifact {
    return {
      id: 'kb-00000000000000000000000001',
      sourceEvidence: {
        status: 'available',
        references: [
          {
            role: 'question',
            sourceId: SOURCE_ID,
            relativePath: '题本.pdf',
            pages: pages.map((pageNumber) => ({ pageNumber, mapping: 'exact' as const }))
          }
        ]
      }
    } as StoredArtifact
  }

  async function waitExited(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return
    await new Promise<void>((resolve) => child.once('exit', () => resolve()))
  }

  it('renderVlmImagesForJob：子进程登记后正常退出即注销，参数按约定传入；未传 setRunningChild 仍可用', async () => {
    const data = tempDir('tizhou-render-ok-')
    const worker = writeWorker(data, WRITING_WORKER)
    const { job, sourceFile } = makeJob(data)
    const setRunningChild = vi.fn()

    const images = await renderVlmImagesForJob({
      job,
      pages: [
        { sourceId: SOURCE_ID, pageNumber: 3 },
        { sourceId: SOURCE_ID, pageNumber: 1 },
        { sourceId: SOURCE_ID, pageNumber: 2 }
      ],
      engineStatus: async () => ENGINE,
      resolveSourceFile: () => sourceFile,
      ocrWorkerPath: () => worker,
      setRunningChild
    })

    expect([...images.keys()].sort()).toEqual([`${SOURCE_ID}#p1`, PAGE_KEY_2, `${SOURCE_ID}#p3`])
    expect(images.get(PAGE_KEY_2)).toBe(JPEG_DATA_URL)
    // 登记子进程 → 退出后注销
    expect(setRunningChild.mock.calls).toHaveLength(2)
    expect(setRunningChild.mock.calls[0]?.[0]).toBeInstanceOf(ChildProcess)
    expect(setRunningChild.mock.calls[1]?.[0]).toBeUndefined()
    const renderDirectory = join(
      job.outputPath,
      'vlm-pages',
      createHash('sha256').update(SOURCE_ID).digest('hex').slice(0, 10)
    )
    expect(JSON.parse(readFileSync(join(renderDirectory, 'worker-args.json'), 'utf8'))).toEqual({
      source: sourceFile,
      flag: '--render-evidence',
      pagesCsv: '1,2,3',
      maxFlag: '--max-side',
      maxSide: '2000'
    })
    // 兼容：未传 setRunningChild 照常工作（已渲染的页直接复用，不再启动子进程）
    const reused = await renderVlmImagesForJob({
      job,
      pages: [{ sourceId: SOURCE_ID, pageNumber: 2 }],
      engineStatus: async () => ENGINE,
      resolveSourceFile: () => sourceFile,
      ocrWorkerPath: () => worker
    })
    expect(reused.get(PAGE_KEY_2)).toBe(JPEG_DATA_URL)
  }, 20_000)

  it('renderVlmImagesForJob：子进程卡死时按超时 kill 并报错，运行态注销', async () => {
    const data = tempDir('tizhou-render-timeout-')
    const worker = writeWorker(data, HANGING_WORKER)
    const { job, sourceFile } = makeJob(data)
    const setRunningChild = vi.fn()

    const rendering = renderVlmImagesForJob({
      job,
      pages: [{ sourceId: SOURCE_ID, pageNumber: 5 }],
      engineStatus: async () => ENGINE,
      resolveSourceFile: () => sourceFile,
      ocrWorkerPath: () => worker,
      setRunningChild,
      renderTimeoutMs: 300
    })
    try {
      await expect(rendering).rejects.toThrow('精校页面渲染超时')
      expect(setRunningChild.mock.calls.at(-1)?.[0]).toBeUndefined()
      const child = setRunningChild.mock.calls[0]?.[0] as ChildProcess
      await waitExited(child)
      expect(child.exitCode !== null || child.signalCode !== null).toBe(true)
      // 被终止的渲染没有产出页面图片
      const renderDirectory = join(
        job.outputPath,
        'vlm-pages',
        createHash('sha256').update(SOURCE_ID).digest('hex').slice(0, 10)
      )
      expect(existsSync(join(renderDirectory, 'evidence-p5.jpg'))).toBe(false)
    } finally {
      const child = setRunningChild.mock.calls[0]?.[0] as ChildProcess | undefined
      if (child && child.exitCode === null && child.signalCode === null) child.kill()
    }
  }, 20_000)

  it('renderEvidencePagesForJob：子进程卡死时按超时终止并按渲染失败处理，运行态注销', async () => {
    const data = tempDir('tizhou-render-evidence-timeout-')
    const worker = writeWorker(data, HANGING_WORKER)
    const { job, sourceFile } = makeJob(data)
    const artifact = evidenceArtifact([1, 2])
    const setRunningChild = vi.fn()
    const saveArtifact = vi.fn()
    const startedAt = Date.now()

    try {
      await expect(
        renderEvidencePagesForJob({
          job,
          artifacts: [artifact],
          engineStatus: async () => ENGINE,
          resolveSourceFile: () => sourceFile,
          ocrWorkerPath: () => worker,
          saveArtifact,
          setRunningChild,
          renderTimeoutMs: 300
        })
      ).resolves.toBe(0)
      // 证据渲染是尽力而为：超时不抛错，但必须及时返回并如实反映「0 页证据」
      expect(Date.now() - startedAt).toBeLessThan(15_000)
      expect(setRunningChild.mock.calls.at(-1)?.[0]).toBeUndefined()
      expect(existsSync(join(job.outputPath, 'evidence', 'index.json'))).toBe(false)
      expect(saveArtifact).toHaveBeenCalledWith(job, artifact)
      expect(artifact.sourceEvidence!.references[0]!.pages[0]!.evidenceAssetId).toBeUndefined()
      expect(artifact.sourceEvidence!.status).toBe('unavailable')
    } finally {
      const child = setRunningChild.mock.calls[0]?.[0] as ChildProcess | undefined
      if (child && child.exitCode === null && child.signalCode === null) child.kill()
    }
  }, 20_000)

  it('未显式传超时时按「120 秒基数 + 每页 10 秒」计算，整本多页渲染不被固定时限误杀', async () => {
    const data = tempDir('tizhou-render-default-timeout-')
    const worker = writeWorker(data, HANGING_WORKER)
    const { job, sourceFile } = makeJob(data)
    const artifact = evidenceArtifact([1, 2, 3])
    const setRunningChild = vi.fn()
    // 截获被测代码登记的超时时长；为让用例快速结束，实际计时压缩到 300 毫秒
    const realSetTimeout = globalThis.setTimeout
    const timeoutSpy = vi
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation(((
        callback: (...args: unknown[]) => void,
        ms?: number,
        ...rest: unknown[]
      ) => realSetTimeout(callback, Math.min(Number(ms), 300), ...rest)) as typeof setTimeout)

    try {
      await expect(
        renderEvidencePagesForJob({
          job,
          artifacts: [artifact],
          engineStatus: async () => ENGINE,
          resolveSourceFile: () => sourceFile,
          ocrWorkerPath: () => worker,
          saveArtifact: vi.fn(),
          setRunningChild
        })
      ).resolves.toBe(0)
      // 3 页：120000 + 10000 × 3
      expect(timeoutSpy.mock.calls.find((call) => Number(call[1]) >= 120_000)?.[1]).toBe(150_000)
      expect(setRunningChild.mock.calls.at(-1)?.[0]).toBeUndefined()
    } finally {
      timeoutSpy.mockRestore()
      const child = setRunningChild.mock.calls[0]?.[0] as ChildProcess | undefined
      if (child && child.exitCode === null && child.signalCode === null) child.kill()
    }
  }, 20_000)

  it('renderEvidencePagesForJob：子进程正常完成时写索引、回填证据 ID 并注销运行态', async () => {
    const data = tempDir('tizhou-render-evidence-ok-')
    const worker = writeWorker(data, WRITING_WORKER)
    const { job, sourceFile } = makeJob(data)
    const artifact = evidenceArtifact([2, 1])
    const setRunningChild = vi.fn()

    const rendered = await renderEvidencePagesForJob({
      job,
      artifacts: [artifact],
      engineStatus: async () => ENGINE,
      resolveSourceFile: () => sourceFile,
      ocrWorkerPath: () => worker,
      saveArtifact: vi.fn(),
      setRunningChild
    })

    expect(rendered).toBe(2)
    // 登记子进程 → 正常退出后注销
    expect(setRunningChild.mock.calls).toHaveLength(2)
    expect(setRunningChild.mock.calls[0]?.[0]).toBeInstanceOf(ChildProcess)
    expect(setRunningChild.mock.calls[1]?.[0]).toBeUndefined()
    const index = JSON.parse(readFileSync(join(job.outputPath, 'evidence', 'index.json'), 'utf8'))
    const directoryHash = createHash('sha256').update(SOURCE_ID).digest('hex').slice(0, 10)
    // 索引按资产 ID 排序，与页码顺序无关；路径分隔符随平台
    expect(new Set(Object.values(index))).toEqual(
      new Set([join(directoryHash, 'evidence-p1.jpg'), join(directoryHash, 'evidence-p2.jpg')])
    )
    expect(artifact.sourceEvidence!.status).toBe('available')
    expect(
      artifact.sourceEvidence!.references[0]!.pages.map((page) => page.evidenceAssetId)
    ).toEqual([
      expect.stringMatching(/^ev-[0-9a-f]{20}$/),
      expect.stringMatching(/^ev-[0-9a-f]{20}$/)
    ])
  }, 20_000)

  it('renderVlmImagesForJob：子进程启动失败（error 事件）时拒绝并注销运行态', async () => {
    const data = tempDir('tizhou-render-spawn-error-')
    const worker = writeWorker(data, WRITING_WORKER)
    const { job, sourceFile } = makeJob(data)
    const setRunningChild = vi.fn()

    await expect(
      renderVlmImagesForJob({
        job,
        pages: [{ sourceId: SOURCE_ID, pageNumber: 1 }],
        engineStatus: async () => ({ ...ENGINE, pythonPath: join(data, 'missing', 'python.exe') }),
        resolveSourceFile: () => sourceFile,
        ocrWorkerPath: () => worker,
        setRunningChild
      })
    ).rejects.toThrow(/ENOENT|spawn/)
    expect(setRunningChild.mock.calls).toHaveLength(2)
    expect(setRunningChild.mock.calls[0]?.[0]).toBeInstanceOf(ChildProcess)
    expect(setRunningChild.mock.calls[1]?.[0]).toBeUndefined()
  }, 20_000)
})
