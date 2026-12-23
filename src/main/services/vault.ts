import { randomUUID } from 'node:crypto'
import { isWithin, now as timestamp, sha256Hex as hash } from '../utils/common'
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  watch,
  type FSWatcher
} from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import matter from 'gray-matter'
import { extractRegionFromText, normalizeRegionName } from '../../shared/region'
import {
  ASSET_MANIFEST_FILE,
  ASSETS_DIR_NAME,
  MAX_ASSET_BYTES,
  type AssetManifest,
  type AssetManifestEntry,
  imageMimeFor,
  isAssetManifest,
  isSafeManifestFile,
  resolveVaultAssetPath
} from './bank/assets'
import type {
  Difficulty,
  KnowledgeDocument,
  Question,
  QuestionOption,
  QuestionUpdateInput,
  Subject,
  VaultIndexResult,
  VaultInfo
} from '../../shared/contracts'
import { DatabaseService } from './database'
import { relativeDirectoryInVault } from './db/mappers'
import { atomicWriteFile, serializeFrontmatter } from './knowledge-builder/markdown-helpers'

const IGNORED_DIRECTORIES = new Set([
  '.git',
  '.obsidian',
  'node_modules',
  '.trash',
  'attachments',
  '附件'
])
const MAX_FILE_BYTES = 5 * 1024 * 1024
// 不限制知识库 Markdown 文件总数（支持超 5 万题大型共享题库），仅限制目录嵌套深度防异常路径爆栈
const MAX_WALK_DEPTH = 32
// 磁盘变更防抖：批量写入（导入脚本落几千个文件）期间事件连续到达，静默到最后一次事件后再重索引一次
const AUTO_REINDEX_DEBOUNCE_MS = 3000
// 题库解析版本：地区等推导字段的解析规则变更时递增（v1 为旧版地区推导：绝对路径与题干文件名也会污染地区）。
// 按题库记录在 app_meta（键 question_parse_version:<vaultId>）；版本落后的题库下次索引强制全量重新解析一次
export const QUESTION_PARSE_VERSION = 2

function normalizeText(value: unknown): string {
  return typeof value === 'string'
    ? value.trim()
    : value === undefined || value === null
      ? ''
      : String(value).trim()
}

function asStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(normalizeText).filter(Boolean)
  if (typeof value === 'string')
    return value
      .split(/[,，;；\n]/)
      .map((item) => item.trim())
      .filter(Boolean)
  return []
}

function parseSubject(value: unknown, filePath: string): Subject | 'common' {
  const raw = normalizeText(value).toLowerCase()
  if (raw.includes('申论') || raw === 'shenlun' || filePath.includes('申论')) return 'shenlun'
  if (raw.includes('行测') || raw === 'xingce' || filePath.includes('行测')) return 'xingce'
  return 'common'
}

function parseQuestionType(value: unknown, options: QuestionOption[]): Question['type'] {
  const raw = normalizeText(value).toLowerCase()
  if (['multiple', '多选', 'multiple-choice'].includes(raw)) return 'multiple'
  if (['judge', '判断', 'true-false'].includes(raw)) return 'judge'
  if (['essay', '申论', 'constructed'].includes(raw)) return 'essay'
  return options.length ? 'single' : 'essay'
}

function parseOptions(value: unknown, body: string): QuestionOption[] {
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => {
      if (typeof item === 'string')
        return [{ key: String.fromCharCode(65 + index), text: item.trim() }]
      if (item && typeof item === 'object') {
        const record = item as Record<string, unknown>
        const key = normalizeText(record.key || record.label) || String.fromCharCode(65 + index)
        const text = normalizeText(record.text || record.value || record.content)
        // 图形题选项：text 为空但 image 存在时保留（不因无文字丢选项）
        const image = normalizeText(record.image)
        return text || image ? [{ key: key.toUpperCase(), text, ...(image ? { image } : {}) }] : []
      }
      return []
    })
  }
  const lines = body.split(/\r?\n/)
  const options: QuestionOption[] = []
  for (const line of lines) {
    const matched = line.trim().match(/^(?:[-*]\s*)?([A-HＡ-Ｈ])\s*[.、:：)]\s*(.+)$/i)
    if (matched?.[1] && matched[2])
      options.push({ key: matched[1].toUpperCase(), text: matched[2].trim() })
  }
  return options
}

function section(body: string, names: string[]): string {
  const heading = names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
  const matched = body.match(
    new RegExp(`(?:^|\\n)#{1,4}\\s*(?:${heading})\\s*\\n([\\s\\S]*?)(?=\\n#{1,4}\\s|$)`, 'i')
  )
  return matched?.[1]?.trim() ?? ''
}

function firstTitle(body: string, fallback: string): string {
  const matched = body.match(/^#\s+(.+)$/m)
  return matched?.[1]?.trim() || fallback
}

function bodyBeforeSections(body: string): string {
  return (
    body
      .replace(/^#\s+.+$/m, '')
      .split(/\n#{1,4}\s*(?:选项|答案|解析|参考答案|材料)\s*\n/i)[0]
      ?.replace(/^(?:[-*]\s*)?[A-HＡ-Ｈ]\s*[.、:：)]\s*.+$/gim, '')
      .trim() ?? ''
  )
}

const MANAGED_MARKDOWN_HEADINGS = new Set([
  '材料',
  '给定资料',
  '题目',
  '问题',
  '选项',
  '答案',
  '参考答案',
  '解析',
  '答案解析',
  '参考解析'
])

function extractCustomMarkdownSections(body: string): string {
  const lines = body.replace(/\r\n/g, '\n').split('\n')
  const blocks: Array<{ heading: string; lines: string[] }> = []
  let current: { heading: string; lines: string[] } | null = null
  let inFence = false
  let fenceChar = ''
  let fenceLen = 0

  for (const line of lines) {
    const trimmed = line.trimStart()
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/)
    if (fenceMatch) {
      const marker = fenceMatch[1]!
      if (!inFence) {
        inFence = true
        fenceChar = marker[0]!
        fenceLen = marker.length
      } else if (
        marker[0] === fenceChar &&
        marker.length >= fenceLen &&
        !trimmed.slice(marker.length).trim()
      ) {
        inFence = false
        fenceChar = ''
        fenceLen = 0
      }
      if (current) current.lines.push(line)
      continue
    }
    if (!inFence) {
      const headingMatch = line.match(/^#{1,4}\s+(.+?)\s*$/)
      if (headingMatch) {
        if (current) blocks.push(current)
        const normalizedHeading = headingMatch[1]!
          .trim()
          .replace(/[:：]+$/, '')
          .toLowerCase()
        current = { heading: normalizedHeading, lines: [line] }
        continue
      }
    }
    if (current) current.lines.push(line)
  }
  if (current) blocks.push(current)

  return blocks
    .filter((block) => !MANAGED_MARKDOWN_HEADINGS.has(block.heading))
    .map((block) => block.lines.join('\n').trim())
    .filter(Boolean)
    .join('\n\n')
}

const BUILTIN_QUESTION_DATA: Array<Omit<Question, 'contentHash'>> = [
  {
    id: 'builtin-quantity-001',
    subject: 'xingce',
    category: '数量关系',
    type: 'single',
    stem: '某项目由甲单独完成需 12 天，乙单独完成需 18 天。两人合作 4 天后，剩余工作由甲单独完成，还需多少天？',
    options: [
      { key: 'A', text: '4' },
      { key: 'B', text: '16/3' },
      { key: 'C', text: '6' },
      { key: 'D', text: '20/3' }
    ],
    answer: ['B'],
    explanation:
      '合作 4 天完成 4×(1/12+1/18)=5/9，剩余 4/9。甲每天完成 1/12，因此还需 (4/9)÷(1/12)=16/3 天。',
    difficulty: 2,
    source: '题舟内置示例',
    tags: ['工程问题', '效率']
  },
  {
    id: 'builtin-language-001',
    subject: 'xingce',
    category: '言语理解',
    type: 'single',
    stem: '真正有效的公共服务创新，不在于概念有多新，而在于能否准确回应群众的具体需要。填入画线处最恰当的一项是：公共服务创新应当____。',
    options: [
      { key: 'A', text: '追逐技术热点' },
      { key: 'B', text: '强调形式变化' },
      { key: 'C', text: '坚持需求导向' },
      { key: 'D', text: '扩大宣传声量' }
    ],
    answer: ['C'],
    explanation: '文段通过“不在于……而在于……”突出群众具体需要，因此主旨是坚持需求导向。',
    difficulty: 1,
    source: '题舟内置示例',
    tags: ['主旨概括']
  },
  {
    id: 'builtin-logic-001',
    subject: 'xingce',
    category: '判断推理',
    type: 'single',
    stem: '所有参加培训的人员都完成了测评，小周没有完成测评。由此一定可以推出：',
    options: [
      { key: 'A', text: '小周没有参加培训' },
      { key: 'B', text: '小周参加了其他活动' },
      { key: 'C', text: '完成测评的都参加了培训' },
      { key: 'D', text: '小周拒绝参加培训' }
    ],
    answer: ['A'],
    explanation:
      '“参加培训”是“完成测评”的充分条件。小周没有完成测评，根据逆否命题可得小周没有参加培训。',
    difficulty: 2,
    source: '题舟内置示例',
    tags: ['翻译推理', '逆否命题']
  },
  {
    id: 'builtin-data-001',
    subject: 'xingce',
    category: '资料分析',
    type: 'single',
    stem: '某市上年接待游客 800 万人次，本年增长 12.5%。本年接待游客约为多少万人次？',
    options: [
      { key: 'A', text: '850' },
      { key: 'B', text: '880' },
      { key: 'C', text: '900' },
      { key: 'D', text: '920' }
    ],
    answer: ['C'],
    explanation: '本年人数为 800×(1+12.5%)=800+100=900 万人次。',
    difficulty: 1,
    source: '题舟内置示例',
    tags: ['增长率']
  },
  {
    id: 'builtin-common-001',
    subject: 'xingce',
    category: '常识判断',
    type: 'single',
    stem: '行政机关作出重大行政决策时，强调公众参与、专家论证和风险评估，主要体现了决策的哪项要求？',
    options: [
      { key: 'A', text: '科学民主依法决策' },
      { key: 'B', text: '完全市场化决策' },
      { key: 'C', text: '内部封闭决策' },
      { key: 'D', text: '临时应急决策' }
    ],
    answer: ['A'],
    explanation: '公众参与体现民主，专家论证和风险评估体现科学，规范程序体现依法决策。',
    difficulty: 1,
    source: '题舟内置示例',
    tags: ['行政决策']
  },
  {
    id: 'builtin-multiple-001',
    subject: 'xingce',
    category: '判断推理',
    type: 'multiple',
    stem: '为提高调查问卷的数据质量，以下做法合理的有：',
    options: [
      { key: 'A', text: '问题表述清晰中性' },
      { key: 'B', text: '设置逻辑校验' },
      { key: 'C', text: '只保留支持结论的样本' },
      { key: 'D', text: '在正式调查前进行预测试' }
    ],
    answer: ['A', 'B', 'D'],
    explanation: '清晰中性的表述、逻辑校验和预测试都有助于质量控制。选择性保留样本会引入偏差。',
    difficulty: 3,
    source: '题舟内置示例',
    tags: ['数据质量', '多选']
  },
  {
    id: 'builtin-judge-001',
    subject: 'xingce',
    category: '常识判断',
    type: 'judge',
    stem: '在同一总体中，随机样本量通常越大，抽样误差就越容易减小。',
    options: [
      { key: 'A', text: '正确' },
      { key: 'B', text: '错误' }
    ],
    answer: ['A'],
    explanation: '在抽样设计合理、其他条件相近时，增大样本量通常可以降低随机抽样误差。',
    difficulty: 1,
    source: '题舟内置示例',
    tags: ['统计常识']
  },
  {
    id: 'builtin-essay-001',
    subject: 'shenlun',
    category: '归纳概括',
    type: 'essay',
    stem: '某社区通过议事会收集居民诉求，将停车、养老、托育等问题分类建账，并由责任单位限时反馈。请概括该社区治理做法的主要特点。',
    options: [],
    answer: ['多元参与', '需求分类', '台账管理', '限时反馈', '闭环治理'],
    explanation:
      '参考要点：搭建议事平台，吸纳居民参与；围绕实际诉求分类建账；明确责任主体与办理时限；反馈结果，形成治理闭环。',
    difficulty: 2,
    source: '题舟内置示例',
    tags: ['基层治理', '概括题']
  }
]

const BUILTIN_QUESTIONS: Question[] = BUILTIN_QUESTION_DATA.map((question) => ({
  ...question,
  contentHash: hash(JSON.stringify(question))
}))

const BUILTIN_DOCUMENTS: KnowledgeDocument[] = [
  {
    id: 'builtin-doc-structure',
    subject: 'xingce',
    kind: 'method',
    title: '结构化拆题法',
    summary: '先识别题型，再提取条件，最后选择最短验证路径。',
    content:
      '# 结构化拆题法\n\n1. 标记题目所属模块和考点。\n2. 把自然语言条件改写成关系式或逻辑式。\n3. 先排除违反硬条件的选项。\n4. 记录错误原因，而不只记录答案。',
    tags: ['方法', '复盘']
  },
  {
    id: 'builtin-doc-language',
    subject: 'xingce',
    kind: 'knowledge',
    title: '转折结构的阅读重点',
    summary: '关联词后的内容通常承担作者核心判断。',
    content:
      '# 转折结构\n\n遇到“虽然……但是……”“不是……而是……”等结构，先判断前后语义权重，再用后半部分校验选项。注意：重点不等于只看一个句子，还需核对指代范围。',
    tags: ['言语理解', '关联词']
  },
  {
    id: 'builtin-doc-pattern',
    subject: 'common',
    kind: 'pattern',
    title: '错因记录模板',
    summary: '把错误分成知识、审题、计算、策略与时间五类。',
    content:
      '# 错因记录模板\n\n- 知识缺口：概念或公式不知道。\n- 审题偏差：遗漏限定词或对象。\n- 计算失误：方法正确但运算出错。\n- 策略不当：选了过长路径。\n- 时间失控：应跳过却持续投入。',
    tags: ['错题', '规律']
  },
  {
    id: 'builtin-doc-shenlun',
    subject: 'shenlun',
    kind: 'method',
    title: '申论要点组织四步法',
    summary: '定位任务、提取关键词、合并同义项、按逻辑排序。',
    content:
      '# 申论要点组织四步法\n\n先圈定作答对象与任务，再从材料中提取主体、行为和结果。将同义表述合并，最后根据并列、因果或时间关系排序。每个要点尽量做到观点在前、说明在后。',
    tags: ['申论', '作答方法']
  }
]

/** 公共题库附件清单里有、但本地磁盘尚未落盘的图片（后台补齐还没到，可联网按需补取） */
export class MissingCatalogAssetError extends Error {
  constructor(readonly entry: AssetManifestEntry) {
    super('附件文件不存在')
    this.name = 'MissingCatalogAssetError'
  }
}

/** 公共题库配图缺失时的补取器：返回落盘后的图片绝对路径，无法补取时返回 undefined */
export type MissingCatalogAssetResolver = (context: {
  realRoot: string
  entry: AssetManifestEntry
}) => Promise<string | undefined>

export class VaultService {
  private watcher?: FSWatcher
  private watchedPath?: string
  private watchTimer?: ReturnType<typeof setTimeout>
  private watchDebounceMs = AUTO_REINDEX_DEBOUNCE_MS
  private ignoreWatchUntil = 0
  private manifestCache?: { root: string; mtimeMs: number; manifest: AssetManifest }
  private missingCatalogAssetResolver?: MissingCatalogAssetResolver
  /** 最近一次由磁盘变更触发的自动重索引结果，供设置页展示与诊断 */
  lastAutoIndex?: VaultIndexResult

  constructor(private readonly database: DatabaseService) {}

  clearManifestCache(): void {
    this.manifestCache = undefined
  }

  setMissingCatalogAssetResolver(resolver: MissingCatalogAssetResolver | undefined): void {
    this.missingCatalogAssetResolver = resolver
  }

  isCatalogVault(vault: VaultInfo | undefined): boolean {
    if (!vault || vault.isBuiltin) return false
    if (vault.readOnly) return true
    return Boolean(vault.path && existsSync(join(vault.path, ASSET_MANIFEST_FILE)))
  }

  /**
   * 监听活动知识库目录：Markdown 文件变动后防抖自动做一次增量重索引，
   * 用户在外部编辑器改题或导入脚本落盘后无需手动点「重新索引」。
   * 活动库未变时重复调用是空操作；递归监听不可用的平台静默降级为手动重索引。
   */
  startWatching(debounceMs = AUTO_REINDEX_DEBOUNCE_MS): void {
    const vault = this.database.getActiveVault()
    const target =
      vault && !vault.isBuiltin && !this.isCatalogVault(vault) && existsSync(vault.path)
        ? realpathSync(vault.path)
        : undefined
    this.watchDebounceMs = debounceMs
    if (this.watcher && this.watchedPath === target) return
    this.stopWatching()
    if (!target) return
    try {
      const watcher = watch(target, { recursive: true }, (_event, filename) => {
        if (Date.now() < this.ignoreWatchUntil) return
        const name = filename == null ? '' : String(filename)
        // 只关心 Markdown；filename 为空是目录级事件（部分平台），同样触发
        if (name && !name.toLowerCase().endsWith('.md')) return
        this.scheduleAutoReindex()
      })
      watcher.on('error', () => this.stopWatching())
      this.watcher = watcher
      this.watchedPath = target
    } catch {
      this.watcher = undefined
      this.watchedPath = undefined
    }
  }

  stopWatching(): void {
    if (this.watchTimer) clearTimeout(this.watchTimer)
    this.watchTimer = undefined
    this.watcher?.close()
    this.watcher = undefined
    this.watchedPath = undefined
  }

  private scheduleAutoReindex(): void {
    if (this.watchTimer) clearTimeout(this.watchTimer)
    this.watchTimer = setTimeout(() => {
      this.watchTimer = undefined
      if (!this.watcher) return
      try {
        this.lastAutoIndex = this.reindex()
        // 索引期间活动库可能被切换，重新对准监听目标
        this.startWatching(this.watchDebounceMs)
      } catch {
        // 写入进行中（半写文件、目录暂空）或退出关库时会失败，静默忽略
      }
    }, this.watchDebounceMs)
    this.watchTimer.unref?.()
  }

  ensureBuiltinVault(): VaultInfo {
    const active = this.database.getActiveVault()
    if (active) return active
    const vault: VaultInfo = {
      id: 'builtin-vault',
      name: '题舟入门题库',
      path: 'builtin://starter',
      connectedAt: timestamp(),
      lastIndexedAt: timestamp(),
      questionCount: BUILTIN_QUESTIONS.length,
      documentCount: BUILTIN_DOCUMENTS.length,
      warnings: ['当前使用内置自编示例。可在设置中连接自己的 Markdown 知识库。'],
      isBuiltin: true
    }
    this.database.replaceVaultContent(vault, BUILTIN_QUESTIONS, BUILTIN_DOCUMENTS)
    return vault
  }

  connect(directory: string): VaultIndexResult {
    const root = resolve(directory)
    if (!existsSync(root) || !statSync(root).isDirectory())
      throw new Error('所选路径不是可读取的目录')
    if (extname(root).toLowerCase() === '.akvault') {
      throw new Error(
        '本应用不读取第三方受许可保护的 .akvault 包。请选择你拥有权利的 Markdown 目录。'
      )
    }
    const realRoot = realpathSync(root)
    const vaultId = `vault-${hash(realRoot.toLowerCase()).slice(0, 20)}`
    // 解析版本落后的题库（旧版本索引过、或恢复了旧备份）本次不复用库中记录：全量重新解析一次，
    // 让地区按修正后的来源重新推导（replaceVaultContent 会重写地区发生变化的行）；成功后写入新版本，
    // 之后恢复 mtime+size / content_hash 增量复用
    const parseVersionKey = `question_parse_version:${vaultId}`
    const forceFullParse = this.isParseVersionStale(vaultId)
    const warnings: string[] = []
    const paths = this.walkMarkdown(realRoot, warnings)
    if (paths.length === 0) throw new Error('目录中没有找到 Markdown 文件')
    // 增量索引：优先用 mtime + size 零读盘跳过，其次用轻量 content_hash 复用，不加载全量大字段。
    // 知识文档表数量很少，始终重新解析。
    const previousByPath = new Map<
      string,
      {
        id: string
        filePath: string
        contentHash: string
        fileMtimeMs?: number
        fileSize?: number
      }
    >()
    const previousRows = this.database.listVaultQuestionIndexMeta(vaultId)
    if (!forceFullParse) {
      for (const meta of previousRows) {
        if (meta.filePath) previousByPath.set(meta.filePath, meta)
      }
    }
    const questions: Array<
      | Question
      | {
          id: string
          contentHash: string
          filePath: string
          fileMtimeMs: number
          fileSize: number
          _reused: true
        }
    > = []
    const documents: KnowledgeDocument[] = []
    const seenIds = new Set<string>()
    let skipped = 0
    let reused = 0
    for (const path of paths) {
      try {
        const cached = previousByPath.get(path)
        const fileStat = statSync(path)
        if (
          cached &&
          cached.fileMtimeMs !== undefined &&
          cached.fileSize !== undefined &&
          cached.fileMtimeMs === fileStat.mtimeMs &&
          cached.fileSize === fileStat.size
        ) {
          if (seenIds.has(cached.id)) {
            warnings.push(`${relative(realRoot, path)}：ID ${cached.id} 重复，已跳过`)
            skipped += 1
            continue
          }
          seenIds.add(cached.id)
          questions.push({
            id: cached.id,
            contentHash: cached.contentHash,
            filePath: cached.filePath,
            fileMtimeMs: fileStat.mtimeMs,
            fileSize: fileStat.size,
            _reused: true
          })
          reused += 1
          continue
        }
        const raw = readFileSync(path, 'utf8')
        const rawHash = hash(raw)
        if (cached && cached.contentHash === rawHash) {
          if (seenIds.has(cached.id)) {
            warnings.push(`${relative(realRoot, path)}：ID ${cached.id} 重复，已跳过`)
            skipped += 1
            continue
          }
          seenIds.add(cached.id)
          questions.push({
            id: cached.id,
            contentHash: rawHash,
            filePath: cached.filePath,
            fileMtimeMs: fileStat.mtimeMs,
            fileSize: fileStat.size,
            _reused: true
          })
          reused += 1
          continue
        }
        const parsed = this.parseFile(realRoot, path, raw)
        if (!parsed) {
          skipped += 1
          continue
        }
        parsed.id = `${vaultId}:${parsed.id}`
        if (seenIds.has(parsed.id)) {
          warnings.push(`${relative(realRoot, path)}：ID ${parsed.id} 重复，已跳过`)
          skipped += 1
          continue
        }
        seenIds.add(parsed.id)
        if ('stem' in parsed) {
          parsed.fileMtimeMs = fileStat.mtimeMs
          parsed.fileSize = fileStat.size
          questions.push(parsed)
        } else {
          documents.push(parsed)
        }
      } catch (error) {
        warnings.push(
          `${relative(realRoot, path)}：${error instanceof Error ? error.message : '解析失败'}`
        )
        skipped += 1
      }
    }
    if (questions.length === 0 && documents.length === 0)
      throw new Error('没有解析出题目或知识文档，请检查 Markdown frontmatter')
    const samePath = (left: string, right: string): boolean =>
      process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
    const existingVault = this.database
      .listVaults()
      .find((candidate) => samePath(candidate.path, realRoot))
    const connectedAt = existingVault?.connectedAt ?? timestamp()
    const vault: VaultInfo = {
      id: vaultId,
      name: basename(realRoot),
      path: realRoot,
      connectedAt,
      lastIndexedAt: timestamp(),
      questionCount: questions.length,
      documentCount: documents.length,
      warnings: warnings.slice(0, 100),
      isBuiltin: false
    }
    const changes = this.database.replaceVaultContent(vault, questions, documents)
    // 落库成功后才写入解析版本，保证每个题库只强制重新解析一次
    if (forceFullParse) this.database.setMeta(parseVersionKey, String(QUESTION_PARSE_VERSION))
    return { vault, ...changes, skipped, reused, warnings: vault.warnings }
  }

  /** 题库的解析版本是否落后于当前规则（从未记录视为 v1） */
  private isParseVersionStale(vaultId: string): boolean {
    const stored = Number(this.database.getMeta(`question_parse_version:${vaultId}`) ?? 0)
    return !(Number.isFinite(stored) && stored >= QUESTION_PARSE_VERSION)
  }

  /**
   * 活动库的解析版本落后时重新索引一次（见 QUESTION_PARSE_VERSION），在应用引导数据前调用：
   * 旧版本把绝对路径与题干文件名里的省份写成了地区，这类「形似规范名」的污染只能靠重新解析纠正。
   * 内置示例库与版本已对齐的题库为空操作；返回 undefined 表示未做任何事。
   */
  reindexIfParseVersionStale(): VaultIndexResult | undefined {
    const vault = this.database.getActiveVault()
    if (
      !vault ||
      vault.isBuiltin ||
      this.isCatalogVault(vault) ||
      !this.isParseVersionStale(vault.id)
    )
      return undefined
    return this.reindex()
  }

  /** 目标目录对应知识库的既有题目去重签名集合（目录未注册时为空集） */
  questionSignatures(directory: string): Set<string> {
    const root = realpathSync(resolve(directory))
    const vault = this.database
      .listVaults()
      .find((item) =>
        process.platform === 'win32'
          ? item.path.toLowerCase() === root.toLowerCase()
          : item.path === root
      )
    return new Set(vault ? this.database.listQuestionSignatures(vault.id) : [])
  }

  reindex(): VaultIndexResult {
    const vault = this.database.getActiveVault() ?? this.ensureBuiltinVault()
    if (vault.isBuiltin) {
      const changes = this.database.replaceVaultContent(
        { ...vault, lastIndexedAt: timestamp() },
        BUILTIN_QUESTIONS,
        BUILTIN_DOCUMENTS
      )
      return {
        vault: { ...vault, lastIndexedAt: timestamp() },
        ...changes,
        skipped: 0,
        warnings: vault.warnings
      }
    }
    if (this.isCatalogVault(vault)) {
      throw new Error(
        '当前为线上导入的公共真题库（无本地 Markdown 源文件），请在「设置 → 知识库」点击更新公共题库'
      )
    }
    return this.connect(vault.path)
  }

  /** 单题就地勘误写回源 Markdown 并增量重索引单题（保留原题 ID、选项配图与其他 frontmatter 元数据） */
  updateQuestion(input: QuestionUpdateInput): Question {
    const vault = this.database.getActiveVault()
    if (!vault || vault.isBuiltin)
      throw new Error('内置示例题库为只读，请先连接本地 Markdown 知识库后再勘误')
    if (this.isCatalogVault(vault))
      throw new Error(
        '线上公共真题库为只读，暂不支持就地修改源文件；如需自行编辑请连接本地 Markdown 目录'
      )
    const existing = this.database.getQuestion(input.id)
    if (!existing) throw new Error('题目不存在')
    if (!existing.filePath) throw new Error('该题目没有关联源 Markdown 文件，无法就地勘误')
    const rawTarget = resolve(existing.filePath)
    if (!existsSync(rawTarget)) throw new Error('源 Markdown 文件不存在，可能已被外部移动或删除')
    if (lstatSync(rawTarget).isSymbolicLink()) throw new Error('拒绝写入符号链接文件')
    const realRoot = realpathSync(vault.path)
    const realFile = realpathSync(rawTarget)
    if (!isWithin(realRoot, realFile) || extname(realFile).toLowerCase() !== '.md')
      throw new Error('源文件路径不在当前知识库目录内')

    const stem = input.stem.trim()
    const category = input.category.trim()
    const explanation = input.explanation.trim()
    const material = input.material?.trim() || ''
    if (!stem) throw new Error('题干不能为空')
    if (!category) throw new Error('模块分类不能为空')
    const difficulty = Math.max(
      1,
      Math.min(5, Math.round(Number(input.difficulty) || 2))
    ) as Difficulty
    const imageByKey = new Map(existing.options.map((opt) => [opt.key.toUpperCase(), opt.image]))
    const options: QuestionOption[] = input.options
      .map((opt, idx) => {
        const key = normalizeText(opt.key).toUpperCase() || String.fromCharCode(65 + idx)
        const text = opt.text.trim()
        const image = opt.image?.trim() || imageByKey.get(key)
        return { key, text, ...(image ? { image } : {}) }
      })
      .filter((opt) => Boolean(opt.text || opt.image))
    const rawAnswers = input.answer.map((item) => item.trim()).filter(Boolean)
    const answer =
      existing.type === 'essay'
        ? [...new Set(rawAnswers)]
        : [...new Set(rawAnswers.map((item) => item.toUpperCase()))]
    if (existing.type !== 'essay') {
      if (answer.length === 0) {
        throw new Error('参考答案不能为空')
      }
      if (existing.options.length > 0 && options.length === 0) {
        throw new Error('客观题至少需要保留一个有效选项')
      }
      if (options.length > 0) {
        const validKeys = new Set(options.map((opt) => opt.key))
        if (answer.some((key) => !validKeys.has(key))) {
          throw new Error('参考答案必须在现有选项范围内')
        }
      }
    }

    const originalRaw = readFileSync(realFile, 'utf8')
    const originalParsed = matter(originalRaw)
    const nextData: Record<string, unknown> = {
      ...(originalParsed.data as Record<string, unknown>)
    }
    const aliases = asStringArray(nextData.aliases || nextData.alias)
    const existingRawId = existing.id.startsWith(`${vault.id}:`)
      ? existing.id.slice(vault.id.length + 1)
      : existing.id
    // 原文件未写显式 id 时把当前 ID 固化写回 frontmatter，避免修改题干后重算哈希导致错题/笔记关联断开
    if (!normalizeText(nextData.id || nextData.uid || aliases[0])) {
      nextData.id = existingRawId
    }
    if (existing.type === 'single' && answer.length > 1) {
      nextData.questionType = 'multiple'
      delete nextData.type
    } else if (existing.type === 'multiple' && answer.length === 1) {
      nextData.questionType = 'single'
      delete nextData.type
    } else if (!normalizeText(nextData.questionType || nextData.type)) {
      nextData.questionType = existing.type
    }
    delete nextData.question
    delete nextData.answers
    delete nextData.correct
    delete nextData.analysis
    delete nextData.passage

    nextData.category = category
    nextData.difficulty = difficulty
    nextData.stem = stem
    nextData.options = options
    nextData.answer = answer
    nextData.explanation = explanation || existing.explanation
    const aliasTagSet = new Set(aliases.map((alias) => `alias:${alias}`))
    nextData.tags = [
      ...new Set(
        input.tags.map((tag) => tag.trim()).filter((tag) => Boolean(tag) && !aliasTagSet.has(tag))
      )
    ]
    if (material) nextData.material = material
    else delete nextData.material

    const bodySections: string[] = []
    if (material) {
      bodySections.push('## 材料', '', material, '')
    }
    bodySections.push('# 题目', '', stem, '')
    if (options.length) {
      bodySections.push(
        '## 选项',
        '',
        ...options.map((opt) =>
          opt.image
            ? `${opt.key}. ${opt.text ? `${opt.text} ` : ''}![](${opt.image})`
            : `${opt.key}. ${opt.text}`
        ),
        ''
      )
    }
    if (answer.length) {
      bodySections.push('## 答案', '', answer.join('、'), '')
    }
    bodySections.push('## 解析', '', explanation || existing.explanation)
    const customSections = extractCustomMarkdownSections(originalParsed.content)
    if (customSections) {
      bodySections.push('', customSections)
    }

    const nextContent = serializeFrontmatter(nextData, bodySections.join('\n'))
    const reparsed = this.parseFile(realRoot, realFile, nextContent)
    if (!reparsed || !('stem' in reparsed)) {
      throw new Error('勘误后的文件未能重新解析为题目，请检查格式')
    }
    this.ignoreWatchUntil = Date.now() + 4000
    atomicWriteFile(realFile, nextContent)
    const fileStat = statSync(realFile)
    reparsed.id = existing.id
    reparsed.fileMtimeMs = fileStat.mtimeMs
    reparsed.fileSize = fileStat.size
    this.database.upsertSingleQuestion(vault.id, reparsed)
    return reparsed
  }

  readAssetDataUrl(sourceFilePath: string, assetPath: string): string {
    const vault = this.database.getActiveVault()
    // 内置托管库在磁盘上同样有真实目录（结构解析的图片附件随发布写入），
    // 与外部库一致走路径包含校验，不再按 isBuiltin 一票拒绝
    if (!vault) throw new Error('当前没有激活的知识库')
    const root = realpathSync(vault.path)
    if (this.isCatalogVault(vault)) {
      return this.readCatalogAssetDataUrl(root, sourceFilePath, assetPath)
    }
    const source = realpathSync(resolve(sourceFilePath))
    if (!isWithin(root, source)) throw new Error('附件来源文档不属于当前知识库')
    let decoded: string
    try {
      decoded = decodeURIComponent(assetPath.split(/[?#]/, 1)[0] ?? '')
    } catch {
      throw new Error('附件路径编码无效')
    }
    if (!decoded || /^[a-z][a-z0-9+.-]*:/i.test(decoded))
      throw new Error('只允许读取知识库内的相对附件')
    const candidate = resolve(dirname(source), decoded)
    if (!existsSync(candidate) || !statSync(candidate).isFile()) throw new Error('附件文件不存在')
    const file = realpathSync(candidate)
    if (!isWithin(root, file)) throw new Error('附件路径超出当前知识库')
    const mime =
      {
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.jfif': 'image/jpeg',
        '.gif': 'image/gif',
        '.webp': 'image/webp'
      }[extname(file).toLowerCase()] ?? ''
    if (!mime) throw new Error('附件类型不在图片白名单中')
    const size = statSync(file).size
    if (size > 15 * 1024 * 1024) throw new Error('单个图片附件不能超过 15 MB')
    return `data:${mime};base64,${readFileSync(file).toString('base64')}`
  }

  /**
   * 同步读取失败且原因仅是「公共题库配图尚未落盘」时，交给补取器联网按需取这一张图片，
   * 落盘后按原有白名单与路径规则重新读取；其余错误原样抛出。
   */
  async readAssetDataUrlAsync(sourceFilePath: string, assetPath: string): Promise<string> {
    try {
      return this.readAssetDataUrl(sourceFilePath, assetPath)
    } catch (error) {
      if (!(error instanceof MissingCatalogAssetError) || !this.missingCatalogAssetResolver) {
        throw error
      }
      const vault = this.database.getActiveVault()
      if (!vault) throw error
      const resolved = await this.missingCatalogAssetResolver({
        realRoot: realpathSync(vault.path),
        entry: error.entry
      })
      if (!resolved) throw error
      return this.readAssetDataUrl(sourceFilePath, assetPath)
    }
  }

  private readCatalogAssetDataUrl(
    realRoot: string,
    sourceFilePath: string,
    assetPath: string
  ): string {
    const manifestPath = resolve(realRoot, ASSET_MANIFEST_FILE)
    if (!existsSync(manifestPath) || lstatSync(manifestPath).isSymbolicLink()) {
      throw new Error('公共题库缺少附件清单，请重新导入公共题库')
    }
    const manifestStat = statSync(manifestPath)
    if (
      !this.manifestCache ||
      this.manifestCache.root !== realRoot ||
      this.manifestCache.mtimeMs !== manifestStat.mtimeMs
    ) {
      const parsed: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'))
      if (!isAssetManifest(parsed)) {
        throw new Error('公共题库附件清单格式异常，请重新导入公共题库')
      }
      this.manifestCache = { root: realRoot, mtimeMs: manifestStat.mtimeMs, manifest: parsed }
    }
    const key = resolveVaultAssetPath(sourceFilePath, assetPath)
    const entry = Object.hasOwn(this.manifestCache.manifest.assets, key)
      ? this.manifestCache.manifest.assets[key]
      : undefined
    if (!entry || !isSafeManifestFile(entry.file)) {
      throw new Error('附件文件不存在')
    }
    const assetsDir = resolve(realRoot, ASSETS_DIR_NAME)
    if (!existsSync(assetsDir) || lstatSync(assetsDir).isSymbolicLink()) {
      throw new Error('公共题库缺少附件目录')
    }
    const realAssetsRoot = realpathSync(assetsDir)
    const candidate = resolve(realAssetsRoot, ...entry.file.split('/'))
    if (!existsSync(candidate) || lstatSync(candidate).isSymbolicLink()) {
      throw new MissingCatalogAssetError(entry)
    }
    const realFile = realpathSync(candidate)
    if (!isWithin(realAssetsRoot, realFile) || !statSync(realFile).isFile()) {
      throw new Error('附件路径超出当前知识库')
    }
    const mime = imageMimeFor(extname(realFile))
    if (!mime) throw new Error('附件类型不在图片白名单中')
    if (statSync(realFile).size > MAX_ASSET_BYTES) {
      throw new Error('单个图片附件不能超过 15 MB')
    }
    return `data:${mime};base64,${readFileSync(realFile).toString('base64')}`
  }

  private walkMarkdown(root: string, warnings: string[]): string[] {
    const results: string[] = []
    const visit = (directory: string, depth: number): void => {
      if (depth > MAX_WALK_DEPTH) {
        warnings.push(`${relative(root, directory)}：目录嵌套超过 ${MAX_WALK_DEPTH} 层，已跳过`)
        return
      }
      let entries
      try {
        entries = readdirSync(directory, { withFileTypes: true })
      } catch (err) {
        warnings.push(
          `${relative(root, directory) || '.'}：目录无法读取，已跳过（${err instanceof Error ? err.message : String(err)}）`
        )
        return
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue
        const fullPath = resolve(directory, entry.name)
        if (!isWithin(root, fullPath)) continue
        if (entry.isDirectory()) {
          if (!IGNORED_DIRECTORIES.has(entry.name)) visit(fullPath, depth + 1)
          continue
        }
        if (!entry.isFile() || extname(entry.name).toLowerCase() !== '.md') continue
        let size: number
        try {
          size = lstatSync(fullPath).size
        } catch {
          warnings.push(`${relative(root, fullPath)}：文件元数据不可读，已跳过`)
          continue
        }
        if (size > MAX_FILE_BYTES) {
          warnings.push(`${relative(root, fullPath)}：文件超过 5 MB，已跳过`)
          continue
        }
        results.push(fullPath)
      }
    }
    visit(root, 0)
    return results
  }

  private parseFile(
    root: string,
    filePath: string,
    raw: string = readFileSync(filePath, 'utf8')
  ): Question | KnowledgeDocument | undefined {
    const parsed = matter(raw)
    const data = parsed.data as Record<string, unknown>
    const relativePath = relative(root, filePath).replace(/\\/g, '/')
    const declaredKind = normalizeText(data.kind || data.type || data.contentType).toLowerCase()
    const isExplicitDocument = [
      'knowledge',
      'method',
      'pattern',
      'document',
      '知识',
      '方法',
      '规律'
    ].includes(declaredKind)
    const options = isExplicitDocument ? [] : parseOptions(data.options, parsed.content)
    const hasQuestionSignals =
      !isExplicitDocument &&
      Boolean(
        data.answer ||
        data.answers ||
        data.correct ||
        data.stem ||
        options.length ||
        declaredKind.includes('question') ||
        declaredKind === '题目'
      )
    const title = normalizeText(data.title) || firstTitle(parsed.content, basename(filePath, '.md'))
    if (!hasQuestionSignals) {
      const kind: KnowledgeDocument['kind'] =
        declaredKind.includes('pattern') || declaredKind.includes('规律')
          ? 'pattern'
          : declaredKind.includes('method') || declaredKind.includes('方法')
            ? 'method'
            : 'knowledge'
      const subject = parseSubject(data.subject, relativePath)
      const documentId =
        normalizeText(data.id || data.uid) ||
        `doc-${hash(`${title}\n${parsed.content.slice(0, 800)}`).slice(0, 24)}`
      return {
        id: documentId,
        subject,
        kind,
        title,
        summary:
          normalizeText(data.summary) ||
          parsed.content
            .replace(/[#>*_`\[\]]/g, '')
            .trim()
            .slice(0, 140),
        content: parsed.content.trim(),
        tags: asStringArray(data.tags),
        filePath
      }
    }
    const stem =
      normalizeText(data.stem || data.question) ||
      section(parsed.content, ['题目', '问题']) ||
      bodyBeforeSections(parsed.content)
    if (!stem) throw new Error('缺少题干')
    const questionType = parseQuestionType(data.questionType || data.type, options)
    const answer = asStringArray(
      data.answer || data.answers || data.correct || section(parsed.content, ['答案', '参考答案'])
    ).map((value) => {
      const cleaned = value.replace(/^答案[:：]?\s*/i, '').trim()
      return questionType === 'essay' ? cleaned : cleaned.toUpperCase()
    })
    // 主观题允许无参考答案入库：练习走「申论作答」页的 AI 批改兜底
    if (answer.length === 0 && questionType !== 'essay') throw new Error('缺少答案')
    const explanation =
      normalizeText(data.explanation || data.analysis) ||
      section(parsed.content, ['解析', '答案解析', '参考解析']) ||
      (questionType === 'essay'
        ? '暂无参考答案；可在「申论作答」页配合 AI 批改练习。'
        : '该题暂未提供解析。')
    const subjectRaw = parseSubject(data.subject, relativePath)
    const subject: Subject =
      subjectRaw === 'common' ? (questionType === 'essay' ? 'shenlun' : 'xingce') : subjectRaw
    const category =
      normalizeText(data.category || data.topic || data.module) ||
      (subject === 'shenlun' ? '申论综合' : '未分类')
    const difficultyNumber = Number(data.difficulty ?? 2)
    const difficulty = Math.max(
      1,
      Math.min(5, Number.isFinite(difficultyNumber) ? Math.round(difficultyNumber) : 2)
    ) as Difficulty
    const rawRegion = normalizeText(data.region || data.area || data.province)
    const paper = normalizeText(data.paper || data.paperName || data.exam)
    const source = normalizeText(data.source)
    const sourceFile = normalizeText(data.sourceFile)
    const papers = Array.isArray(data.papers)
      ? data.papers.flatMap((item: unknown) => {
          if (!item || typeof item !== 'object') return []
          const record = item as Record<string, unknown>
          const paperName = normalizeText(record.paper || record.title)
          const order = Number(record.order)
          return paperName && Number.isFinite(order)
            ? [{ paper: paperName, order: Math.max(1, Math.round(order)) }]
            : []
        })
      : undefined
    const region =
      (rawRegion ? normalizeRegionName(rawRegion) : '') ||
      extractRegionFromText(
        paper,
        ...(papers?.map((item) => item.paper) ?? []),
        sourceFile,
        source,
        // 只看题库内目录段：题干文件名与绝对路径里的用户目录/安装目录名不可信
        relativeDirectoryInVault(root, filePath)
      ) ||
      ''
    const year = data.year && Number.isFinite(Number(data.year)) ? Number(data.year) : undefined
    const stableSignature = `${subject}\n${category}\n${stem}\n${JSON.stringify(options)}\n${source}\n${year ?? ''}\n${rawRegion}\n${paper}`
    const aliases = asStringArray(data.aliases || data.alias)
    const explicitId = normalizeText(data.id || data.uid || aliases[0])
    return {
      id: explicitId || `q-${hash(stableSignature).slice(0, 24)}`,
      subject,
      category,
      type: questionType,
      stem,
      options,
      answer,
      explanation,
      difficulty,
      source: normalizeText(data.source) || '用户知识库',
      year,
      region: region || undefined,
      paper: paper || undefined,
      material:
        normalizeText(data.material || data.passage) ||
        section(parsed.content, ['材料', '给定资料']) ||
        undefined,
      groupId: normalizeText(data.groupId) || undefined,
      groupOrder: Number.isFinite(Number(data.groupOrder)) ? Number(data.groupOrder) : undefined,
      contentVersion: normalizeText(data.contentVersion || data.version) || hash(raw).slice(0, 16),
      tags: [
        ...new Set([...asStringArray(data.tags), ...aliases.map((alias) => `alias:${alias}`)])
      ],
      filePath,
      contentHash: hash(raw),
      papers
    }
  }
}
