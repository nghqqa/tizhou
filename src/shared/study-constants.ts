/** 错因主标签选项（全站作答标注、筛选与 AI 错题分析共用同一套枚举） */
export const WRONG_CAUSE_OPTIONS = [
  '知识缺口',
  '概念混淆',
  '审题失误',
  '计算失误',
  '时间压力',
  '猜测',
  '未知'
] as const

export type WrongCause = (typeof WRONG_CAUSE_OPTIONS)[number]

/** 归一化答案键列表：去空格、转大写、去重并排序，保证多选题作答判分顺序无关 */
export function normalizeAnswerKeys(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim().toUpperCase()))].sort()
}

/** 答案比对判分：与主进程入库口径一致；复盘页展示未答场景传 requireNonEmpty: true */
export function isAnswerCorrect(
  expected: string[],
  answer: string[],
  options?: { requireNonEmpty?: boolean }
): boolean {
  if (options?.requireNonEmpty && answer.length === 0) return false
  return (
    JSON.stringify(normalizeAnswerKeys(answer)) === JSON.stringify(normalizeAnswerKeys(expected))
  )
}

/** 简明耗时格式化（如 `3分12秒` / `45秒` / `未计时`） */
export function formatDurationBrief(seconds: number): string {
  if (seconds <= 0) return '未计时'
  const mins = Math.floor(seconds / 60)
  const secs = seconds % 60
  return mins > 0 ? `${mins}分${secs}秒` : `${secs}秒`
}

/** 阶梯艾宾浩斯间隔复习步长（天） */
export const REVIEW_INTERVAL_STEPS = [1, 3, 7, 15, 30] as const

/** 错 ≥ 2 次视为顽固错题，出队连对门槛由 2 次提升至 3 次 */
export const STUBBORN_WRONG_THRESHOLD = 2

export type ReviewFeedback = 'forgot' | 'hard' | 'normal' | 'easy'

/** 阶梯式间隔复习调度计算（前后端共用预览与落盘口径）：
 *  - wrongCount = 1 的普通错题保持连对 2 次即掌握；wrongCount >= 2 的顽固错题需连对 3 次；
 *  - 记忆反馈：forgot 重置阶段至 1 天，hard 停留短期 1~3 天，normal 推进 1 阶，easy 跃迁 2 阶 */
export function computeReviewSchedule(params: {
  previousStreak: number
  previousStage: number
  wrongCount: number
  feedback: ReviewFeedback
}): { streak: number; stage: number; mastered: boolean; delayDays?: number } {
  const prevStreak = Math.max(0, Math.round(params.previousStreak))
  const prevStage = Math.max(
    0,
    Math.min(REVIEW_INTERVAL_STEPS.length - 1, Math.round(params.previousStage))
  )
  const requiredStreak = params.wrongCount >= STUBBORN_WRONG_THRESHOLD ? 3 : 2
  const maxStage = REVIEW_INTERVAL_STEPS.length - 1
  if (params.feedback === 'forgot') {
    return { streak: 0, stage: 0, mastered: false, delayDays: REVIEW_INTERVAL_STEPS[0] }
  }
  if (params.feedback === 'hard') {
    const nextStage = Math.min(prevStage, 1)
    return {
      streak: prevStreak,
      stage: nextStage,
      mastered: false,
      delayDays: prevStage === 0 ? REVIEW_INTERVAL_STEPS[0] : REVIEW_INTERVAL_STEPS[1]
    }
  }
  const streak = prevStreak + 1
  const stepJump = params.feedback === 'easy' ? 2 : 1
  const stage = Math.min(prevStage + stepJump, maxStage)
  const mastered = streak >= requiredStreak
  return {
    streak,
    stage,
    mastered,
    delayDays: mastered ? undefined : REVIEW_INTERVAL_STEPS[stage]
  }
}

/** 行测考场六大模块标准作答顺序（对齐 2025+ 国省考新大纲：政治理论独立第一模块） */
export const XINGCE_MODULE_ORDER = [
  '政治理论',
  '常识判断',
  '言语理解与表达',
  '数量关系',
  '判断推理',
  '资料分析'
] as const

export interface XingceOrderPreset {
  id: string
  label: string
  description: string
  order: readonly string[]
}

/** 考场常用作答模块顺序预设 */
export const XINGCE_ORDER_PRESETS: readonly XingceOrderPreset[] = [
  {
    id: 'default',
    label: '卷面默认',
    description: '按新大纲标准行测卷面六大模块顺序作答',
    order: ['政治理论', '常识判断', '言语理解与表达', '数量关系', '判断推理', '资料分析']
  },
  {
    id: 'high-roi',
    label: '稳分优先',
    description: '先快答政治理论与常识，再做高分值密度的资料/判断/言语，数量留最后选做',
    order: ['政治理论', '常识判断', '资料分析', '判断推理', '言语理解与表达', '数量关系']
  },
  {
    id: 'verbal-first',
    label: '文字热身',
    description: '先用言语/判断进入状态，再攻资料分析，政治/常识与数量放后',
    order: ['言语理解与表达', '判断推理', '资料分析', '政治理论', '常识判断', '数量关系']
  }
]

/** 行测题库分类名的科目前缀（如「行测-资料分析」「行政职业能力测验 判断推理」）：归一前剥离，分隔符可有可无 */
const XINGCE_CATEGORY_PREFIX_PATTERN =
  /^(?:行政职业能力测验|行测|职测)[\s\-_/:\uFF0D\u2014\u2013\u00B7\uFF1A]*/

/** 将不同题库的模块及细分题型名称归并到行测五大核心模块；
 *  兼容「行测-」「行政职业能力测验-」「职测」等科目前缀，剥离后仍无法归类的分类原样返回 */
export function normalizeXingceModule(category: string): string {
  const raw = String(category ?? '').trim()
  if (!raw) return '其他'
  // 科目前缀剥离后为空（如仅写「行测」）时沿用原字符串，避免把未知分类归成空串
  const name = raw.replace(XINGCE_CATEGORY_PREFIX_PATTERN, '') || raw
  if (
    name === '言语理解' ||
    name.startsWith('言语理解') ||
    /^(?:逻辑填空|选词填空|片段阅读|语句表达|阅读理解|篇章阅读|主旨概括|意图判断|细节判断|语句排序|语句衔接|中心理解|下文推断)/.test(
      name
    )
  ) {
    return '言语理解与表达'
  }
  if (name === '政治理论' || name.startsWith('政治理论') || /^(?:马克思主义|习近平)/.test(name)) {
    return '政治理论'
  }
  if (
    name === '常识判断' ||
    /^(?:常识|政治常识|法律常识|经济常识|科技常识|人文常识|地理常识|历史常识|管理常识|公文常识|时事政治)/.test(
      name
    )
  ) {
    return '常识判断'
  }
  if (name === '数量关系' || name.startsWith('数量关系') || /^(?:数学运算|数字推理)/.test(name)) {
    return '数量关系'
  }
  if (
    name === '判断推理' ||
    name.startsWith('判断推理') ||
    /^(?:图形推理|定义判断|类比推理|逻辑判断|削弱加强|翻译推理|真假推理|科学推理|分析推理|一拖五)/.test(
      name
    )
  ) {
    return '判断推理'
  }
  if (
    name === '资料分析' ||
    name.startsWith('资料分析') ||
    /^(?:文字资料|表格资料|图形资料|综合资料)/.test(name)
  ) {
    return '资料分析'
  }
  return raw
}

/** 申论分类的正向信号词：仅当分类不属于行测五大模块时才据此判为申论 */
const SHENLUN_CATEGORY_SIGNAL_RE = /申论|公文|写作|概括|对策|贯彻/

/** 分类名是否属于申论科目：先用 normalizeXingceModule 排除行测五大模块（如「主旨概括」「公文常识」「意图判断」），
 *  再沿用申论信号词判定，避免行测细分题型因含「概括」「公文」等字样被误判为申论 */
export function isShenlunCategoryName(category: string): boolean {
  const raw = String(category ?? '').trim()
  if (!raw) return false
  if ((XINGCE_MODULE_ORDER as readonly string[]).includes(normalizeXingceModule(raw))) return false
  return SHENLUN_CATEGORY_SIGNAL_RE.test(raw)
}

/** 展开模块别名供按配比抽题查询兼容不同来源题库 */
export function expandCategoryAliases(category: string): string[] {
  const raw = String(category ?? '').trim()
  if (raw === '言语理解与表达' || raw === '言语理解') {
    return ['言语理解与表达', '言语理解']
  }
  return raw ? [raw] : []
}

/** 是否为整块行测大模块名称（含常见别名「言语理解」） */
export function isWholeXingceModule(category: string): boolean {
  const raw = String(category ?? '').trim()
  return (XINGCE_MODULE_ORDER as readonly string[]).includes(raw) || raw === '言语理解'
}

/** 按配比抽题的类目范围：类目本身（含别名）+ 库中实际存在的二级子类目。
 *  配比是整个模块（判断推理 / 言语理解 等模块名或其别名）时按 normalizeXingceModule 归并，
 *  同时覆盖「判断推理-图形推理」前缀子类目与「图形推理」「表格资料」等独立子类目；
 *  配比本身是子类目（判断推理-图形推理）时只并入其更细的前缀子类目，不扩散到整个模块 */
export function expandQuotaCategories(
  aliases: readonly string[],
  existingCategories: readonly string[]
): string[] {
  const merged = [...aliases]
  const isWholeModule = aliases.some((alias) =>
    (XINGCE_MODULE_ORDER as readonly string[]).includes(alias)
  )
  const module = isWholeModule ? normalizeXingceModule(aliases[0] ?? '') : ''
  for (const name of existingCategories) {
    const hit = isWholeModule
      ? normalizeXingceModule(name) === module
      : aliases.some((alias) => name.startsWith(`${alias}-`))
    if (hit && !merged.includes(name)) merged.push(name)
  }
  return merged
}

/** 将整块行测父模块筛选（如 `/practice?category=判断推理`、离线题包按模块抽题、错题筛选）
 *  展开为父模块及其下全部现存二级子类；子类筛选（如 `判断推理-图形推理`）保持原样 */
export function expandCategoryFilter(
  category: string | undefined,
  existingCategories: readonly string[]
): { category?: string; categories?: string[] } {
  const trimmed = category?.trim() ?? ''
  if (!trimmed) return {}
  if (!isWholeXingceModule(trimmed)) return { category: trimmed }
  const expanded = expandQuotaCategories(expandCategoryAliases(trimmed), existingCategories)
  if (expanded.length > 1) return { categories: expanded }
  return { category: expanded[0] ?? trimmed }
}

/** 行测各模块考场建议均题配速（秒/题） */
export const XINGCE_PACE_SECONDS_PER_QUESTION: Record<string, number> = {
  常识判断: 35,
  言语理解与表达: 48,
  言语理解: 48,
  政治理论: 35,
  数量关系: 75,
  判断推理: 50,
  资料分析: 75
}

export function suggestedModuleSeconds(category: string, questionCount: number): number {
  const normalized = normalizeXingceModule(category)
  const perQuestion =
    XINGCE_PACE_SECONDS_PER_QUESTION[category] ?? XINGCE_PACE_SECONDS_PER_QUESTION[normalized] ?? 55
  return Math.max(60, Math.round(perQuestion * questionCount))
}

// ---- 模考作答顺序预设与顺位计算的纯函数（供答题卡导航与模考作答页调用） ----

/** 判断两份模块顺序是否等价（逐项比较，忽略数组引用差异） */
export function isSameModuleOrder(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((name, idx) => name === b[idx])
}

/** 点击预设后的新模块顺序：预设顺序在前，并保留当前顺序中不在预设内的尾随非标准模块（保持原有相对顺序），
 *  避免试卷里的非标准模块因切换预设而被丢弃 */
export function mergePresetModuleOrder(
  presetOrder: readonly string[],
  currentOrder: readonly string[]
): string[] {
  const merged: string[] = []
  const seen = new Set<string>()
  for (const name of [...presetOrder, ...currentOrder]) {
    if (seen.has(name)) continue
    seen.add(name)
    merged.push(name)
  }
  return merged
}

/** 预设是否为当前生效顺序：按「当前试卷实际可见模块」投影比对，只比较预设内且本卷出现的模块。
 *  visibleModules 须为当前试卷可见模块且按当前生效顺序排列；本卷缺少预设中的模块时不会永不高亮，
 *  试卷含预设外的非标准模块时也不会因此误判 */
export function isPresetModuleOrderActive(
  presetOrder: readonly string[],
  visibleModules: readonly string[]
): boolean {
  const visible = new Set(visibleModules)
  const presetVisible = presetOrder.filter(
    (name, idx) => visible.has(name) && presetOrder.indexOf(name) === idx
  )
  if (presetVisible.length === 0) return false
  const tracked = new Set(presetVisible)
  const current = visibleModules.filter((name) => tracked.has(name))
  return (
    current.length === presetVisible.length &&
    current.every((name, idx) => presetVisible[idx] === name)
  )
}

/** 切换作答顺序后的当前题定位（返回 null 表示保持当前题不动）：
 *  - 尚未作答且顺序确实变化：跳到新顺序首模块第 1 题（取不到回退 0），避免停在原题号而整段跳过前面的题
 *  - 已有作答或顺序未变化：不跳题 */
export function resolveModuleOrderJumpIndex(
  nextOrderedIndices: readonly number[],
  options: { answeredCount: number; orderChanged: boolean }
): number | null {
  if (options.answeredCount > 0 || !options.orderChanged) return null
  return nextOrderedIndices[0] ?? 0
}

/** 模考断点恢复时的当前题定位：按作答顺序全序列定位「首个未答题」，全部已答则落回首模块第 1 题 */
export function resolveExamResumeIndex(
  orderedIndices: readonly number[],
  isAnswered: (questionIndex: number) => boolean
): number {
  return (
    orderedIndices.find((questionIndex) => !isAnswered(questionIndex)) ?? orderedIndices[0] ?? 0
  )
}

/** 作答顺序是否即卷面原序（逐位一致时顺位与卷面题号相同，界面保持原展示） */
export function isPaperDefaultSequence(orderedIndices: readonly number[]): boolean {
  return orderedIndices.every((questionIndex, position) => questionIndex === position)
}

export interface AnswerPosition {
  /** 作答顺位：该题在作答顺序全序列中的位置（1 起） */
  position: number
  /** 总题数 */
  total: number
  /** 卷面原题号：在试卷 questions 中的原始下标 + 1 */
  paperNumber: number
}

/** 计算当前题的作答顺位与卷面原题号；题目不在作答序列中时顺位回退为卷面题号 */
export function resolveAnswerPosition(
  orderedIndices: readonly number[],
  questionIndex: number
): AnswerPosition {
  const orderPos = orderedIndices.indexOf(questionIndex)
  return {
    position: orderPos >= 0 ? orderPos + 1 : questionIndex + 1,
    total: orderedIndices.length,
    paperNumber: questionIndex + 1
  }
}

/** 非默认作答顺序下的顺位文案：顺位 X / N（卷面第 Y 题） */
export function formatAnswerPositionLabel(answerPosition: AnswerPosition): string {
  return `顺位 ${answerPosition.position} / ${answerPosition.total}（卷面第 ${answerPosition.paperNumber} 题）`
}

export interface ExamPreset {
  id: string
  name: string
  badge: string
  description: string
  subject: 'xingce'
  durationMinutes: number
  questionCount: number
  categoryQuotas: Array<{ category: string; count: number }>
}

/** 高频限时专项冲刺与国省考仿真配比预设 */
export const EXAM_PRESETS: readonly ExamPreset[] = [
  {
    id: 'zhengzhi-sprint',
    name: '政治理论限时冲刺',
    badge: '20 题 · 12 分钟',
    description: '对标国考新大纲第一模块，均题 35 秒内快准作答',
    subject: 'xingce',
    durationMinutes: 12,
    questionCount: 20,
    categoryQuotas: [{ category: '政治理论', count: 20 }]
  },
  {
    id: 'ziliao-sprint',
    name: '资料分析限时冲刺',
    badge: '20 题 · 25 分钟',
    description: '4 套完整 5 题材料连续出题，锻造速算与定位手感',
    subject: 'xingce',
    durationMinutes: 25,
    questionCount: 20,
    categoryQuotas: [{ category: '资料分析', count: 20 }]
  },
  {
    id: 'yanyu-sprint',
    name: '言语理解限时冲刺',
    badge: '20 题 · 16 分钟',
    description: '控制均题 48 秒内，压缩犹豫改选耗时',
    subject: 'xingce',
    durationMinutes: 16,
    questionCount: 20,
    categoryQuotas: [{ category: '言语理解与表达', count: 20 }]
  },
  {
    id: 'panduan-sprint',
    name: '判断推理限时冲刺',
    badge: '20 题 · 18 分钟',
    description: '图推/定义/类比/逻辑综合配速提效',
    subject: 'xingce',
    durationMinutes: 18,
    questionCount: 20,
    categoryQuotas: [{ category: '判断推理', count: 20 }]
  },
  {
    id: 'shuliang-sprint',
    name: '数量关系限时冲刺',
    badge: '10 题 · 12 分钟',
    description: '训练快速挑题与赋值/代入果断拿分策略',
    subject: 'xingce',
    durationMinutes: 12,
    questionCount: 10,
    categoryQuotas: [{ category: '数量关系', count: 10 }]
  },
  {
    id: 'guokao-130',
    name: '国考地市仿真配比',
    badge: '130 题 · 120 分钟',
    description: '政治理论 20 · 常识 15 · 言语 30 · 数量 10 · 判断 35 · 资料 20（4 套连续）',
    subject: 'xingce',
    durationMinutes: 120,
    questionCount: 130,
    categoryQuotas: [
      { category: '政治理论', count: 20 },
      { category: '常识判断', count: 15 },
      { category: '言语理解与表达', count: 30 },
      { category: '数量关系', count: 10 },
      { category: '判断推理', count: 35 },
      { category: '资料分析', count: 20 }
    ]
  },
  {
    id: 'shengkao-120',
    name: '省考联考仿真配比',
    badge: '120 题 · 120 分钟',
    description: '政治理论 15 · 常识 15 · 言语 30 · 数量 10 · 判断 30 · 资料 20（4 套连续）',
    subject: 'xingce',
    durationMinutes: 120,
    questionCount: 120,
    categoryQuotas: [
      { category: '政治理论', count: 15 },
      { category: '常识判断', count: 15 },
      { category: '言语理解与表达', count: 30 },
      { category: '数量关系', count: 10 },
      { category: '判断推理', count: 30 },
      { category: '资料分析', count: 20 }
    ]
  }
]
