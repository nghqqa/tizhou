/**
 * 题目与材料 Markdown 渲染规范化（桌面端 / 网页端 / App 端 / 打印导出共用）：
 * 1. 把句中表示填空横线的连续不换行空格（\u00A0 / \u3000）与连续下划线（___）统一渲染为清晰的下划线元素，
 *    避免空格隐身、也避免 CommonMark 把同段多个 `_____` 解析成 `__加粗__` 吞掉横线；
 * 2. 保护段首正常缩进、代码块、链接与图片地址不被误改；
 * 3. 转义 `<x<20-x`、`<y<1` 等数学不等式里的单字母 `<a`，防止 rehype-raw 将其误判为非法 HTML 标签吞掉；
 * 4. 识别行内公式小图（formula-*.png），交由渲染层按行内排版而非整行居中展示。
 */

const FORMULA_ASSET_PATTERN = /(?:^|\/)formula-[^/?#]+\.(?:png|webp|gif|svg)$/i

export function isFormulaAssetPath(src: string | undefined): boolean {
  if (!src) return false
  const clean = src.split(/[?#]/, 1)[0] ?? ''
  return FORMULA_ASSET_PATTERN.test(clean.replace(/\\/g, '/'))
}

function blankSizeClass(rawLength: number): 'tz-blank--sm' | 'tz-blank--md' | 'tz-blank--lg' {
  if (rawLength >= 12) return 'tz-blank--lg'
  if (rawLength >= 6) return 'tz-blank--md'
  return 'tz-blank--sm'
}

function makeBlankHtml(rawLength: number): string {
  return `<span class="tz-blank ${blankSizeClass(rawLength)}" aria-label="填空横线"></span>`
}

// 句中空白横线：连续 3 个以上的 [\u00A0\u3000 ]，且至少包含 3 个不换行/全角空格，
// 或包含 2 个以上不换行/全角空格且总长 >= 4（覆盖 "\u00A0 \u00A0 \u00A0" 交替写法），绝不误伤普通单空格。
const INLINE_SPACE_BLANK_RE = /[\u00A0\u3000 ]{3,}/g
const UNDERSCORE_BLANK_RE = /_{3,}/g
// 句首紧接中文标点的连续不换行空格（如 "\u00A0\u00A0\u00A0\u00A0，让绿水青山…"）：是句首填空而非段落缩进
const LEADING_PUNCT_RE = /^[，。、；：？！]/
// 数学不等式里的 `<x<20-x` / `<y<1` / `<a+1`：单字母后紧跟运算符或右括号，不是 HTML 标签
const MATH_LT_VAR_RE = /<([a-zA-Z])(?=[<=+\-*/)])/g

export function isInlineBlankSpaceRun(run: string): boolean {
  const specialCount = (run.match(/[\u00A0\u3000]/g) || []).length
  return specialCount >= 3 || (specialCount >= 2 && run.length >= 4)
}

function normalizeTextLine(line: string): string {
  const leadMatch = /^[\t \u00A0\u3000]*/.exec(line)
  const lead = leadMatch ? leadMatch[0] : ''
  let body = line.slice(lead.length)

  let normalizedLead = lead
  if (lead.length >= 3 && LEADING_PUNCT_RE.test(body) && isInlineBlankSpaceRun(lead)) {
    normalizedLead = makeBlankHtml(lead.length)
  }

  body = body.replace(INLINE_SPACE_BLANK_RE, (run) =>
    isInlineBlankSpaceRun(run) ? makeBlankHtml(run.length) : run
  )
  body = body.replace(UNDERSCORE_BLANK_RE, (run) => makeBlankHtml(run.length))
  body = body.replace(MATH_LT_VAR_RE, '&lt;$1')

  return normalizedLead + body
}

// 保护围栏代码块、行内代码、Markdown 链接/图片语法，避免误伤路径中的下划线或代码内容
const PROTECTED_SEGMENT_RE = /```[\s\S]*?```|`[^`\r\n]+`|!?\[[^\]]*\]\([^)\r\n]+\)/g

export function normalizeQuestionMarkdown(raw: string): string {
  if (!raw) return raw
  // 快路径：不含不换行/全角空格、连续下划线或 `<字母` 时直接返回
  if (!/[\u00A0\u3000]|_{3,}|<[a-zA-Z]/.test(raw)) return raw

  const placeholders: string[] = []
  const masked = raw.replace(PROTECTED_SEGMENT_RE, (segment) => {
    const token = `\u0000TZP${placeholders.length}\u0000`
    placeholders.push(segment)
    return token
  })

  const normalized = masked
    .split('\n')
    .map((line) => {
      const hasCr = line.endsWith('\r')
      const content = hasCr ? line.slice(0, -1) : line
      return normalizeTextLine(content) + (hasCr ? '\r' : '')
    })
    .join('\n')

  if (placeholders.length === 0) return normalized
  return normalized.replace(/\u0000TZP(\d+)\u0000/g, (_, idx) => placeholders[Number(idx)] ?? '')
}

/**
 * 给打印/导出（已做 HTML 转义后的纯文本片段）渲染与界面一致的填空下划线，
 * 避免导出的 A4 试卷里 `\u00A0` 填空变成一片空白。
 */
export function renderBlanksInEscapedPlainText(escapedLine: string): string {
  const leadMatch = /^[\t \u00A0\u3000]*/.exec(escapedLine)
  const lead = leadMatch ? leadMatch[0] : ''
  let body = escapedLine.slice(lead.length)

  let normalizedLead = lead
  if (lead.length >= 3 && LEADING_PUNCT_RE.test(body) && isInlineBlankSpaceRun(lead)) {
    normalizedLead = `<span class="pdf-blank ${blankSizeClass(lead.length)}"></span>`
  }

  body = body.replace(INLINE_SPACE_BLANK_RE, (run) =>
    isInlineBlankSpaceRun(run)
      ? `<span class="pdf-blank ${blankSizeClass(run.length)}"></span>`
      : run
  )
  body = body.replace(
    UNDERSCORE_BLANK_RE,
    (run) => `<span class="pdf-blank ${blankSizeClass(run.length)}"></span>`
  )
  return normalizedLead + body
}
