import type { Subject } from './vault'

export type KnowledgeBuildMode = 'auto' | 'questions' | 'documents' | 'convert-only' | 'direct'
export type KnowledgeBuildQuality = 'standard' | 'high'

export interface KnowledgeSourceFile {
  id: string
  relativePath: string
  extension: string
  size: number
  modifiedAt: string
  eligible: boolean
  reason?: string
}

export interface KnowledgeSourceScan {
  sourcePath: string
  scannedAt: string
  files: KnowledgeSourceFile[]
  eligibleCount: number
  eligibleSize: number
  skippedCount: number
  warnings: string[]
}

export type OcrAccelerator = 'cpu' | 'dml'

export interface KnowledgeEngineStatus {
  available: boolean
  installing: boolean
  version?: string
  pythonPath?: string
  ocrAvailable: boolean
  /** 文档结构解析组件（表格还原/图形保真，RapidDoc）是否就绪 */
  structuredParseAvailable: boolean
  /** OCR 推理后端：dml = DirectML GPU 加速（仅 Windows + 可用显卡时由用户显式启用） */
  ocrAccelerator?: OcrAccelerator
  /** 检测到的独立显卡名称（用于决定是否展示 GPU 加速安装入口） */
  gpuAdapterName?: string
  /** 转换组件 pip 安装源偏好：'auto'（探活优选）或镜像 id */
  pipMirrorId?: string
  message: string
  supportedExtensions: string[]
  installProgress?: { phase: string; percent: number }
}

export interface KnowledgeBuildOptions {
  mode: KnowledgeBuildMode
  quality: KnowledgeBuildQuality
  subject: Subject | 'common' | 'auto'
  tags: string[]
  instruction: string
  rightsConfirmed: boolean
  /** 忽略转换缓存：本批次全部重新转换（结果照常写回缓存），排查识别问题时使用 */
  ignoreConversionCache?: boolean
  /** 任务级 VLM 批量预精校（次路径）：仅对表格/数字异常页按页调用视觉模型，
   *  需工坊 VLM 总开关已开启；硬编码单批页数上限，未确认产物仍走发布门禁 */
  enableVlmProofread?: boolean
}

export type KnowledgeBuildFileState =
  | 'queued'
  | 'converting'
  | 'converted'
  | 'organizing'
  | 'ready'
  | 'failed'
  | 'skipped'
  | 'cancelled'

export interface OcrQualityReport {
  totalPages: number
  textLayerPages: number
  ocrPages: number
  emptyPages: number
  ocrLineCount: number
  /** 文字识别置信度（逐页 OCR 平均字符置信度；结构解析无字符级置信度时缺省） */
  averageConfidence?: number
  lowConfidenceLines: number
  removedPageNumbers: number
  warnings: string[]
  /** 结构解析模式产出（表格还原 + 图片保真）；逐页 OCR 无此标记 */
  structured?: boolean
  /** 结构解析识别的表格区域数 */
  tableRegions?: number
  /** 结构解析保存的图片区域数 */
  figureRegions?: number
  /** 版面模型弃置的水印/页眉页脚区域数 */
  discardedRegions?: number
  /** 已剥离的页眉/水印文本出现次数 */
  removedNoiseLines?: number
}

export interface KnowledgeBuildFile {
  sourceId: string
  relativePath: string
  size: number
  state: KnowledgeBuildFileState
  message?: string
  /** 转换结果来自本地缓存（源文件与转换器均未变化），本次未实际执行 OCR/MarkItDown */
  fromCache?: boolean
  artifactCount: number
  chunkCount: number
  ocrQuality?: OcrQualityReport
}

export type KnowledgeArtifactStatus = 'pending' | 'approved' | 'rejected' | 'published'

export interface KnowledgeArtifactSummary {
  id: string
  sourceId: string
  sourcePath: string
  kind: 'question' | 'document'
  subject: Subject | 'common'
  title: string
  category: string
  confidence: number
  /** 产物来源：direct-import = 规则确定性切题（confidence 无测量意义）；model = AI 提炼自报置信度 */
  generatedBy?: 'direct-import' | 'model'
  status: KnowledgeArtifactStatus
  warnings: string[]
  preview: string
  /** 能力边界分类：非 text-supported 的产物默认禁止自动发布 */
  capability?: ImportCapability
  /** 人工已在原始页面上确认内容正确（解除发布限制） */
  humanConfirmed?: boolean
  /** 导入质量分层（产物形态，不代表 OCR 内容正确）：
   *  structured=可作答结构 · review-required=能力边界需人工核对 · preserved-source=仅保留原始资料 */
  importQualityTier?: ImportQualityTier
  /** 来源页证据：产物可追溯到的 PDF 页（仅供人工对照原页，不代表 OCR 内容正确） */
  sourceEvidence?: SourceEvidence
}

/** 来源证据：多来源引用（题本/共享材料/解析册/保留页分开记录，不混为一个页码）。
 *  status 表示证据资产可用性（图片是否存在/完整）；mapping 表示页码来源（exact/estimated）——两者语义独立。 */
export interface SourceEvidence {
  status: 'available' | 'partial' | 'unavailable'
  /** partial 时的原因（如证据页超出任务容量上限） */
  partialReason?: string
  references: SourceReference[]
}

export interface SourceReference {
  role: 'question' | 'material' | 'solution' | 'preserved-page'
  sourceId: string
  relativePath: string
  pages: SourceEvidencePage[]
}

export interface SourceEvidencePage {
  /** 统一 1-based 页码 */
  pageNumber: number
  /** exact 仅来自解析状态机直接消费的行/版面 region；事后文本匹配、题号顺序、邻近关系一律 estimated */
  mapping: 'exact' | 'estimated'
  /** 证据资产 ID：渲染层经 IPC 获取，不接触本地路径 */
  evidenceAssetId?: string
  /** [0,1] 归一化 bbox（x0,y0,x1,y1，x1≥x0、y1≥y0） */
  bbox?: [number, number, number, number]
  regionType?: string
}

/** 导入质量分层：只反映产物形态，不表示 OCR 识别准确率 */
export type ImportQualityTier = 'structured' | 'review-required' | 'preserved-source'

/** 导入能力边界：诚实标注每份资料能被自动结构化到什么程度 */
export type ImportCapability =
  | 'text-supported'
  | 'table-review'
  | 'image-only-review'
  | 'graphic-review'
  | 'unsupported-auto-structure'

export interface KnowledgeArtifactDetail extends KnowledgeArtifactSummary {
  markdown: string
  evidenceExcerpt: string
}

export interface KnowledgeBuildJob {
  id: string
  sourcePath: string
  createdAt: string
  updatedAt: string
  status: 'queued' | 'running' | 'review' | 'completed' | 'cancelling' | 'cancelled' | 'failed'
  options: KnowledgeBuildOptions
  files: KnowledgeBuildFile[]
  artifacts: KnowledgeArtifactSummary[]
  processedFiles: number
  totalFiles: number
  approvedArtifacts: number
  pendingArtifacts: number
  failedFiles: number
  currentFile?: string
  message?: string
  outputPath: string
}

/** 批量审核结果 */
export interface BatchReviewResult {
  job: KnowledgeBuildJob
  processed: number
  skipped: number
  failed: number
  errors: string[]
}

export interface ConversionCacheEntryStat {
  key: string
  sourceName: string
  converter: string
  bytes: number
  createdAt: string
  hasImages: boolean
}

export interface ConversionCacheStats {
  entries: ConversionCacheEntryStat[]
  totalBytes: number
}
