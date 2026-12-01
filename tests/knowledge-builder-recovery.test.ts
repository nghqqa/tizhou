// 知识库工坊的任务恢复与产物访问回归：产物 ID 放行范围、重试互斥与取消标记重置、
// 引擎安装期拒启新任务、应用退出中断后的可重试标记、渲染子进程登记。
// 全部使用临时目录与假引擎，不触碰用户真实数据目录。
import { createHash } from 'node:crypto'
import type { ChildProcess } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { KnowledgeBuilderService } from '../src/main/services/knowledge-builder'
import { executeJobPipeline } from '../src/main/services/knowledge-builder/job-stages'
import type { StoredArtifact, StoredJob } from '../src/main/services/knowledge-builder/constants'
import type { KnowledgeBuildJob, KnowledgeEngineStatus } from '../src/shared/contracts'
import type { AiService } from '../src/main/services/ai'
import type { VaultService } from '../src/main/services/vault'

// executeJobPipeline 默认仍是真实实现；只有显式 mockImplementationOnce 的用例会替换它，
// 用于模拟「任务失败处理器执行时另一个任务已经在运行」的时序。
vi.mock('../src/main/services/knowledge-builder/job-stages', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../src/main/services/knowledge-builder/job-stages')>()
  return { ...actual, executeJobPipeline: vi.fn(actual.executeJobPipeline) }
})

const temporaryDirectories: string[] = []
const services: KnowledgeBuilderService[] = []
// 真实管线实现：afterEach 里用它覆盖掉用例排队的 mockImplementationOnce
const realPipeline = vi.mocked(executeJobPipeline).getMockImplementation()!

type FakeConvert = (
  pythonPath: string,
  workerPath: string,
  sourcePath: string,
  outputPath: string
) => Promise<void>

function temporaryDirectory(prefix: string): string {
  const path = mkdtempSync(join(tmpdir(), prefix))
  temporaryDirectories.push(path)
  return path
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}

const ENGINE_READY: KnowledgeEngineStatus = {
  available: true,
  installing: false,
  version: 'test',
  pythonPath: 'test-python',
  ocrAvailable: false,
  structuredParseAvailable: false,
  message: 'test engine',
  supportedExtensions: ['.txt']
}

const CONVERT_ONLY = {
  mode: 'convert-only' as const,
  quality: 'standard' as const,
  subject: 'auto' as const,
  tags: [] as string[],
  instruction: '',
  rightsConfirmed: true
}

const SOURCE_TEXT =
  '资料分析训练方法。先识别基期与现期，再确定增长量或增长率。列式后检查单位与数量级。计算结束后回到题干核对时间、范围和统计口径，并用近似值判断结果是否合理。'

const RUNNING_STATES = new Set(['queued', 'running', 'cancelling'])

afterEach(() => {
  for (const service of services.splice(0)) {
    try {
      service.dispose()
    } catch {
      /* 清理阶段忽略任务目录已移除等异常 */
    }
  }
  // 清掉用例里排队的 mockImplementationOnce 与调用计数，恢复为真实管线实现
  vi.mocked(executeJobPipeline).mockReset()
  vi.mocked(executeJobPipeline).mockImplementation(realPipeline)
  vi.restoreAllMocks()
  for (const path of temporaryDirectories.splice(0)) rmSync(path, { recursive: true, force: true })
})

function makeService(data: string): KnowledgeBuilderService {
  const service = new KnowledgeBuilderService(
    data,
    process.cwd(),
    {} as AiService,
    {} as VaultService
  )
  services.push(service)
  vi.spyOn(service, 'engineStatus').mockResolvedValue(ENGINE_READY)
  return service
}

function convertTarget(service: KnowledgeBuilderService): { convert: FakeConvert } {
  return service as unknown as { convert: FakeConvert }
}

function jobsRoot(data: string): string {
  return join(data, 'knowledge-builder', 'jobs')
}

function storedJob(data: string, id: string, overrides: Partial<StoredJob> = {}): StoredJob {
  return {
    id,
    sourcePath: data,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    status: 'completed',
    options: { ...CONVERT_ONLY },
    files: [],
    artifactIds: [],
    cancelRequested: false,
    outputPath: join(jobsRoot(data), id),
    ...overrides
  }
}

function writeStoredJob(job: StoredJob): StoredJob {
  mkdirSync(join(job.outputPath, 'artifacts'), { recursive: true })
  writeFileSync(join(job.outputPath, 'job.json'), JSON.stringify(job, null, 2), 'utf8')
  return job
}

function failedFile(sourceId = 'a1b2c3d4e5f6a7b8c9d0e1f2'): StoredJob['files'][number] {
  return {
    sourceId,
    relativePath: '方法.txt',
    size: Buffer.byteLength(SOURCE_TEXT),
    state: 'failed',
    message: '上次失败',
    artifactCount: 0,
    chunkCount: 0
  }
}

function writeSourceFile(): string {
  const source = temporaryDirectory('tizhou-kb-rec-src-')
  writeFileSync(join(source, '方法.txt'), SOURCE_TEXT, 'utf8')
  return source
}

async function settleJob(service: KnowledgeBuilderService, id: string): Promise<KnowledgeBuildJob> {
  let job = service.getJob(id)
  const deadline = Date.now() + 30_000
  while (RUNNING_STATES.has(job.status) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50))
    job = service.getJob(id)
  }
  return job
}

function runningJobId(service: KnowledgeBuilderService): string | undefined {
  return (service as unknown as { runningJobId?: string }).runningJobId
}

/** 受控假渲染 worker：等到 outDir 出现 release 文件后，按请求页码写出 evidence-p{N}.jpg 并正常退出 */
function writeControlledRenderWorker(data: string): string {
  const workerPath = join(data, 'fake-render-worker.cjs')
  writeFileSync(
    workerPath,
    [
      "const fs = require('node:fs')",
      "const path = require('node:path')",
      'const [, , , outDir, , pagesCsv] = process.argv',
      'const started = Date.now()',
      'const timer = setInterval(() => {',
      "  if (!fs.existsSync(path.join(outDir, 'release')) && Date.now() - started < 15000) return",
      '  clearInterval(timer)',
      "  for (const page of pagesCsv.split(','))",
      "    fs.writeFileSync(path.join(outDir, `evidence-p${page}.jpg`), Buffer.from('jpeg-bytes'))",
      '  process.exit(0)',
      '}, 20)'
    ].join('\n'),
    'utf8'
  )
  return workerPath
}

describe('产物 ID 放行范围', () => {
  const JOB_ID = 'kbjob-a1a1a1a1-1111-4222-8333-444444444444'
  const CHANNEL_ARTIFACT_IDS = [
    'kb-0123456789abcdef01234567',
    'kb-p0123456789abcdef0123',
    'kb-g0123456789abcdef0123',
    'kb-d0123456789abcdef0123',
    'kb-b0123456789abcdef0123',
    'kb-e0123456789abcdef0123'
  ]

  function writeChannelJob(data: string): StoredJob {
    const job = writeStoredJob(storedJob(data, JOB_ID, { artifactIds: [...CHANNEL_ARTIFACT_IDS] }))
    for (const id of CHANNEL_ARTIFACT_IDS) {
      writeFileSync(
        join(job.outputPath, 'artifacts', `${id}.json`),
        JSON.stringify({
          id,
          jobId: job.id,
          sourceId: 'src',
          kind: 'document',
          title: `产物 ${id}`,
          status: 'pending',
          warnings: []
        }),
        'utf8'
      )
    }
    return job
  }

  it('各导入通道的产物 ID（kb-p 图推保留 / kb-g 图形题 / kb-d / kb-b / kb-e）都能读取并进入任务视图', () => {
    const data = temporaryDirectory('tizhou-kb-rec-artifact-')
    const job = writeChannelJob(data)
    const service = makeService(data)

    expect(service.latestJob()?.artifacts.map((artifact) => artifact.id)).toEqual(
      CHANNEL_ARTIFACT_IDS
    )
    for (const id of CHANNEL_ARTIFACT_IDS) expect(service.getArtifact(job.id, id).id).toBe(id)
    // 审核按钮走同一条 loadArtifact 路径：修复前在这里抛「产物 ID 无效」
    const reviewed = service.reviewArtifact(job.id, 'kb-p0123456789abcdef0123', 'approved')
    expect(reviewed.approvedArtifacts).toBe(1)
    expect(service.getArtifact(job.id, 'kb-p0123456789abcdef0123').status).toBe('approved')
  })

  it('产物 ID 仍只放行字母与数字：路径分隔符、穿越片段、扩展名一律拒绝', () => {
    const data = temporaryDirectory('tizhou-kb-rec-artifact-bad-')
    const job = writeChannelJob(data)
    const service = makeService(data)
    const internal = service as unknown as {
      artifactPath: (job: StoredJob, artifactId: string) => string
    }
    for (const invalid of [
      'kb-../secret',
      'kb-..\\secret',
      'kb-abc.json',
      'kb-abc def',
      'kb-abc/def',
      'kb-',
      'kb',
      'kb-abc\u0000'
    ]) {
      expect(() => internal.artifactPath(job, invalid)).toThrow('产物 ID 无效')
    }
    expect(internal.artifactPath(job, 'kb-p0123456789abcdef0123')).toBe(
      join(job.outputPath, 'artifacts', 'kb-p0123456789abcdef0123.json')
    )
  })
})

describe('retryJob 恢复语义', () => {
  it('被取消过的任务重试后真正重新执行，而不是立刻再次被判为已取消', async () => {
    const data = temporaryDirectory('tizhou-kb-rec-retry-')
    const source = writeSourceFile()
    const service = makeService(data)
    const convertGate = { release: () => {} }
    const convertSpy = vi.spyOn(convertTarget(service), 'convert').mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          convertGate.release = resolve
        })
    )
    const scan = service.scan(source)
    const started = await service.startJob({
      sourcePath: source,
      fileIds: [scan.files[0]!.id],
      options: { ...CONVERT_ONLY }
    })
    await vi.waitFor(() => expect(convertSpy).toHaveBeenCalledTimes(1))
    expect(service.getJob(started.id).files[0]?.state).toBe('converting')

    // 取消后放行转换：管线读到 cancelRequested，把文件与任务都落为 cancelled
    const cancelling = service.cancelJob(started.id)
    expect(cancelling.status).toBe('cancelling')
    convertGate.release()
    const cancelled = await settleJob(service, started.id)
    expect(cancelled.status).toBe('cancelled')
    expect(cancelled.files[0]?.state).toBe('cancelled')
    await vi.waitFor(() => expect(runningJobId(service)).toBeUndefined())

    convertSpy.mockImplementation(async (_pythonPath, _workerPath, sourcePath, outputPath) => {
      writeFileSync(outputPath, readFileSync(sourcePath, 'utf8'), 'utf8')
    })
    const retried = await service.retryJob(started.id)
    // 磁盘上残留的 cancelRequested=true 必须被重置，否则这里返回的是 cancelling
    expect(retried.status).toBe('queued')
    expect(retried.files[0]?.state).toBe('queued')
    const redone = await settleJob(service, started.id)
    expect(redone.status).toBe('completed')
    expect(redone.files[0]?.state).toBe('ready')
    expect(redone.files[0]?.message).toContain('原始 Markdown')
  })

  it('任务启动过程中（引擎检查尚未返回）重试被互斥拒绝，与 startJob 的互斥一致', async () => {
    const data = temporaryDirectory('tizhou-kb-rec-retry-starting-')
    const source = writeSourceFile()
    const failedJob = writeStoredJob(
      storedJob(data, 'kbjob-b2b2b2b2-1111-4222-8333-444444444444', {
        files: [failedFile()]
      })
    )
    const service = makeService(data)
    const engineGate = deferred<KnowledgeEngineStatus>()
    vi.mocked(service.engineStatus).mockImplementation(() => engineGate.promise)
    const scan = service.scan(source)

    const starting = service.startJob({
      sourcePath: source,
      fileIds: [scan.files[0]!.id],
      options: { ...CONVERT_ONLY }
    })
    await vi.waitFor(() => expect(service.engineStatus).toHaveBeenCalledTimes(1))
    expect(runningJobId(service)).toBeUndefined()

    await expect(service.retryJob(failedJob.id)).rejects.toThrow('已有知识构建任务正在运行')
    // 被拒绝的重试不得改动磁盘上的任务
    const persisted = JSON.parse(
      readFileSync(join(failedJob.outputPath, 'job.json'), 'utf8')
    ) as StoredJob
    expect(persisted.status).toBe('completed')
    expect(persisted.files[0]?.state).toBe('failed')
    expect(persisted.files[0]?.message).toBe('上次失败')

    engineGate.resolve(ENGINE_READY)
    const started = await starting
    const done = await settleJob(service, started.id)
    expect(done.status).toBe('completed')
  })

  it('失败处理器只清理本任务的运行态，不误清另一个正在运行的任务', async () => {
    const data = temporaryDirectory('tizhou-kb-rec-retry-race-')
    const source = writeSourceFile()
    const jobA = writeStoredJob(
      storedJob(data, 'kbjob-c3c3c3c3-1111-4222-8333-444444444444', { files: [failedFile()] })
    )
    const service = makeService(data)
    const scan = service.scan(source)
    const fileIds = [scan.files[0]!.id]
    const failA = deferred<void>()
    const holdB = deferred<void>()
    const pipelineCalls = vi.mocked(executeJobPipeline).mock.calls.length
    vi.mocked(executeJobPipeline)
      .mockImplementationOnce(async (host, id) => {
        expect(id).toBe(jobA.id)
        host.clearRunningState()
        await failA.promise
        throw new Error('模拟重试任务崩溃')
      })
      .mockImplementationOnce(async (host) => {
        await holdB.promise
        host.clearRunningState()
      })

    await service.retryJob(jobA.id)
    await vi.waitFor(() => expect(runningJobId(service)).toBeUndefined())
    // A 的管线已释放运行态但失败处理器尚未执行：此时 B 启动并开始运行
    const startedB = await service.startJob({
      sourcePath: source,
      fileIds,
      options: { ...CONVERT_ONLY }
    })
    expect(runningJobId(service)).toBe(startedB.id)
    await vi.waitFor(() =>
      expect(vi.mocked(executeJobPipeline).mock.calls.length).toBe(pipelineCalls + 2)
    )

    failA.resolve()
    await vi.waitFor(() => expect(service.getJob(jobA.id).status).toBe('failed'))
    expect(service.getJob(jobA.id).message).toBe('模拟重试任务崩溃')
    // B 仍在运行：A 的失败处理器不得清掉 B 的互斥标记，第三个任务必须被拒绝
    expect(runningJobId(service)).toBe(startedB.id)
    await expect(
      service.startJob({ sourcePath: source, fileIds, options: { ...CONVERT_ONLY } })
    ).rejects.toThrow('已有知识构建任务正在运行')

    holdB.resolve()
    await vi.waitFor(() => expect(runningJobId(service)).toBeUndefined())
  })

  it('失败时任务清单已不存在：不产生未处理拒绝，运行态照常释放', async () => {
    const data = temporaryDirectory('tizhou-kb-rec-retry-missing-')
    const jobA = writeStoredJob(
      storedJob(data, 'kbjob-d4d4d4d4-1111-4222-8333-444444444444', { files: [failedFile()] })
    )
    const service = makeService(data)
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    try {
      vi.mocked(executeJobPipeline).mockImplementationOnce(async (host) => {
        host.clearRunningState()
        rmSync(join(jobA.outputPath, 'job.json'))
        throw new Error('模拟重试任务崩溃')
      })
      await service.retryJob(jobA.id)
      // 给失败处理器与未处理拒绝检测留出事件循环
      await new Promise((resolve) => setTimeout(resolve, 200))
      expect(unhandled).not.toHaveBeenCalled()
      expect(runningJobId(service)).toBeUndefined()
      // 任务清单确实已被移除（处理器里的 loadJob 必然抛错）
      expect(() => service.getJob(jobA.id)).toThrow('知识构建任务不存在')
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })
})

describe('引擎安装期与中断恢复', () => {
  it('引擎安装或切换期间拒绝启动新任务，且不创建任务目录', async () => {
    const data = temporaryDirectory('tizhou-kb-rec-installing-')
    const source = writeSourceFile()
    const service = makeService(data)
    vi.mocked(service.engineStatus).mockResolvedValue({
      ...ENGINE_READY,
      installing: true,
      installProgress: { phase: '安装推理运行时 onnxruntime', percent: 60 }
    })
    const scan = service.scan(source)

    await expect(
      service.startJob({
        sourcePath: source,
        fileIds: [scan.files[0]!.id],
        options: { ...CONVERT_ONLY }
      })
    ).rejects.toThrow('转换引擎正在安装或切换')
    expect(readdirSync(jobsRoot(data))).toEqual([])
    expect(runningJobId(service)).toBeUndefined()
    expect((service as unknown as { startingJob: boolean }).startingJob).toBe(false)
  })

  it('引擎安装或切换期间（even available=true）：retryJob 与 vlmProofreadArtifact 均被拒绝且不拉起子进程', async () => {
    const data = temporaryDirectory('tizhou-kb-rec-installing-retry-')
    const jobId = 'kbjob-e1e1e1e1-1111-4222-8333-444444444444'
    const artifactId = 'kb-0123456789abcdef0123'
    writeStoredJob(
      storedJob(data, jobId, {
        status: 'failed',
        files: [failedFile()],
        artifactIds: [artifactId]
      })
    )
    writeFileSync(
      join(jobsRoot(data), jobId, 'artifacts', `${artifactId}.json`),
      JSON.stringify({
        id: artifactId,
        jobId,
        sourceId: 'a1b2c3d4e5f6a7b8c9d0e1f2',
        kind: 'question',
        title: '待精校题目',
        status: 'pending',
        warnings: [],
        markdown: '---\nid: "kb-0123456789abcdef0123"\n---\n\n# 题目\n\n题干文字'
      }),
      'utf8'
    )
    const service = makeService(data)
    const convertSpy = vi.spyOn(convertTarget(service), 'convert')
    vi.mocked(service.engineStatus).mockResolvedValue({
      ...ENGINE_READY,
      available: true,
      installing: true,
      installProgress: { phase: '安装 GPU 推理加速包', percent: 45 }
    })

    await expect(service.retryJob(jobId)).rejects.toThrow('转换引擎正在安装或切换')
    await expect(service.vlmProofreadArtifact(jobId, artifactId)).rejects.toThrow(
      '转换引擎正在安装或切换'
    )
    expect(convertSpy).not.toHaveBeenCalled()
    expect(runningJobId(service)).toBeUndefined()
    expect((service as unknown as { startingJob: boolean }).startingJob).toBe(false)
    expect(service.getJob(jobId).files[0]?.state).toBe('failed')
  })

  it('应用退出时中断的任务：仍排队的文件也标为可重试，重试按钮条件成立', () => {
    const data = temporaryDirectory('tizhou-kb-rec-recover-')
    const jobId = 'kbjob-e5e5e5e5-1111-4222-8333-444444444444'
    const file = (sourceId: string, state: StoredJob['files'][number]['state']) => ({
      sourceId,
      relativePath: `${sourceId}.txt`,
      size: 10,
      state,
      artifactCount: 0,
      chunkCount: 0
    })
    writeStoredJob(
      storedJob(data, jobId, {
        status: 'running',
        currentFile: 'a.txt',
        cancelRequested: true,
        files: [file('a', 'converting'), file('b', 'queued'), file('c', 'ready')]
      })
    )

    const service = makeService(data)
    const job = service.getJob(jobId)
    expect(job.status).toBe('failed')
    expect(job.files.map((item) => [item.state, item.message])).toEqual([
      ['failed', '应用在处理期间退出，可使用重试继续'],
      ['failed', '应用在处理期间退出，可使用重试继续'],
      ['ready', undefined]
    ])
    // 渲染层 JobProgressCard：failedFiles > 0 且任务未在运行时才显示「重试失败」
    expect(job.failedFiles).toBe(2)
    expect(RUNNING_STATES.has(job.status)).toBe(false)
    const persisted = JSON.parse(readFileSync(join(jobsRoot(data), jobId, 'job.json'), 'utf8'))
    expect(persisted.cancelRequested).toBe(false)
    expect(persisted.currentFile).toBeUndefined()
  })

  it('中断恢复后重试能重新排队并完成', async () => {
    const data = temporaryDirectory('tizhou-kb-rec-recover-retry-')
    const source = writeSourceFile()
    const sourceFile = join(source, '方法.txt')
    const jobId = 'kbjob-f6f6f6f6-1111-4222-8333-444444444444'
    writeStoredJob(
      storedJob(data, jobId, {
        status: 'running',
        sourcePath: source,
        cancelRequested: true,
        files: [
          {
            // 真实 sourceId 是 24 位十六进制；管线用它作 raw/<sourceId> 目录名
            sourceId: 'f6f6f6f6f6f6f6f6f6f6f6f6',
            relativePath: '方法.txt',
            size: statSync(sourceFile).size,
            state: 'queued',
            artifactCount: 0,
            chunkCount: 0
          }
        ]
      })
    )
    const service = makeService(data)
    vi.spyOn(convertTarget(service), 'convert').mockImplementation(
      async (_pythonPath, _workerPath, from, to) => {
        // 真实 worker 会自建输出目录；手工构造的任务目录里没有 raw/，假转换同样补建
        mkdirSync(dirname(to), { recursive: true })
        writeFileSync(to, readFileSync(from, 'utf8'), 'utf8')
      }
    )
    expect(service.getJob(jobId).status).toBe('failed')

    const retried = await service.retryJob(jobId)
    expect(retried.status).toBe('queued')
    const done = await settleJob(service, jobId)
    expect(done.status).toBe('completed')
    expect(done.files[0]?.state, done.files[0]?.message).toBe('ready')
  })
})

describe('渲染子进程登记', () => {
  it('证据渲染子进程登记到服务运行态，子进程结束后注销', async () => {
    const data = temporaryDirectory('tizhou-kb-rec-render-')
    const source = temporaryDirectory('tizhou-kb-rec-render-src-')
    const sourceFile = join(source, '题本.pdf')
    writeFileSync(sourceFile, 'PDF-BYTES', 'utf8')
    const workerPath = writeControlledRenderWorker(data)
    const service = makeService(data)
    vi.mocked(service.engineStatus).mockResolvedValue({
      ...ENGINE_READY,
      pythonPath: process.execPath
    })
    const internal = service as unknown as {
      engineManager: { ocrWorkerPath: () => string }
      renderJobEvidence: (job: StoredJob, artifacts: StoredArtifact[]) => Promise<number>
      runningChild?: ChildProcess
    }
    vi.spyOn(internal.engineManager, 'ocrWorkerPath').mockReturnValue(workerPath)
    const sourceId = 'a1b2c3d4e5f60718293a4b5c'
    const job = storedJob(data, 'kbjob-a7a7a7a7-1111-4222-8333-444444444444', {
      sourcePath: source,
      files: [
        {
          sourceId,
          relativePath: '题本.pdf',
          size: statSync(sourceFile).size,
          state: 'ready',
          artifactCount: 1,
          chunkCount: 0
        }
      ]
    })
    const artifact = {
      id: 'kb-0123456789abcdef01234567',
      sourceEvidence: {
        status: 'available',
        references: [
          {
            role: 'question',
            sourceId,
            relativePath: '题本.pdf',
            pages: [{ pageNumber: 1, mapping: 'exact' }]
          }
        ]
      }
    } as StoredArtifact
    // 与被测代码同口径的渲染目录：evidence/<sha256(sourceId) 前 10 位>
    const renderDirectory = join(
      job.outputPath,
      'evidence',
      createHash('sha256').update(sourceId).digest('hex').slice(0, 10)
    )

    const pending = internal.renderJobEvidence(job, [artifact])
    try {
      await vi.waitFor(() => expect(internal.runningChild).toBeDefined())
      const child = internal.runningChild!
      expect(child.exitCode).toBeNull()
      await vi.waitFor(() => expect(existsSync(renderDirectory)).toBe(true))
      writeFileSync(join(renderDirectory, 'release'), '', 'utf8')
      await expect(pending).resolves.toBe(1)
    } finally {
      internal.runningChild?.kill()
    }
    expect(internal.runningChild).toBeUndefined()
    expect(existsSync(join(job.outputPath, 'evidence', 'index.json'))).toBe(true)
  })
})

describe('直导模式重试状态机与旧产物保护', () => {
  it('重试未新增产物但仍存在首轮 pending 产物时保持 review，且不覆写或重跑自动 VLM 精校', async () => {
    const data = temporaryDirectory('tizhou-kb-rec-direct-retry-')
    const source = temporaryDirectory('tizhou-kb-rec-direct-src-')
    const bookText = [
      '练习题01套',
      '1. 某单位开展基层调研工作，下列关于两个方案的说法中准确的是哪一项？',
      'A. 方案甲可行',
      'B. 方案乙可行',
      'C. 两者皆可',
      'D. 都不合适',
      '2. 某地区近期统计公报显示经济增长态势良好，下列分析结论正确的一项是：',
      'A. 增速加快',
      'B. 结构优化',
      'C. 效益提升',
      'D. 保持平稳',
      '参考答案',
      '1-2：AB'
    ].join('\n')
    writeFileSync(join(source, '练习题01套.txt'), bookText, 'utf8')
    writeFileSync(join(source, '待补答案册.txt'), '参考答案\n1-5：ABCDE\n', 'utf8')

    const fakeVaults = {
      ensureBuiltinVault: () => ({ id: 'builtin-vault', path: data, isBuiltin: true }),
      questionSignatures: () => new Set<string>()
    } as unknown as VaultService
    const fakeAi = {
      getConfig: () => ({ provider: 'ollama', hasApiKey: false }),
      getVlmConfig: () => ({ enabled: true, mode: 'reuse-main' }),
      askVision: vi.fn()
    } as unknown as AiService

    const service = new KnowledgeBuilderService(data, process.cwd(), fakeAi, fakeVaults)
    services.push(service)
    vi.spyOn(service, 'engineStatus').mockResolvedValue(ENGINE_READY)

    let failSecondFile = true
    vi.spyOn(convertTarget(service), 'convert').mockImplementation(
      async (_py, _worker, srcPath, outPath) => {
        if (failSecondFile && srcPath.endsWith('待补答案册.txt')) {
          throw new Error('模拟转换失败')
        }
        mkdirSync(dirname(outPath), { recursive: true })
        writeFileSync(outPath, readFileSync(srcPath, 'utf8'), 'utf8')
      }
    )

    const vlmSpy = vi.spyOn(
      service as unknown as {
        autoVlmPreproofread: (job: StoredJob, artifacts: StoredArtifact[]) => Promise<unknown>
      },
      'autoVlmPreproofread'
    )

    const scan = service.scan(source)
    const started = await service.startJob({
      sourcePath: source,
      fileIds: scan.files.map((item) => item.id),
      options: {
        mode: 'direct',
        quality: 'standard',
        subject: 'xingce',
        tags: [],
        instruction: '',
        rightsConfirmed: true,
        enableVlmProofread: true
      }
    })
    const first = await settleJob(service, started.id)
    expect(first.status).toBe('review')
    expect(first.artifacts).toHaveLength(2)
    expect(first.failedFiles).toBe(1)

    // 人工校对第 1 题正文（保留 pending）并批准第 2 题
    const firstId = first.artifacts[0]!.id
    const secondId = first.artifacts[1]!.id
    const editedMarkdown = service
      .getArtifact(first.id, firstId)
      .markdown.replace('## 解析\n\n该题暂未提供解析。', '## 解析\n\n方案甲可行（人工校对）。')
    service.updateArtifactMarkdown(first.id, firstId, editedMarkdown, 'manual')
    service.reviewArtifact(first.id, secondId, 'approved')

    vlmSpy.mockClear()
    failSecondFile = false
    await service.retryJob(first.id)
    const retried = await settleJob(service, first.id)

    expect(retried.status).toBe('review')
    expect(retried.message).toContain('仍有 1 项待审核产物')
    expect(retried.artifacts).toHaveLength(2)
    expect(service.getArtifact(first.id, firstId).status).toBe('pending')
    expect(service.getArtifact(first.id, firstId).markdown).toContain('方案甲可行（人工校对）')
    expect(service.getArtifact(first.id, secondId).status).toBe('approved')
    expect(vlmSpy).toHaveBeenCalledTimes(1)
    // 重试没有新增产物：传入 autoVlmPreproofread 的必须是空列表，绝不重跑首轮既有产物
    expect(vlmSpy.mock.calls[0]![1]).toEqual([])
  })
})
