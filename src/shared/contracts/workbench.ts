import type {
  AgentActionExecuteResult,
  AgentActionProposal,
  AgentRunInput,
  AgentRunResult,
  AgentStreamEvent,
  AiAskInput,
  AiAskResult,
  AiConfigInput,
  AiConfigView,
  AiConversation,
  AiMessage,
  AiProviderInfo,
  AiStreamEvent,
  AiTrainingRecord,
  LearnerMemory,
  VlmConfigInput,
  VlmConfigView,
  VlmProofreadSuggestion
} from './ai'
import type {
  BatchReviewResult,
  ConversionCacheStats,
  KnowledgeArtifactDetail,
  KnowledgeBuildJob,
  KnowledgeBuildOptions,
  KnowledgeEngineStatus,
  KnowledgeSourceScan
} from './knowledge-builder'
import type {
  AttemptInput,
  AttemptResult,
  ConstructedAttemptRecord,
  ConstructedDraft,
  ConstructedEvaluation,
  DashboardData,
  DiagnosisResult,
  ExamAnswer,
  ExamConfig,
  ExamSession,
  LearningPlan,
  PracticeSelection,
  PracticeSession,
  QuestionFacets,
  QuestionFilter,
  QuestionLibraryExportParams,
  QuestionLibraryItem,
  QuestionSummary,
  QuestionUserMeta,
  ReportData,
  ReviewItem
} from './study'
import type {
  AppDiagnostic,
  AppSettings,
  AppUpdateStatus,
  BackupInfo,
  BootstrapData,
  IntegrationConfig,
  ObsidianBackupInfo,
  PublicBankImportStatus,
  RuntimeStatus
} from './system'
import type {
  KnowledgeDocument,
  PaperProgressItem,
  PaperSummary,
  Question,
  QuestionUpdateInput,
  ShenlunPaperSummary,
  StudySnippet,
  Subject,
  VaultIndexResult,
  VaultInfo,
  VaultSnapshotInfo
} from './vault'

export interface WorkbenchMethodMap {
  bootstrap: { params?: undefined; result: BootstrapData }
  'dashboard.get': { params?: undefined; result: DashboardData }
  'vault.choose': { params?: undefined; result: string | undefined }
  'vault.connect': { params: { path: string }; result: VaultIndexResult }
  'vault.reindex': { params?: undefined; result: VaultIndexResult }
  'vault.list': { params?: undefined; result: VaultInfo[] }
  'vault.active': { params?: undefined; result: VaultInfo | undefined }
  'vault.switch': { params: { id: string }; result: VaultInfo }
  'vault.clearWarnings': { params?: undefined; result: VaultInfo | undefined }
  'vault.snapshots': { params: { vaultId: string }; result: VaultSnapshotInfo[] }
  'vault.rollback': { params: { snapshotId: string }; result: VaultIndexResult }
  'vault.search': { params: QuestionFilter; result: Question[] }
  'vault.listSummary': { params: QuestionFilter; result: QuestionSummary[] }
  'vault.question': { params: { id: string }; result: Question | undefined }
  'vault.normalizeRegions': { params?: undefined; result: { updated: number } }
  'vault.categories': {
    params?: Omit<QuestionFilter, 'category' | 'categories' | 'limit'>
    result: Array<{ name: string; count: number }>
  }
  'vault.facets': { params?: { subject?: Subject; region?: string }; result: QuestionFacets }
  'vault.asset': { params: { sourceFilePath: string; assetPath: string }; result: string }
  'knowledgeBuilder.source.choose': { params?: undefined; result: string | undefined }
  'knowledgeBuilder.source.scan': { params: { path: string }; result: KnowledgeSourceScan }
  'knowledgeBuilder.engine.status': { params?: undefined; result: KnowledgeEngineStatus }
  'knowledgeBuilder.engine.install': { params?: undefined; result: KnowledgeEngineStatus }
  'knowledgeBuilder.engine.gpu.install': { params?: undefined; result: KnowledgeEngineStatus }
  'knowledgeBuilder.engine.gpu.remove': { params?: undefined; result: KnowledgeEngineStatus }
  'knowledgeBuilder.engine.mirror.set': { params: { id: string }; result: KnowledgeEngineStatus }
  'knowledgeBuilder.job.start': {
    params: { sourcePath: string; fileIds: string[]; options: KnowledgeBuildOptions }
    result: KnowledgeBuildJob
  }
  'knowledgeBuilder.job.latest': { params?: undefined; result: KnowledgeBuildJob | undefined }
  'knowledgeBuilder.job.get': { params: { id: string }; result: KnowledgeBuildJob }
  'knowledgeBuilder.job.cancel': { params: { id: string }; result: KnowledgeBuildJob }
  'knowledgeBuilder.job.retry': {
    params: { id: string; sourceIds?: string[] }
    result: KnowledgeBuildJob
  }
  'knowledgeBuilder.evidence.get': { params: { jobId: string; assetId: string }; result: string }
  'knowledgeBuilder.cache.stats': { params?: undefined; result: ConversionCacheStats }
  'knowledgeBuilder.cache.clear': { params: { sourceName?: string }; result: { removed: number } }
  'knowledgeBuilder.job.revert': { params: { id: string }; result: { removed: number } }
  'knowledgeBuilder.artifact.get': {
    params: { jobId: string; artifactId: string }
    result: KnowledgeArtifactDetail
  }
  'knowledgeBuilder.artifact.updateMarkdown': {
    params: {
      jobId: string
      artifactId: string
      /** 完整 Markdown（frontmatter 必须与原产物一致，主进程校验 id 不被篡改） */
      markdown: string
      /** 保存来源：vlm = 采纳 VLM 精校结果（warnings 补充复核提示）；manual = 人工编辑 */
      origin?: 'vlm' | 'manual'
    }
    result: KnowledgeArtifactDetail
  }
  'knowledgeBuilder.artifact.vlmProofread': {
    params: { jobId: string; artifactId: string }
    result: VlmProofreadSuggestion
  }
  'knowledgeBuilder.artifact.review': {
    params: {
      jobId: string
      artifactId: string
      status: 'pending' | 'approved' | 'rejected'
      /** 人工确认「已查看原始页面并确认内容正确」，解除能力边界发布限制 */
      confirmHumanReview?: boolean
    }
    result: KnowledgeBuildJob
  }
  'knowledgeBuilder.artifacts.reviewMany': {
    params: {
      jobId: string
      artifactIds?: string[]
      status: 'approved' | 'rejected'
    }
    result: BatchReviewResult
  }
  'knowledgeBuilder.publish': { params: { jobId: string }; result: VaultIndexResult }
  'documents.list': {
    params: { subject?: Subject | 'common'; kind?: KnowledgeDocument['kind']; query?: string }
    result: KnowledgeDocument[]
  }
  'questions.get': { params: { id: string }; result: Question | undefined }
  'questions.userMeta': {
    params: { questionIds: string[] }
    result: Record<string, QuestionUserMeta>
  }
  'wrongQuestion.setCause': { params: { questionId: string; wrongCause: string }; result: boolean }
  'questions.library': {
    params: {
      tab: 'wrong' | 'favorite' | 'notes'
      category?: string
      wrongCause?: string
      query?: string
      minWrongCount?: number
      limit?: number
    }
    result: QuestionLibraryItem[]
  }
  'questions.library.export': { params: QuestionLibraryExportParams; result: string | undefined }
  'questions.update': { params: QuestionUpdateInput; result: Question }
  'practice.select': { params: PracticeSelection; result: Question[] }
  'practice.session.start': { params: PracticeSelection; result: PracticeSession }
  'practice.session.active': {
    params: { mode: 'practice' | 'review' }
    result: PracticeSession | undefined
  }
  'practice.session.results': {
    params: { id: string }
    result: Array<{ questionId: string; answer: string[]; correct: boolean }>
  }
  'practice.session.update': {
    params: {
      id: string
      currentIndex?: number
      uncertainIds?: string[]
      appendQuestionIds?: string[]
    }
    result: PracticeSession
  }
  'practice.session.complete': {
    params: { id: string; abandoned?: boolean }
    result: PracticeSession
  }
  'questions.similar': { params: { id: string; limit?: number }; result: Question[] }
  'attempt.submit': { params: AttemptInput; result: AttemptResult }
  'favorite.set': { params: { questionId: string; favorite: boolean }; result: void }
  'favorite.get': { params: { questionId: string }; result: boolean }
  'note.save': { params: { questionId: string; content: string }; result: void }
  'note.get': { params: { questionId: string }; result: string }
  'review.due': { params?: { limit?: number }; result: ReviewItem[] }
  'review.rate': {
    params: {
      questionId: string
      feedback: 'forgot' | 'hard' | 'normal' | 'easy'
      baselineStreak?: number
      baselineStage?: number
    }
    result: {
      nextReviewAt?: string
      mastered: boolean
      intervalDays?: number
      reviewStage: number
    }
  }
  'review.enqueue': {
    params: { questionIds: string[]; reason?: string }
    result: { added: number; skipped: number }
  }
  'exam.create': { params: ExamConfig; result: ExamSession }
  'exam.active': { params?: undefined; result: ExamSession | undefined }
  'exam.save': { params: { examId: string; answer: ExamAnswer }; result: ExamSession }
  'exam.finish': { params: { examId: string; uncertainIds?: string[] }; result: ExamSession }
  'exam.abandon': { params: { examId: string }; result: ExamSession }
  'exam.history': { params?: undefined; result: ExamSession[] }
  'exam.get': { params: { examId: string }; result: ExamSession | null }
  'exam.papers': { params?: undefined; result: PaperSummary[] }
  'exam.createPaper': { params: { paper: string }; result: ExamSession }
  'exam.shenlunPapers': { params?: undefined; result: ShenlunPaperSummary[] }
  'exam.createShenlunPaper': {
    params: { paper: string; durationMinutes?: number }
    result: ExamSession
  }
  'exam.paperMatrix': { params?: { subject?: Subject }; result: PaperProgressItem[] }
  'snippets.list': {
    params?: { kind?: 'norm' | 'quote'; query?: string }
    result: StudySnippet[]
  }
  'snippets.save': {
    params: {
      id?: string
      kind: 'norm' | 'quote'
      title: string
      content: string
      sourceDocId?: string
      tags?: string[]
    }
    result: StudySnippet
  }
  'snippets.delete': { params: { id: string }; result: boolean }
  'migration.export': { params: { targetPath: string }; result: { message: string } }
  'migration.import': {
    params: { sourcePath: string; vaultTargetPath: string }
    result: { restartRequired: true; message: string }
  }
  'folder.pick': { params: { title: string }; result: string | undefined }
  'draft.save': { params: Omit<ConstructedDraft, 'updatedAt'>; result: ConstructedDraft }
  'draft.get': { params: { id: string }; result: ConstructedDraft | undefined }
  'constructed.evaluate': {
    params: { promptId: string; title: string; content: string; requestId?: string }
    result: ConstructedEvaluation
  }
  'constructed.saveSelfCheck': {
    params: {
      promptId: string
      title: string
      content: string
      hitPoints: string[]
      totalPoints: number
      score: number
    }
    result: ConstructedAttemptRecord
  }
  'constructed.history': {
    params?: { promptId?: string; limit?: number; range?: ReportData['range'] }
    result: ConstructedAttemptRecord[]
  }
  'reports.get': { params: { range: ReportData['range'] }; result: ReportData }
  'reports.exportMarkdown': { params: { range: ReportData['range'] }; result: string | undefined }
  'reports.exportObsidian': { params: { range: ReportData['range'] }; result: string }
  'diagnosis.get': { params?: undefined; result: DiagnosisResult }
  'plan.preview': {
    params: { durationDays: number; dailyMinutes: number; focus: string[] }
    result: LearningPlan
  }
  'plan.apply': { params: { plan: LearningPlan }; result: LearningPlan }
  'plan.active': { params?: undefined; result: LearningPlan | undefined }
  'plan.item.complete': {
    params: { planId: string; itemId: string; completed: number }
    result: LearningPlan
  }
  'plan.recordRead': {
    params: { category?: string; minutes?: number }
    result: LearningPlan | undefined
  }
  'plan.cancel': { params: { planId: string }; result: void }
  'ai.config.get': { params?: undefined; result: AiConfigView }
  'ai.config.save': { params: AiConfigInput; result: AiConfigView }
  'ai.config.clearCredential': { params?: undefined; result: AiConfigView }
  'ai.vlmConfig.get': { params?: undefined; result: VlmConfigView }
  'ai.vlmConfig.save': { params: VlmConfigInput; result: VlmConfigView }
  'ai.vlmConfig.clearCredential': { params?: undefined; result: VlmConfigView }
  'ai.vlmConfig.test': { params?: undefined; result: VlmConfigView }
  'ai.providers': { params?: undefined; result: AiProviderInfo[] }
  'ai.models.discover': { params?: undefined; result: string[] }
  'ai.test': { params?: undefined; result: AiConfigView }
  'ai.ask': { params: AiAskInput; result: AiAskResult }
  'ai.askStream': {
    params: AiAskInput & { requestId: string }
    result: AiAskResult & { aborted?: boolean }
  }
  'ai.stream.cancel': { params: { requestId: string }; result: boolean }
  'ai.conversations.list': { params?: { limit?: number }; result: AiConversation[] }
  'ai.conversations.save': {
    params: { id?: string; title: string; questionId?: string; messages: AiMessage[] }
    result: AiConversation
  }
  'ai.conversations.delete': { params: { id: string }; result: boolean }
  'agent.run': { params: AgentRunInput; result: AgentRunResult }
  'agent.cancel': { params: { requestId: string }; result: boolean }
  'agent.action.execute': {
    params: { proposal: AgentActionProposal }
    result: AgentActionExecuteResult
  }
  'memory.list': { params?: { onlyEnabled?: boolean }; result: LearnerMemory[] }
  'memory.save': {
    params: {
      id?: string
      category: string
      content: string
      evidence?: string
      source?: 'agent' | 'user'
    }
    result: LearnerMemory
  }
  'memory.toggle': { params: { id: string; enabled: boolean }; result: LearnerMemory }
  'memory.delete': { params: { id: string }; result: boolean }
  'aiTraining.record': {
    params: Omit<AiTrainingRecord, 'id' | 'correct' | 'createdAt'>
    result: AiTrainingRecord
  }
  'aiTraining.history': { params?: undefined; result: AiTrainingRecord[] }
  'settings.get': { params?: undefined; result: AppSettings }
  'settings.save': { params: Partial<AppSettings>; result: AppSettings }
  'runtime.status': { params?: undefined; result: RuntimeStatus }
  'integration.get': { params?: undefined; result: IntegrationConfig }
  'integration.save': { params: Partial<IntegrationConfig>; result: IntegrationConfig }
  'integration.openObsidian': { params?: undefined; result: void }
  'obsidian.backups': { params?: undefined; result: ObsidianBackupInfo[] }
  'obsidian.backup': { params?: undefined; result: ObsidianBackupInfo }
  'obsidian.restore': { params: { id: string }; result: ObsidianBackupInfo }
  'obsidian.safeMode': { params?: undefined; result: ObsidianBackupInfo }
  'backup.create': { params?: undefined; result: BackupInfo }
  'backup.list': { params?: undefined; result: BackupInfo[] }
  'backup.restore': { params: { path: string }; result: BootstrapData }
  'diagnostics.run': { params?: undefined; result: AppDiagnostic }
  'diagnostics.export': { params?: undefined; result: string | undefined }
  'user.resetLearningData': { params: { confirmation: string }; result: DashboardData }
  'shell.openPath': { params: { path: string }; result: boolean }
  'app.update.status': { params?: undefined; result: AppUpdateStatus }
  'app.update.check': { params?: undefined; result: AppUpdateStatus }
  'app.update.download': { params?: undefined; result: AppUpdateStatus }
  'app.update.install': { params?: undefined; result: AppUpdateStatus }
  'publicBank.status': { params?: { checkRemote?: boolean }; result: PublicBankImportStatus }
  'publicBank.import': { params?: { force?: boolean }; result: PublicBankImportStatus }
  'publicBank.cancel': { params?: undefined; result: PublicBankImportStatus }
  'window.fullscreen.toggle': { params?: undefined; result: boolean }
  'window.fullscreen.get': { params?: undefined; result: boolean }
}

export type WorkbenchMethod = keyof WorkbenchMethodMap

export type WorkbenchResult<M extends WorkbenchMethod> = WorkbenchMethodMap[M]['result']

export type WorkbenchRequest = {
  [M in WorkbenchMethod]: WorkbenchMethodMap[M]['params'] extends undefined
    ? { method: M; params?: undefined }
    : undefined extends WorkbenchMethodMap[M]['params']
      ? { method: M; params?: WorkbenchMethodMap[M]['params'] }
      : { method: M; params: WorkbenchMethodMap[M]['params'] }
}[WorkbenchMethod]

export interface WorkbenchAPI {
  invoke<T = unknown>(request: WorkbenchRequest): Promise<T>
  platform: string
  onSettingsUpdated?: (listener: (settings: AppSettings) => void) => () => void
  onAiStream?: (listener: (event: AiStreamEvent) => void) => () => void
  onAgentEvent?: (listener: (event: AgentStreamEvent) => void) => () => void
  onFullscreenChanged?: (listener: (fullscreen: boolean) => void) => () => void
  onUpdateStatus?: (listener: (status: AppUpdateStatus) => void) => () => void
  onPublicBankStatus?: (listener: (status: PublicBankImportStatus) => void) => () => void
}
