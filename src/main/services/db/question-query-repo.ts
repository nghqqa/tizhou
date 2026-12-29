import type { DatabaseSync } from 'node:sqlite'
import type {
  KnowledgeDocument,
  Question,
  QuestionFacets,
  QuestionLibraryItem,
  QuestionSummary,
  QuestionUserMeta
} from '../../../shared/contracts'
import {
  UNLABELED_REGION_FILTER,
  expandRegionAliases,
  normalizeRegionName
} from '../../../shared/region'
import { inspectShenlunMaterialQuality } from '../../../shared/shenlun'
import {
  XINGCE_MODULE_ORDER,
  expandCategoryFilter,
  isWholeXingceModule,
  normalizeXingceModule
} from '../../../shared/study-constants'
import { sha256Hex } from '../../utils/common'
import {
  isOrphanReasoningGroupParts,
  isReasoningCategory,
  normalizeMaterialForGroup
} from '../question-pool-rules'
import {
  DOCUMENT_SEARCH_COLUMNS,
  LIBRARY_SEARCH_COLUMNS,
  type PoolDerivedCache,
  type QuestionListFilter,
  type QuestionPoolMeta,
  type QuestionPoolRef,
  type Row,
  type ShenlunQualityEntry,
  type SqlValue,
  type VaultQueryCaches,
  appendKeywordFilter,
  buildQuestionFilter,
  mapDocument,
  mapQuestion,
  numberValue,
  parseJson,
  runInTransaction
} from './mappers'
import {
  catalogFacetsCache,
  catalogPoolDerivedCache,
  catalogShenlunQualityCache
} from './vault-caches'

function getShenlunQualityMap(
  db: DatabaseSync,
  caches: VaultQueryCaches
): Map<string, ShenlunQualityEntry> {
  const shared = catalogShenlunQualityCache.get(db)
  if (shared) return shared
  if (caches.shenlunQuality) return caches.shenlunQuality
  const map = new Map<string, ShenlunQualityEntry>()
  const rows = db
    .prepare(
      `SELECT q.id, q.material, q.explanation
       FROM questions q
       JOIN vault_registry v ON v.id = q.vault_id
       WHERE v.active = 1 AND q.subject = 'shenlun'`
    )
    .all() as Row[]
  for (const row of rows) {
    const report = inspectShenlunMaterialQuality(row.material ? String(row.material) : '', {
      explanation: row.explanation ? String(row.explanation) : ''
    })
    map.set(String(row.id), {
      materialQuality: report.level,
      materialIssues: report.issues,
      hasReferenceAnswer: report.hasReferenceAnswer
    })
  }
  catalogShenlunQualityCache.set(db, map)
  caches.shenlunQuality = map
  return map
}

export function listQuestionSummaries(
  db: DatabaseSync,
  caches: VaultQueryCaches,
  filter: QuestionListFilter = {}
): QuestionSummary[] {
  const { where, values } = buildQuestionFilter(filter)
  const rawLimit = Number.isFinite(filter.limit) ? Number(filter.limit) : 500
  const limit = Math.max(1, Math.min(5000, Math.round(rawLimit)))
  const rows = db
    .prepare(
      `SELECT q.id, q.subject, q.category, q.type, q.difficulty, q.source,
              q.year, q.region, q.paper, substr(q.stem, 1, 160) AS stem_preview
       FROM questions q JOIN vault_registry v ON v.id = q.vault_id
       WHERE ${where.join(' AND ')} ORDER BY q.year DESC, q.category, q.id LIMIT ?`
    )
    .all(...values, limit) as Row[]
  const qualityMap =
    filter.subject === 'shenlun' || rows.some((row) => String(row.subject) === 'shenlun')
      ? getShenlunQualityMap(db, caches)
      : null
  return rows.map((row) => {
    const id = String(row.id)
    const quality = qualityMap?.get(id)
    return {
      id,
      subject: String(row.subject) as Question['subject'],
      category: String(row.category),
      type: String(row.type) as Question['type'],
      difficulty: numberValue(row.difficulty) as Question['difficulty'],
      source: String(row.source),
      year: row.year === null || row.year === undefined ? undefined : numberValue(row.year),
      region: row.region ? String(row.region) : undefined,
      paper: row.paper ? String(row.paper) : undefined,
      stemPreview: String(row.stem_preview ?? ''),
      ...(quality
        ? {
            materialQuality: quality.materialQuality,
            materialIssues: quality.materialIssues,
            hasReferenceAnswer: quality.hasReferenceAnswer
          }
        : {})
    }
  })
}

export function listQuestions(db: DatabaseSync, filter: QuestionListFilter = {}): Question[] {
  const { where, values } = buildQuestionFilter(filter)
  const rawLimit = Number.isFinite(filter.limit) ? Number(filter.limit) : 500
  const limit = Math.max(1, Math.min(5000, Math.round(rawLimit)))
  const rows = db
    .prepare(
      `SELECT q.* FROM questions q JOIN vault_registry v ON v.id = q.vault_id
      WHERE ${where.join(' AND ')} ORDER BY q.year DESC, q.category, q.id LIMIT ?`
    )
    .all(...values, limit) as Row[]
  return rows.map((row) => mapQuestion(row))
}

function getPoolDerivedCache(
  queryDb: DatabaseSync,
  caches: VaultQueryCaches,
  sharedCatalogDb?: DatabaseSync
): PoolDerivedCache {
  const sharedMode = Boolean(sharedCatalogDb && sharedCatalogDb !== queryDb)
  if (sharedMode && sharedCatalogDb) {
    const cachedShared = catalogPoolDerivedCache.get(sharedCatalogDb)
    if (cachedShared) return cachedShared
  } else if (caches.poolDerived) {
    return caches.poolDerived
  }

  const scanDb = sharedCatalogDb ?? queryDb
  const materialHashes = new Map<string, string>()
  const orphanReasoningIds = new Set<string>()
  // 用 iterate 逐行流式扫描：只保留 <2 MB 的材料哈希与孤题 ID，不在堆里滞留整库正文字符串
  const stmt = scanDb.prepare(
    `SELECT q.id, q.subject, q.category, q.group_id, q.material,
            CASE WHEN q.subject = 'xingce' AND (q.material IS NULL OR trim(q.material) = '') THEN q.stem ELSE NULL END AS orphan_stem,
            CASE WHEN q.subject = 'xingce' AND (q.material IS NULL OR trim(q.material) = '') THEN q.explanation ELSE NULL END AS orphan_expl
     FROM questions q
     JOIN vault_registry v ON v.id = q.vault_id
     WHERE v.active = 1`
  )
  for (const row of stmt.iterate() as IterableIterator<Row>) {
    const id = String(row.id)
    const normMat = row.material ? normalizeMaterialForGroup(String(row.material)) : ''
    if (normMat) {
      materialHashes.set(id, sha256Hex(normMat))
      continue
    }
    const subject = String(row.subject)
    const category = String(row.category)
    if (
      subject === 'xingce' &&
      isReasoningCategory(category) &&
      isOrphanReasoningGroupParts({
        subject,
        category,
        hasMaterial: false,
        groupId: row.group_id ? String(row.group_id) : undefined,
        stem: row.orphan_stem ? String(row.orphan_stem) : undefined,
        explanation: row.orphan_expl ? String(row.orphan_expl) : undefined
      })
    ) {
      orphanReasoningIds.add(id)
    }
  }
  const derived: PoolDerivedCache = { materialHashes, orphanReasoningIds }
  if (sharedMode && sharedCatalogDb) catalogPoolDerivedCache.set(sharedCatalogDb, derived)
  else caches.poolDerived = derived
  return derived
}

export function listQuestionPoolMeta(
  queryDb: DatabaseSync,
  caches: VaultQueryCaches,
  sharedCatalogDb: DatabaseSync | undefined,
  filter: QuestionListFilter = {},
  options: { includeTags?: boolean } = {}
): QuestionPoolMeta[] {
  const derived = getPoolDerivedCache(queryDb, caches, sharedCatalogDb)
  const { where, values } = buildQuestionFilter(filter)
  const includeTags = Boolean(options.includeTags)
  const hasExplicitLimit = typeof filter.limit === 'number' && Number.isFinite(filter.limit)
  const sql =
    `SELECT q.id, q.subject, q.category, q.group_id, q.group_order, ` +
    `CASE WHEN q.group_id IS NULL THEN q.paper ELSE NULL END AS paper, ` +
    `CASE WHEN q.group_id IS NULL THEN q.source ELSE NULL END AS source, ` +
    `CASE WHEN q.group_order IS NULL AND q.papers_json IS NOT NULL THEN q.papers_json ELSE NULL END AS papers_json` +
    (includeTags ? ', q.tags_json' : '') +
    ` FROM questions q JOIN vault_registry v ON v.id = q.vault_id ` +
    `WHERE ${where.join(' AND ')} ORDER BY q.year DESC, q.category, q.id` +
    (hasExplicitLimit ? ' LIMIT ?' : '')
  const queryValues = hasExplicitLimit
    ? [...values, Math.max(1, Math.round(filter.limit!))]
    : values
  const result: QuestionPoolMeta[] = []
  for (const row of queryDb.prepare(sql).iterate(...queryValues) as IterableIterator<Row>) {
    const id = String(row.id)
    const materialHash = derived.materialHashes.get(id) ?? ''
    const hasMaterial = materialHash.length > 0
    const groupId = row.group_id ? String(row.group_id) : undefined
    const groupOrder =
      row.group_order === null || row.group_order === undefined
        ? undefined
        : numberValue(row.group_order)
    const needMatSource = hasMaterial && !groupId
    const needPapersOrder = (hasMaterial || Boolean(groupId)) && groupOrder === undefined
    result.push({
      id,
      subject: String(row.subject) as Question['subject'],
      category: String(row.category),
      ...(needMatSource && row.paper ? { paper: String(row.paper) } : {}),
      source: needMatSource && row.source ? String(row.source) : '',
      ...(needPapersOrder && row.papers_json
        ? { papers: parseJson<Question['papers']>(row.papers_json, undefined) }
        : {}),
      ...(groupId ? { groupId } : {}),
      ...(groupOrder !== undefined ? { groupOrder } : {}),
      tags: includeTags ? parseJson<string[]>(row.tags_json, []) : [],
      hasMaterial,
      materialHash,
      isOrphanReasoning: derived.orphanReasoningIds.has(id)
    })
  }
  return result
}

export function listQuestionPoolRefs(
  db: DatabaseSync,
  filter: QuestionListFilter = {}
): QuestionPoolRef[] {
  const { where, values } = buildQuestionFilter(filter)
  const hasExplicitLimit = typeof filter.limit === 'number' && Number.isFinite(filter.limit)
  const sql =
    `SELECT q.id, q.group_id, q.group_order FROM questions q JOIN vault_registry v ON v.id = q.vault_id ` +
    `WHERE ${where.join(' AND ')} ORDER BY q.year DESC, q.category, q.id` +
    (hasExplicitLimit ? ' LIMIT ?' : '')
  const queryValues = hasExplicitLimit
    ? [...values, Math.max(1, Math.round(filter.limit!))]
    : values
  const refs: QuestionPoolRef[] = []
  for (const row of db.prepare(sql).iterate(...queryValues) as IterableIterator<Row>) {
    const ref: QuestionPoolRef = { id: String(row.id) }
    if (row.group_id) ref.groupId = String(row.group_id)
    if (row.group_order !== null && row.group_order !== undefined) {
      ref.groupOrder = numberValue(row.group_order)
    }
    refs.push(ref)
  }
  return refs
}

export function listQuestionsForPool(
  db: DatabaseSync,
  filter: QuestionListFilter = {}
): Question[] {
  const { where, values } = buildQuestionFilter(filter)
  const hasExplicitLimit = typeof filter.limit === 'number' && Number.isFinite(filter.limit)
  const sql =
    `SELECT q.* FROM questions q JOIN vault_registry v ON v.id = q.vault_id ` +
    `WHERE ${where.join(' AND ')} ORDER BY q.year DESC, q.category, q.id` +
    (hasExplicitLimit ? ' LIMIT ?' : '')
  const queryValues = hasExplicitLimit
    ? [...values, Math.max(1, Math.round(filter.limit!))]
    : values
  const rows = db.prepare(sql).all(...queryValues) as Row[]
  return rows.map((row) => mapQuestion(row))
}

export function listQuestionsByPaper(db: DatabaseSync, paper: string): Question[] {
  const rows = db
    .prepare(
      `SELECT q.*, json_extract(ref.value, '$.order') AS paper_order
      FROM questions q
      JOIN vault_registry v ON v.id = q.vault_id AND v.active = 1
      JOIN json_each(CASE WHEN json_valid(q.papers_json) AND json_type(q.papers_json) = 'array' THEN q.papers_json ELSE '[]' END) ref
        ON json_extract(ref.value, '$.paper') = ?
      WHERE q.subject = 'xingce'
      ORDER BY paper_order, q.id`
    )
    .all(paper) as Row[]
  return rows.map((row) => mapQuestion(row))
}

export function getQuestion(db: DatabaseSync, id: string): Question | undefined {
  const row = db.prepare('SELECT * FROM questions WHERE id = ?').get(id) as Row | undefined
  return row ? mapQuestion(row) : undefined
}

export function listCategories(
  db: DatabaseSync,
  filterOrSubject?: string | Omit<QuestionListFilter, 'category' | 'categories' | 'limit'>
): Array<{ name: string; count: number }> {
  const rawFilter: QuestionListFilter =
    typeof filterOrSubject === 'string'
      ? { subject: filterOrSubject }
      : filterOrSubject
        ? { ...filterOrSubject, category: undefined, categories: undefined, limit: undefined }
        : {}
  const { where, values } = buildQuestionFilter(rawFilter)
  const rows = db
    .prepare(
      `SELECT q.category, COUNT(*) AS count FROM questions q JOIN vault_registry v ON v.id=q.vault_id
      WHERE ${where.join(' AND ')} GROUP BY q.category ORDER BY count DESC`
    )
    .all(...values) as Row[]
  return rows.map((row) => ({ name: String(row.category), count: numberValue(row.count) }))
}

export function listQuestionLibrary(
  db: DatabaseSync,
  params: {
    tab: 'wrong' | 'favorite' | 'notes'
    category?: string
    categories?: string[]
    wrongCause?: string
    query?: string
    minWrongCount?: number
    limit?: number
  }
): QuestionLibraryItem[] {
  if (params.tab !== 'wrong' && params.tab !== 'favorite' && params.tab !== 'notes') {
    throw new Error('不支持的题单类型')
  }
  const where = ['v.active = 1']
  const values: SqlValue[] = []
  let joinSql = ''
  let orderSql = ''
  if (params.tab === 'wrong') {
    joinSql = `
      JOIN wrong_questions w ON w.question_id = q.id AND w.mastered = 0
      LEFT JOIN review_tasks rt ON rt.question_id = q.id
      LEFT JOIN favorites f ON f.question_id = q.id
      LEFT JOIN user_notes n ON n.question_id = q.id`
    orderSql = 'w.last_attempt_at DESC, w.wrong_count DESC'
    if (params.wrongCause?.trim()) {
      if (params.wrongCause.trim() === '未标注') {
        where.push("(w.last_wrong_cause IS NULL OR trim(w.last_wrong_cause) = '')")
      } else {
        where.push('w.last_wrong_cause = ?')
        values.push(params.wrongCause.trim())
      }
    }
    if (params.minWrongCount && params.minWrongCount > 0) {
      where.push('w.wrong_count >= ?')
      values.push(Math.round(params.minWrongCount))
    }
  } else if (params.tab === 'favorite') {
    joinSql = `
      JOIN favorites f ON f.question_id = q.id
      LEFT JOIN wrong_questions w ON w.question_id = q.id
      LEFT JOIN review_tasks rt ON rt.question_id = q.id
      LEFT JOIN user_notes n ON n.question_id = q.id`
    orderSql = 'f.created_at DESC'
  } else {
    joinSql = `
      JOIN user_notes n ON n.question_id = q.id AND trim(n.content) != ''
      LEFT JOIN wrong_questions w ON w.question_id = q.id
      LEFT JOIN review_tasks rt ON rt.question_id = q.id
      LEFT JOIN favorites f ON f.question_id = q.id`
    orderSql = 'n.updated_at DESC'
  }
  let categories = [
    ...new Set((params.categories ?? []).map((item) => item.trim()).filter(Boolean))
  ]
  if (categories.length === 0 && params.category?.trim() && isWholeXingceModule(params.category)) {
    const expanded = expandCategoryFilter(
      params.category.trim(),
      listCategories(db, {}).map((item) => item.name)
    )
    if (expanded.categories?.length) categories = expanded.categories
  }
  if (categories.length > 0) {
    where.push(`q.category IN (${categories.map(() => '?').join(',')})`)
    values.push(...categories)
  } else if (params.category?.trim()) {
    where.push('q.category = ?')
    values.push(params.category.trim())
  }
  appendKeywordFilter(where, values, params.query, LIBRARY_SEARCH_COLUMNS)
  const rawLimit = Number.isFinite(params.limit) ? Number(params.limit) : 200
  const limit = Math.max(1, Math.min(500, Math.round(rawLimit)))
  const rows = db
    .prepare(
      `SELECT q.*,
        COALESCE(w.wrong_count, 0) AS wrong_count,
        COALESCE(w.correct_streak, 0) AS correct_streak,
        w.last_wrong_cause AS last_wrong_cause,
        w.last_attempt_at AS last_attempt_at,
        rt.due_at AS due_at,
        CASE WHEN f.question_id IS NOT NULL THEN 1 ELSE 0 END AS is_favorite,
        COALESCE(n.content, '') AS note_content,
        n.updated_at AS note_updated_at
      FROM questions q
      JOIN vault_registry v ON v.id = q.vault_id
      ${joinSql}
      WHERE ${where.join(' AND ')}
      ORDER BY ${orderSql}
      LIMIT ?`
    )
    .all(...values, limit) as Row[]
  return rows.map((row) => ({
    question: mapQuestion(row),
    wrongCount: numberValue(row.wrong_count),
    correctStreak: numberValue(row.correct_streak),
    lastWrongCause: row.last_wrong_cause ? String(row.last_wrong_cause) : undefined,
    lastAttemptAt: row.last_attempt_at ? String(row.last_attempt_at) : undefined,
    dueAt: row.due_at ? String(row.due_at) : undefined,
    favorite: Boolean(row.is_favorite),
    note: String(row.note_content ?? ''),
    noteUpdatedAt: row.note_updated_at ? String(row.note_updated_at) : undefined
  }))
}

export function getQuestionsByIds(db: DatabaseSync, ids: string[]): Question[] {
  const uniqueIds = [...new Set(ids.map((id) => id.trim()).filter(Boolean))].slice(0, 500)
  if (!uniqueIds.length) return []
  const byId = new Map<string, Question>()
  for (let offset = 0; offset < uniqueIds.length; offset += 200) {
    const chunk = uniqueIds.slice(offset, offset + 200)
    const placeholders = chunk.map(() => '?').join(',')
    const rows = db
      .prepare(`SELECT * FROM questions WHERE id IN (${placeholders})`)
      .all(...chunk) as Row[]
    for (const row of rows) byId.set(String(row.id), mapQuestion(row))
  }
  return uniqueIds.map((id) => byId.get(id)).filter((item): item is Question => Boolean(item))
}

export function getQuestionsUserMeta(
  db: DatabaseSync,
  questionIds: string[]
): Record<string, QuestionUserMeta> {
  const uniqueIds = [...new Set(questionIds.map((id) => id.trim()).filter(Boolean))].slice(0, 500)
  const result: Record<string, QuestionUserMeta> = {}
  for (const id of uniqueIds) {
    result[id] = { favorite: false, note: '' }
  }
  if (!uniqueIds.length) return result
  const placeholders = uniqueIds.map(() => '?').join(',')
  const favRows = db
    .prepare(`SELECT question_id FROM favorites WHERE question_id IN (${placeholders})`)
    .all(...uniqueIds) as Row[]
  for (const row of favRows) {
    const id = String(row.question_id)
    if (result[id]) result[id]!.favorite = true
  }
  const noteRows = db
    .prepare(`SELECT question_id, content FROM user_notes WHERE question_id IN (${placeholders})`)
    .all(...uniqueIds) as Row[]
  for (const row of noteRows) {
    const id = String(row.question_id)
    if (result[id]) result[id]!.note = String(row.content ?? '')
  }
  const wrongRows = db
    .prepare(
      `SELECT question_id, last_wrong_cause FROM wrong_questions WHERE question_id IN (${placeholders})`
    )
    .all(...uniqueIds) as Row[]
  for (const row of wrongRows) {
    const id = String(row.question_id)
    if (result[id] && row.last_wrong_cause) {
      result[id]!.wrongCause = String(row.last_wrong_cause)
    }
  }
  return result
}

export function setWrongQuestionCause(
  db: DatabaseSync,
  questionId: string,
  wrongCause: string
): void {
  const trimmed = wrongCause.trim().slice(0, 40)
  const normalized = trimmed || null
  runInTransaction(db, () => {
    const exists = db.prepare('SELECT 1 FROM wrong_questions WHERE question_id = ?').get(questionId)
    if (exists) {
      db.prepare('UPDATE wrong_questions SET last_wrong_cause = ? WHERE question_id = ?').run(
        normalized,
        questionId
      )
    }
    const latestWrong = db
      .prepare(
        `SELECT rowid FROM attempts
         WHERE question_id = ? AND correct = 0
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`
      )
      .get(questionId) as { rowid?: number | bigint } | undefined
    if (latestWrong?.rowid !== undefined) {
      db.prepare('UPDATE attempts SET wrong_cause = ? WHERE rowid = ?').run(
        normalized,
        latestWrong.rowid
      )
    }
  })
}

export function listDocuments(
  db: DatabaseSync,
  filter: { subject?: string; kind?: string; query?: string }
): KnowledgeDocument[] {
  const where = ['v.active = 1']
  const values: SqlValue[] = []
  if (filter.subject) {
    where.push('d.subject = ?')
    values.push(filter.subject)
  }
  if (filter.kind) {
    where.push('d.kind = ?')
    values.push(filter.kind)
  }
  appendKeywordFilter(where, values, filter.query, DOCUMENT_SEARCH_COLUMNS)
  const rows = db
    .prepare(
      `SELECT d.* FROM documents d JOIN vault_registry v ON v.id = d.vault_id
      WHERE ${where.join(' AND ')} ORDER BY d.kind, d.title`
    )
    .all(...values) as Row[]
  return rows.map((row) => mapDocument(row))
}

export function getQuestionFacets(
  db: DatabaseSync,
  caches: VaultQueryCaches,
  subject?: string,
  region?: string
): QuestionFacets {
  const cacheKey = `${subject ?? ''}::${region?.trim() ?? ''}`
  let bucket = catalogFacetsCache.get(db)
  if (!bucket) {
    bucket = new Map()
    catalogFacetsCache.set(db, bucket)
  }
  const cached = bucket.get(cacheKey) ?? caches.facets.get(cacheKey)
  if (cached) return cached

  const subjectClause = subject ? 'AND q.subject=?' : ''
  const baseParameters = subject ? [subject] : []
  const read = (
    column: 'year' | 'paper',
    extraClause = '',
    extraParams: SqlValue[] = []
  ): Array<string | number> =>
    (
      db
        .prepare(
          `SELECT DISTINCT q.${column} AS value FROM questions q
           JOIN vault_registry v ON v.id=q.vault_id
           WHERE v.active=1 AND q.${column} IS NOT NULL AND q.${column} != '' ${subjectClause} ${extraClause}
           ORDER BY q.${column} DESC`
        )
        .all(...baseParameters, ...extraParams) as Row[]
    ).map((row) => (column === 'year' ? numberValue(row.value) : String(row.value)))

  // 聚合并归并同义地区（例如旧库中的「北京」与「北京市」）
  const rawRegionRows = db
    .prepare(
      `SELECT q.region AS value, COUNT(*) AS count FROM questions q
       JOIN vault_registry v ON v.id=q.vault_id
       WHERE v.active=1 AND q.region IS NOT NULL AND q.region != '' ${subjectClause}
       GROUP BY q.region`
    )
    .all(...baseParameters) as Row[]
  const mergedCounts = new Map<string, number>()
  for (const row of rawRegionRows) {
    const normalized = normalizeRegionName(String(row.value))
    if (!normalized) continue
    mergedCounts.set(normalized, (mergedCounts.get(normalized) ?? 0) + numberValue(row.count))
  }
  const regionCounts = [...mergedCounts.entries()]
    .map(([name, count]) => ({ region: name, count }))
    .sort((a, b) => b.count - a.count || a.region.localeCompare(b.region, 'zh-CN'))

  const trimmedRegion = region?.trim()
  let paperRegionClause = ''
  let paperRegionParams: SqlValue[] = []
  if (trimmedRegion === UNLABELED_REGION_FILTER) {
    paperRegionClause = "AND (q.region IS NULL OR q.region = '')"
  } else if (trimmedRegion) {
    const aliases = expandRegionAliases(trimmedRegion)
    paperRegionClause = `AND q.region IN (${aliases.map(() => '?').join(', ')})`
    paperRegionParams = aliases
  }
  const result: QuestionFacets = {
    years: read('year', paperRegionClause, paperRegionParams) as number[],
    regions: regionCounts.map((item) => item.region),
    regionCounts,
    papers: read('paper', paperRegionClause, paperRegionParams) as string[]
  }
  bucket.set(cacheKey, result)
  caches.facets.set(cacheKey, result)
  return result
}

export function findSimilarQuestions(db: DatabaseSync, questionId: string, limit = 5): Question[] {
  const source = getQuestion(db, questionId)
  if (!source) return []
  const cap = Math.max(1, Math.min(20, Number.isFinite(limit) ? Math.round(limit) : 5))
  const targetPoolSize = Math.max(cap * 4, 20)
  const candidateMap = new Map<string, Row>()
  const collectRows = (rows: Row[]): void => {
    for (const row of rows) {
      const id = String(row.id)
      if (!candidateMap.has(id)) candidateMap.set(id, row)
    }
  }

  // 1) 优先限定同精确 category 检索，避免大题库仅按最新 2000 条截断导致老真题或小类找不到相似题
  collectRows(
    db
      .prepare(
        `SELECT q.id, q.category, q.tags_json, q.difficulty
         FROM questions q JOIN vault_registry v ON v.id = q.vault_id
         WHERE v.active = 1 AND q.subject = ? AND q.category = ? AND q.id != ?
         ORDER BY q.year DESC, q.id LIMIT 1000`
      )
      .all(source.subject, source.category, source.id) as Row[]
  )

  // 2) 同精确类目候选不足时，扩展到同大模块（如 判断推理 下其他子类目）
  const sourceModule =
    source.subject === 'xingce' ? normalizeXingceModule(source.category) : source.category
  if (
    candidateMap.size < targetPoolSize &&
    source.subject === 'xingce' &&
    (XINGCE_MODULE_ORDER as readonly string[]).includes(sourceModule)
  ) {
    const sameModuleCats = listCategories(db, { subject: 'xingce' })
      .map((item) => item.name)
      .filter((name) => name !== source.category && normalizeXingceModule(name) === sourceModule)
    if (sameModuleCats.length > 0) {
      const placeholders = sameModuleCats.map(() => '?').join(', ')
      collectRows(
        db
          .prepare(
            `SELECT q.id, q.category, q.tags_json, q.difficulty
             FROM questions q JOIN vault_registry v ON v.id = q.vault_id
             WHERE v.active = 1 AND q.subject = ? AND q.category IN (${placeholders}) AND q.id != ?
             ORDER BY q.year DESC, q.category, q.id LIMIT 1000`
          )
          .all(source.subject, ...sameModuleCats, source.id) as Row[]
      )
    }
  }

  // 3) 仍不足时回退到同科目最新候选兜底
  if (candidateMap.size < cap) {
    collectRows(
      db
        .prepare(
          `SELECT q.id, q.category, q.tags_json, q.difficulty
           FROM questions q JOIN vault_registry v ON v.id = q.vault_id
           WHERE v.active = 1 AND q.subject = ? AND q.id != ?
           ORDER BY q.year DESC, q.category, q.id LIMIT 2000`
        )
        .all(source.subject, source.id) as Row[]
    )
  }

  const sourceTags = new Set(source.tags)
  const topIds = [...candidateMap.values()]
    .map((row) => {
      const cat = String(row.category)
      const tags = parseJson<string[]>(row.tags_json, [])
      const difficulty = Math.max(1, Math.min(5, numberValue(row.difficulty)))
      const sameCategoryScore = cat === source.category ? 10 : 0
      const sameModuleScore =
        !sameCategoryScore &&
        source.subject === 'xingce' &&
        normalizeXingceModule(cat) === sourceModule
          ? 4
          : 0
      return {
        id: String(row.id),
        score:
          sameCategoryScore +
          sameModuleScore +
          tags.filter((tag) => sourceTags.has(tag)).length * 3 -
          Math.abs(difficulty - source.difficulty)
      }
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    .slice(0, cap)
    .map((item) => item.id)
  if (!topIds.length) return []
  const placeholders = topIds.map(() => '?').join(', ')
  const fullRows = db
    .prepare(`SELECT * FROM questions WHERE id IN (${placeholders})`)
    .all(...topIds) as Row[]
  const byId = new Map(fullRows.map((row) => [String(row.id), mapQuestion(row)]))
  return topIds.map((id) => byId.get(id)).filter((q): q is Question => Boolean(q))
}
