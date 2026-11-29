/** 未标注地区的筛选哨兵值（前后端约定） */
export const UNLABELED_REGION_FILTER = '__NONE__'

const JOINT_REGION = '联考'
const NATIONAL_REGION = '国考'

/**
 * 规范地区名 → 历史同义写法（单一数据源）。
 * normalizeRegionName 用它把同义写法归并为规范名，expandRegionAliases 用它展开筛选可命中的全部写法；
 * 两边同源，保证迁移/整理后写库的规范名与筛选、迁移匹配的写法不再分叉。
 * 只有确为地区名的条目才带「省/市」后缀写法，「事业单位」等非地区标签不会被硬拼后缀。
 */
const REGION_SYNONYMS: Readonly<Record<string, readonly string[]>> = {
  [NATIONAL_REGION]: [
    '国家公务员',
    '国家公务员考试',
    '国家公务员录用考试',
    '中央机关',
    '中央机关及其直属机构'
  ],
  [JOINT_REGION]: ['多省联考', '省联考'],
  黑龙江: ['黑龙江省', '黑龙江省考'],
  内蒙古: ['内蒙古自治区', '内蒙古省考'],
  北京: ['北京市', '北京市考'],
  天津: ['天津市', '天津市考'],
  上海: ['上海市', '上海市考'],
  重庆: ['重庆市', '重庆市考'],
  河北: ['河北省', '河北省考'],
  山西: ['山西省', '山西省考'],
  辽宁: ['辽宁省', '辽宁省考'],
  吉林: ['吉林省', '吉林省考'],
  江苏: ['江苏省', '江苏省考'],
  浙江: ['浙江省', '浙江省考'],
  安徽: ['安徽省', '安徽省考'],
  福建: ['福建省', '福建省考'],
  江西: ['江西省', '江西省考'],
  山东: ['山东省', '山东省考'],
  河南: ['河南省', '河南省考'],
  湖北: ['湖北省', '湖北省考'],
  湖南: ['湖南省', '湖南省考'],
  广东: ['广东省', '广东省考'],
  广西: ['广西壮族自治区', '广西自治区', '广西省考'],
  海南: ['海南省', '海南省考'],
  四川: ['四川省', '四川省考'],
  贵州: ['贵州省', '贵州省考'],
  云南: ['云南省', '云南省考'],
  西藏: ['西藏自治区', '西藏省考'],
  陕西: ['陕西省', '陕西省考'],
  甘肃: ['甘肃省', '甘肃省考'],
  青海: ['青海省', '青海省考'],
  宁夏: ['宁夏回族自治区', '宁夏自治区', '宁夏省考'],
  新疆: ['新疆维吾尔自治区', '新疆自治区', '新疆省考'],
  深圳: ['深圳市', '深圳市考'],
  广州: ['广州市', '广州市考'],
  新疆生产建设兵团: ['新疆兵团', '兵团']
}

/** 地区词（规范名与同义写法）→ 规范地区名 */
const TOKEN_CANONICAL = new Map<string, string>()
for (const [canonical, synonyms] of Object.entries(REGION_SYNONYMS)) {
  TOKEN_CANONICAL.set(canonical, canonical)
  for (const synonym of synonyms) TOKEN_CANONICAL.set(synonym, canonical)
}

function escapePattern(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 长词优先：「新疆生产建设兵团」「新疆维吾尔自治区」不会被「新疆」抢先命中 */
function buildTokenPattern(accept: (canonical: string) => boolean): string {
  return [...TOKEN_CANONICAL]
    .filter(([token, canonical]) => accept(canonical))
    .map(([token]) => token)
    .sort((a, b) => b.length - a.length)
    .map(escapePattern)
    .join('|')
}

const isSpecificRegion = (canonical: string): boolean =>
  canonical !== JOINT_REGION && canonical !== NATIONAL_REGION
/** 具体省份/直辖市/城市及兵团（独立考区） */
const SPECIFIC_RE = new RegExp(`(${buildTokenPattern(isSpecificRegion)})`)
const JOINT_RE = new RegExp(buildTokenPattern((canonical) => canonical === JOINT_REGION))
const NATIONAL_RE = new RegExp(buildTokenPattern((canonical) => canonical === NATIONAL_REGION))

/** 文本内的地区：出现具体省份时以省份为准，只有「联考」时为联考，没有任何省份才判国考词 */
function matchRegion(text: string): string | undefined {
  const specific = text.match(SPECIFIC_RE)?.[1]
  if (specific) return TOKEN_CANONICAL.get(specific)
  if (JOINT_RE.test(text)) return JOINT_REGION
  if (NATIONAL_RE.test(text)) return NATIONAL_REGION
  return undefined
}

/** 规范化地区名称，避免「江苏」与「江苏省」在筛选列表重复出现 */
export function normalizeRegionName(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  const exact = TOKEN_CANONICAL.get(trimmed)
  if (exact) return exact
  if (NATIONAL_RE.test(trimmed)) return NATIONAL_REGION
  return trimmed
}

/** 从试卷名、来源标注、标题或路径中提取规范化地区 */
export function extractRegionFromText(...inputs: Array<string | undefined>): string | undefined {
  for (const input of inputs) {
    if (!input) continue
    const text = input.trim()
    if (!text) continue
    const region = matchRegion(text)
    if (region) return region
  }
  return undefined
}

/** 展开规范化地区的历史同义写法，兼容旧库未重索引前的「北京市/江苏省/国家公务员考试」记录 */
export function expandRegionAliases(region: string): string[] {
  const trimmed = region.trim()
  if (!trimmed) return []
  const normalized = normalizeRegionName(trimmed)
  const aliases = new Set<string>([trimmed, normalized])
  for (const synonym of REGION_SYNONYMS[normalized] ?? []) aliases.add(synonym)
  return [...aliases]
}
