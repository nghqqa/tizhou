import type { Subject } from '../../shared/contracts'
import { normalizeXingceModule } from '../../shared/study-constants'

// ---- 组题抽题共享规则：资料分析 5 题套与判断推理「一拖五」材料组锁死整组连续 ----

export const DATA_ANALYSIS_GROUP_SIZE = 5
export const MAX_LOCKED_REASONING_GROUP_SIZE = 5
export const MAX_CLEAN_NON_DA_GROUP_SIZE = 6

export function isDataAnalysisCategory(category: string): boolean {
  return normalizeXingceModule(category) === '资料分析'
}

export function isReasoningCategory(category: string): boolean {
  return normalizeXingceModule(category) === '判断推理'
}

export function normalizeMaterialForGroup(material?: string): string {
  return (material ?? '').replace(/\r\n?/g, '\n').trim()
}

const STEM_PREFIX_STRIP_RE = /^(?:[（(][^）)\n]{1,36}[）)]\s*)+/
const EXPL_REF_NUMBERED_COND_RE = /条件\s*[（(]?\s*[1-6一二三四五六①②③④⑤⑥]\s*[）)]?/
const EXPL_REF_SHARED_COND_RE =
  /条件\s*[（(]?\s*[1-6一二三四五六①②③④⑤⑥]\s*[）)]?|(?:根据|结合|由|代入)(?:题干)?条件/
const SELF_CONTAINED_REASONING_STEM_RE =
  /!\[|①|。|[；;]|是指|指的是|指一种|是一种|根据上述定义|不属于.{1,16}的是|对于\s*[（(]|相当于|[:：].*[:：]|由此(?:可以|可)?推|由此可知|据此|根据以上论述|位置关系|已知|满足以下|条件如下|如下[:：]|（1）|\(1\)|某[地市省县村镇校厂院部组队会公司机构单位超市商场餐厅饭店学校医院高中小学大学科研]|(?:甲|乙|丙|丁).{0,10}(?:说|表示|预测|猜测|认为)/
const DANGLING_REASONING_STEM_RE =
  /(?:不可能排在第|可能排在第|中间最多可能隔|不能安排在第|不能排在第|安排在任意一天|不能开设两次|开设两次|哪一类商品|哪两类商品|按照从前[到完]后|以下哪项安排是不可能的|下列哪两个部门不可能|关于分管情况|分管的部门多于|符合上述(?:要求|条件))/
const ANALOGY_PAIR_STEM_RE = /^[^：:？?，,。．\n]{1,20}[：:][^：:？?，,。．\n]{1,20}$/
const TRANSLATION_CONNECTIVE_STEM_RE =
  /如果|若是|假如|只要|只有.{0,24}才|除非|所有.{0,16}都|凡.{0,12}都|充分条件|必要条件|充要条件/
const HYPOTHETICAL_QUESTION_STEM_RE =
  /(?:那么|则)(?:下列|以下)?哪|(?:如果|若是|假如|只要|只有|除非)[^，。,？?]{0,30}[，,]\s*(?:下列|以下)?哪/
const TRAILING_SENTENCE_END_RE = /(?:[。．.！？!?][）)」』”’]*\s*)+$/
const TRAILING_FULL_STOP_RE = /。[）)」』”’]*\s*$/

/** 识别缺少共用材料的一拖五孤题（纯字段输入版），供轻量化抽题池与完整 Question 共用 */
export function isOrphanReasoningGroupParts(parts: {
  subject: Subject | string
  category: string
  hasMaterial: boolean
  stem?: string
  explanation?: string
  groupId?: string
}): boolean {
  if (parts.subject !== 'xingce' || !isReasoningCategory(parts.category)) return false
  if (parts.hasMaterial) return false
  const cleanStem = (parts.stem ?? '').replace(STEM_PREFIX_STRIP_RE, '').trim()
  if (!cleanStem || cleanStem.length > 60) return false
  if (ANALOGY_PAIR_STEM_RE.test(cleanStem)) return false
  if (SELF_CONTAINED_REASONING_STEM_RE.test(cleanStem.replace(TRAILING_SENTENCE_END_RE, ''))) {
    return false
  }
  if (DANGLING_REASONING_STEM_RE.test(cleanStem)) return true
  if (parts.groupId?.trim()) {
    return EXPL_REF_NUMBERED_COND_RE.test(parts.explanation ?? '')
  }
  if (
    TRANSLATION_CONNECTIVE_STEM_RE.test(cleanStem) &&
    !HYPOTHETICAL_QUESTION_STEM_RE.test(cleanStem)
  ) {
    return false
  }
  const explanation = parts.explanation ?? ''
  if (TRAILING_FULL_STOP_RE.test(cleanStem)) return EXPL_REF_NUMBERED_COND_RE.test(explanation)
  return EXPL_REF_SHARED_COND_RE.test(explanation)
}
