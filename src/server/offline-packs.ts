import { randomUUID } from 'node:crypto'
import type { Question, Subject } from '../shared/contracts'
import { expandCategoryFilter, isWholeXingceModule } from '../shared/study-constants'
import { ASSETS_PATH, type OfflinePack, type OfflinePackAsset } from '../shared/server-protocol'
import type { DatabaseService } from '../main/services/database'
import type { QuestionPoolRef } from '../main/services/db/mappers'
import {
  type AssetManifest,
  AssetPathError,
  extractImageReferences,
  resolveVaultAssetPath
} from '../main/services/bank/assets'

const DEFAULT_COUNT = 50
const MAX_COUNT = 200

export interface OfflinePackParams {
  subject?: string
  category?: string
  count?: number
}

function shuffled<T>(items: T[]): T[] {
  const result = [...items]
  for (let index = result.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(Math.random() * (index + 1))
    const held = result[index]!
    result[index] = result[swap]!
    result[swap] = held
  }
  return result
}

/**
 * 按条件随机抽题，没做过的题优先。以材料组为单位抽样：资料分析一拖五这类成组的题
 * 要么整组进包，要么都不进，离线练习不会碰到缺题的残组
 */
export function sampleOfflineQuestions<T extends QuestionPoolRef>(
  pool: T[],
  count: number,
  attempted: Set<string>
): T[] {
  const units = new Map<string, T[]>()
  for (const question of pool) {
    const key = question.groupId ?? `single:${question.id}`
    const unit = units.get(key)
    if (unit) unit.push(question)
    else units.set(key, [question])
  }
  const byGroupOrder = (a: T, b: T): number =>
    (a.groupOrder ?? Number.MAX_SAFE_INTEGER) - (b.groupOrder ?? Number.MAX_SAFE_INTEGER) ||
    a.id.localeCompare(b.id)
  const untouched: T[][] = []
  const touched: T[][] = []
  for (const unit of units.values()) {
    const orderedUnit = [...unit].sort(byGroupOrder)
    ;(orderedUnit.every((question) => !attempted.has(question.id)) ? untouched : touched).push(
      orderedUnit
    )
  }
  const ordered = [...shuffled(untouched), ...shuffled(touched)]
  const picked: T[] = []
  for (const unit of ordered) {
    if (picked.length >= count) break
    if (picked.length + unit.length > count) continue
    picked.push(...unit)
  }
  return picked
}

/** 题干、材料、解析、选项文字与选项配图里引用的、且题库附件清单里确实有的图片 */
export function collectPackAssets(
  questions: Question[],
  manifest: AssetManifest
): OfflinePackAsset[] {
  const assets = new Map<string, OfflinePackAsset>()
  const addReference = (sourceFilePath: string, assetPath: string): void => {
    let key: string
    try {
      key = resolveVaultAssetPath(sourceFilePath, assetPath)
    } catch (error) {
      // 站外图片与越界引用不是题库附件，离线题包不带它们
      if (error instanceof AssetPathError) return
      throw error
    }
    if (assets.has(key) || !Object.hasOwn(manifest.assets, key)) return
    assets.set(key, {
      sourceFilePath,
      assetPath,
      url: `${ASSETS_PATH}?sourceFilePath=${encodeURIComponent(sourceFilePath)}&assetPath=${encodeURIComponent(assetPath)}`
    })
  }
  const addText = (sourceFilePath: string | undefined, text: string | undefined): void => {
    if (!sourceFilePath || !text) return
    for (const reference of extractImageReferences(text)) addReference(sourceFilePath, reference)
  }
  for (const question of questions) {
    const source = question.filePath
    addText(source, question.stem)
    addText(source, question.material)
    addText(source, question.explanation)
    for (const option of question.options) {
      addText(source, option.text)
      if (option.image && source) addReference(source, option.image)
    }
  }
  return [...assets.values()]
}

/** 生成一份离线题包：按科目与模块抽题，并附上题目引用到的图片附件清单 */
export function buildOfflinePack(options: {
  database: DatabaseService
  manifest: AssetManifest
  bankFingerprint: string
  params: OfflinePackParams
}): OfflinePack {
  const subject = options.params.subject ?? 'xingce'
  if (subject !== 'xingce' && subject !== 'shenlun')
    throw new Error('subject 只能是 xingce 或 shenlun')
  const category = options.params.category?.trim().slice(0, 80) || undefined
  const expanded =
    category && subject === 'xingce' && isWholeXingceModule(category)
      ? expandCategoryFilter(
          category,
          options.database.listCategories({ subject: 'xingce' }).map((item) => item.name)
        )
      : { category }
  const rawCount = Number(options.params.count ?? DEFAULT_COUNT)
  const count = Number.isFinite(rawCount)
    ? Math.max(1, Math.min(MAX_COUNT, Math.round(rawCount)))
    : DEFAULT_COUNT
  const poolRefs = options.database.listQuestionPoolRefs({
    subject: subject as Subject,
    category: expanded.category,
    categories: expanded.categories
  })
  const pickedIds = sampleOfflineQuestions(
    poolRefs,
    count,
    options.database.getAttemptedQuestionIds()
  ).map((item) => item.id)
  const picked = options.database.getQuestionsByIds(pickedIds)
  return {
    packId: randomUUID(),
    bankFingerprint: options.bankFingerprint,
    subject,
    ...(category ? { category } : {}),
    generatedAt: new Date().toISOString(),
    questions: picked,
    assets: collectPackAssets(picked, options.manifest)
  }
}
