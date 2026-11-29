export type SpeedCalcCategory = 'all' | 'fraction' | 'division' | 'growth' | 'compare' | 'square'

export interface SpeedCalcQuestion {
  id: string
  category: Exclude<SpeedCalcCategory, 'all'>
  categoryLabel: string
  prompt: string
  options: Array<{ key: 'A' | 'B' | 'C' | 'D'; text: string }>
  answerKey: 'A' | 'B' | 'C' | 'D'
  explanation: string
}

const BAIDUAN_PAIRS: ReadonlyArray<[number, string, string]> = [
  [2, '50%', '1/2'],
  [3, '33.3%', '1/3'],
  [4, '25%', '1/4'],
  [5, '20%', '1/5'],
  [6, '16.7%', '1/6'],
  [7, '14.3%', '1/7'],
  [8, '12.5%', '1/8'],
  [9, '11.1%', '1/9'],
  [11, '9.1%', '1/11'],
  [12, '8.3%', '1/12'],
  [13, '7.7%', '1/13'],
  [14, '7.1%', '1/14'],
  [15, '6.7%', '1/15'],
  [16, '6.25%', '1/16'],
  [17, '5.9%', '1/17'],
  [18, '5.6%', '1/18'],
  [19, '5.3%', '1/19']
]

function pickRandom<T>(items: readonly T[]): T {
  return items[Math.floor(Math.random() * items.length)]!
}

function shuffleArray<T>(items: T[]): T[] {
  const out = [...items]
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1))
    const tmp = out[i]!
    out[i] = out[j]!
    out[j] = tmp
  }
  return out
}

/** 「低于正确值的干扰项个数」的取值：0 到 3 等概率，使正确答案的数值排位不再固定 */
const LOWER_COUNT_CHOICES = [0, 1, 2, 3] as const

/**
 * 从「低于正确值」「高于正确值」两个候选池中取满 3 个干扰项（池内越靠前越优先取用）：
 * 先剔除与正确值相同或互相重复的文本，再随机决定上下两侧各取几个；
 * 某一侧候选不足时由另一侧补足，仍不足 3 个时交由 buildOptions 兜底填充。
 */
function pickDistractorsAround(
  correctText: string,
  lowerCandidates: ReadonlyArray<string>,
  upperCandidates: ReadonlyArray<string>
): string[] {
  const dedupe = (candidates: ReadonlyArray<string>): string[] =>
    candidates.filter((text, i) => text !== correctText && candidates.indexOf(text) === i)
  const lower = dedupe(lowerCandidates)
  const upper = dedupe(upperCandidates)
  const lowerCount = pickRandom(LOWER_COUNT_CHOICES)
  const takeUpper = Math.min(3 - Math.min(lowerCount, lower.length), upper.length)
  const takeLower = Math.min(3 - takeUpper, lower.length)
  return [...lower.slice(0, takeLower), ...upper.slice(0, takeUpper)]
}

function buildOptions(
  correctText: string,
  distractors: string[]
): {
  options: Array<{ key: 'A' | 'B' | 'C' | 'D'; text: string }>
  answerKey: 'A' | 'B' | 'C' | 'D'
} {
  const uniqueDistractors: string[] = []
  for (const candidate of distractors) {
    if (candidate !== correctText && !uniqueDistractors.includes(candidate)) {
      uniqueDistractors.push(candidate)
    }
    if (uniqueDistractors.length >= 3) break
  }
  while (uniqueDistractors.length < 3) {
    const pad = `${Number.parseFloat(correctText) + uniqueDistractors.length + 1}`
    if (!uniqueDistractors.includes(pad) && pad !== correctText) uniqueDistractors.push(pad)
    else uniqueDistractors.push(`${correctText}（误差${uniqueDistractors.length + 1}）`)
  }
  const combined = shuffleArray([
    { text: correctText, isCorrect: true },
    ...uniqueDistractors.map((text) => ({ text, isCorrect: false }))
  ])
  const keys = ['A', 'B', 'C', 'D'] as const
  let answerKey: 'A' | 'B' | 'C' | 'D' = 'A'
  const options = combined.map((entry, idx) => {
    const key = keys[idx]!
    if (entry.isCorrect) answerKey = key
    return { key, text: entry.text }
  })
  return { options, answerKey }
}

function makeFractionQuestion(index: number): SpeedCalcQuestion {
  const toFraction = Math.random() >= 0.4
  const idx = Math.floor(Math.random() * BAIDUAN_PAIRS.length)
  const [n, pct, frac] = BAIDUAN_PAIRS[idx]!
  const neighbors = BAIDUAN_PAIRS.filter((_, i) => i !== idx)
    .sort((a, b) => Math.abs(a[0] - n) - Math.abs(b[0] - n))
    .slice(0, 5)
  if (toFraction) {
    const distractors = shuffleArray(neighbors).map((item) => item[2])
    const { options, answerKey } = buildOptions(frac, distractors)
    return {
      id: `sc-frac-${index}-${Date.now()}`,
      category: 'fraction',
      categoryLabel: '百化分互转',
      prompt: `百分数 **${pct}** 最接近下列哪个分数？`,
      options,
      answerKey,
      explanation: `常用百化分记忆：\`1/${n} ≈ ${pct}\`（反推 \`100 ÷ ${n} = ${(100 / n).toFixed(2)}\`）。`
    }
  }
  const distractors = shuffleArray(neighbors).map((item) => item[1])
  const { options, answerKey } = buildOptions(pct, distractors)
  return {
    id: `sc-frac-${index}-${Date.now()}`,
    category: 'fraction',
    categoryLabel: '百化分互转',
    prompt: `分数 **${frac}** 对应的百分数约为多少？`,
    options,
    answerKey,
    explanation: `\`${frac} = 100% ÷ ${n} ≈ ${pct}\`。`
  }
}

/** 截位直除干扰项：以正确值为锚点按步长等距向两侧各外扩 4 档（不大于 1 的舍弃），再随机配比上下两侧 */
function pickDivisionDistractors(rounded: number, step: number): string[] {
  const lowerCandidates: string[] = []
  const upperCandidates: string[] = []
  for (let k = 1; k <= 4; k += 1) {
    const lower = rounded - step * k
    if (lower > 1) lowerCandidates.push(lower.toFixed(1))
    upperCandidates.push((rounded + step * k).toFixed(1))
  }
  return pickDistractorsAround(rounded.toFixed(1), lowerCandidates, upperCandidates)
}

function makeDivisionQuestion(index: number): SpeedCalcQuestion {
  // 交替训练「选项首位不同（远距截 2 位）」与「首位同次位不同（近距截 3 位）」
  const tightOptions = index % 2 === 0
  const baseDivisors = [1486, 1764, 2147, 2438, 2783, 3168, 3642, 4259, 4863, 5347]
  const divisor = pickRandom(baseDivisors) + Math.floor(Math.random() * 7)
  const trueRatio = tightOptions
    ? 22 + Math.floor(Math.random() * 58)
    : 26 + Math.floor(Math.random() * 48)
  const dividend = Math.round(divisor * trueRatio * (0.95 + Math.random() * 0.1))
  const exact = dividend / divisor
  const rounded = Math.round(exact * 10) / 10
  const correctText = rounded.toFixed(1)

  let distractors: string[]
  let explanation: string
  if (tightOptions) {
    const leadStep = Math.max(0.8, Math.round(rounded * 0.032 * 10) / 10)
    distractors = pickDivisionDistractors(rounded, leadStep)
    const trunc3 = Math.round(divisor / 10) * 10
    explanation = `观察选项首位接近、次位不同（选项差距较小），分母截 3 位按 \`${trunc3}\` 估算更稳妥：\`${dividend} ÷ ${divisor} ≈ ${exact.toFixed(2)}\`，最接近 **${correctText}**。`
  } else {
    const step = Math.max(10, Math.round(rounded * 0.28))
    distractors = pickDivisionDistractors(rounded, step)
    const trunc2 = Math.round(divisor / 100) * 100
    explanation = `观察选项首位不同（差距较大），分母四舍五入截 2 位按 \`${trunc2}\` 估商即可：\`${dividend} ÷ ${divisor} ≈ ${exact.toFixed(1)}\`，最接近 **${correctText}**。`
  }

  const { options, answerKey } = buildOptions(correctText, distractors)
  return {
    id: `sc-div-${index}-${Date.now()}`,
    category: 'division',
    categoryLabel: '截位直除',
    prompt: `直除速算：**${dividend} ÷ ${divisor}** 最接近以下哪一项？`,
    options,
    answerKey,
    explanation
  }
}

function makeGrowthQuestion(index: number): SpeedCalcQuestion {
  // 交替覆盖同比增长「现期 ÷ (n + 1)」与同比下降减少量「现期 ÷ (n - 1)」
  const isDecrease = index % 2 === 0
  const subPairs = BAIDUAN_PAIRS.filter(([n]) => n >= 4 && n <= 16)
  const [n, pct] = pickRandom(subPairs)

  if (isDecrease) {
    const current = (n - 1) * (20 + Math.floor(Math.random() * 60))
    const exact = current / (n - 1)
    const correctText = `${Math.round(exact)}`
    // 与增长分支对称随机化排位：下侧为误用「现期 ÷ n」「现期 ÷ (n + 1)」与偏小估算，上侧为误用「现期 ÷ (n - 2)」与偏大估算
    const { options, answerKey } = buildOptions(
      correctText,
      pickDistractorsAround(
        correctText,
        [
          `${Math.max(1, Math.round(current / (n + 1)))}`,
          `${Math.max(1, Math.round(current / n))}`,
          `${Math.max(1, Math.round(exact * 0.84))}`,
          `${Math.max(1, Math.round(exact * 0.9))}`,
          `${Math.max(1, Math.round(exact * 0.7))}`
        ],
        [
          `${Math.max(1, Math.round(current / (n - 2)))}`,
          `${Math.max(1, Math.round(exact * 1.18))}`,
          `${Math.max(1, Math.round(exact * 1.3))}`,
          `${Math.max(1, Math.round(exact * 1.5))}`
        ]
      )
    )
    return {
      id: `sc-grow-${index}-${Date.now()}`,
      category: 'growth',
      categoryLabel: '增长量',
      prompt: `现期值为 **${current}**，同比下降 **${pct}**（即增长率约为 **-${pct}**），则同比减少量约为多少？`,
      options,
      answerKey,
      explanation: `\`-${pct} ≈ -1/${n}\`（原 ${n} 份、现 ${n - 1} 份），减少量 = \`现期 ÷ (n - 1) = ${current} ÷ (${n} - 1) = ${exact.toFixed(1)}\` ≈ **${correctText}**。`
    }
  }

  const current = (n + 1) * (18 + Math.floor(Math.random() * 65))
  const exact = current / (n + 1)
  const correctText = `${Math.round(exact)}`
  // 下侧：误用「现期 ÷ (n + 2)」与若干偏小估算；上侧：误用「现期 ÷ n」「现期 ÷ (n - 1)」与若干偏大估算。
  // n = 4 ~ 6 时「现期 ÷ (n + 2)」与「×0.84」对部分现期值四舍五入后会相等，故每侧在公式型候选后
  // 各备 3 个比例系数两两相隔足够远的通用候选，保证任何 (n, 现期) 下每侧都凑得出 3 个互不相同的干扰项
  const { options, answerKey } = buildOptions(
    correctText,
    pickDistractorsAround(
      correctText,
      [
        `${Math.max(1, Math.round(current / (n + 2)))}`,
        `${Math.max(1, Math.round(exact * 0.84))}`,
        `${Math.max(1, Math.round(exact * 0.9))}`,
        `${Math.max(1, Math.round(exact * 0.7))}`
      ],
      [
        `${Math.max(1, Math.round(current / n))}`,
        `${Math.max(1, Math.round(current / (n - 1)))}`,
        `${Math.max(1, Math.round(exact * 1.18))}`,
        `${Math.max(1, Math.round(exact * 1.3))}`,
        `${Math.max(1, Math.round(exact * 1.5))}`
      ]
    )
  )
  return {
    id: `sc-grow-${index}-${Date.now()}`,
    category: 'growth',
    categoryLabel: '增长量',
    prompt: `现期值为 **${current}**，同比增长率为 **${pct}**，则同比增长量约为多少？`,
    options,
    answerKey,
    explanation: `\`${pct} ≈ 1/${n}\`（原 ${n} 份、现 ${n + 1} 份），增长量 = \`现期 ÷ (n + 1) = ${current} ÷ (${n} + 1) = ${exact.toFixed(1)}\` ≈ **${correctText}**。`
  }
}

function makeCompareQuestion(index: number): SpeedCalcQuestion {
  // 分数大小比较：保证四项分母与文本完全唯一，且任意相邻比值间隔 >= 4%，杜绝接近误判
  const findMax = index % 2 === 1
  const baseRatio = 0.34 + Math.random() * 0.42
  const mults = shuffleArray([0.9, 0.96, 1.02, 1.085])
  const dens = shuffleArray([
    340 + Math.floor(Math.random() * 70),
    470 + Math.floor(Math.random() * 85),
    620 + Math.floor(Math.random() * 105),
    790 + Math.floor(Math.random() * 135)
  ])
  const items = dens.map((den, i) => {
    const num = Math.round(den * baseRatio * mults[i]!)
    return {
      text: `${num}/${den}`,
      val: num / den
    }
  })
  const sorted = [...items].sort((a, b) => a.val - b.val)
  const target = findMax ? sorted[sorted.length - 1]! : sorted[0]!
  const distractors = items.filter((item) => item.text !== target.text).map((item) => item.text)
  const { options, answerKey } = buildOptions(target.text, distractors)
  const summaryLines = sorted.map((item) => `\`${item.text} ≈ ${(item.val * 100).toFixed(1)}%\``)
  return {
    id: `sc-cmp-${index}-${Date.now()}`,
    category: 'compare',
    categoryLabel: '分数比较',
    prompt: `分数比较：以下四个分数中数值**${findMax ? '最大' : '最小'}**的是哪一项？`,
    options,
    answerKey,
    explanation: `量级相近时可先用首位直除或化为百分数估算（按从小到大）：${summaryLines.join(' < ')}，故${findMax ? '最大' : '最小'}为 **${target.text}**。`
  }
}

function makeSquareQuestion(index: number): SpeedCalcQuestion {
  const n = 12 + Math.floor(Math.random() * 18) // 12 ~ 29
  const sq = n * n
  const { options, answerKey } = buildOptions(`${sq}`, [
    `${sq - 10}`,
    `${sq + 10}`,
    `${sq + (n % 2 === 0 ? 12 : -12)}`
  ])
  return {
    id: `sc-sq-${index}-${Date.now()}`,
    category: 'square',
    categoryLabel: '平方记忆',
    prompt: `常用平方速查：**${n}²** 等于多少？`,
    options,
    answerKey,
    explanation: `常见平方：\`${n} × ${n} = ${sq}\`，在两年期/复利及面积类题目高频出现。`
  }
}

/** 生成一组资料分析速算热身题目（纯本地生成、不依赖题库或联网） */
export function generateSpeedCalcDeck(
  category: SpeedCalcCategory = 'all',
  count = 15
): SpeedCalcQuestion[] {
  const generators: Record<Exclude<SpeedCalcCategory, 'all'>, (i: number) => SpeedCalcQuestion> = {
    fraction: makeFractionQuestion,
    division: makeDivisionQuestion,
    growth: makeGrowthQuestion,
    compare: makeCompareQuestion,
    square: makeSquareQuestion
  }
  const pool: Array<Exclude<SpeedCalcCategory, 'all'>> =
    category === 'all' ? ['fraction', 'growth', 'division', 'compare', 'square'] : [category]
  const total = Math.max(1, Math.min(40, Math.round(count)))
  const items: SpeedCalcQuestion[] = []
  for (let i = 0; i < total; i += 1) {
    const kind = pool[i % pool.length]!
    items.push(generators[kind](i + 1))
  }
  return items
}
