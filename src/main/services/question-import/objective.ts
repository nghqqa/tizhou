import { cleanExplanation, quarantineNumberStreamLine } from '../import-quality'
import {
  ANSWER_LEAD_LOOKAHEAD,
  ANSWER_MARK,
  ANSWER_RANGE_GLOBAL,
  ANSWER_RATE_MARK,
  ANSWER_SECTION,
  ANSWER_SUBSECTION_TITLE,
  BOILERPLATE_HEADING,
  CHAPTER_TITLE,
  EXAMPLE_QUESTION_NO,
  EXPLAIN_MARK,
  INLINE_ANSWER_LINE,
  isNamedSectionTitle,
  isNewMaterialAfterOptions,
  isSolutionBlockMark,
  MATERIAL_GROUP_HEADER,
  matchQuestionNo,
  materialText,
  META_MARK,
  NOISE,
  normalizeSectionTitle,
  OPTION_NO,
  ORIGIN_BRACKET_LEAD,
  ORIGIN_MARK,
  repairDriftedQuestionNumbers,
  SET_TITLE,
  SINGLE_ANSWER_GLOBAL,
  splitGluedQuestionInOption,
  stripTocSetTitleRuns,
  SUBGROUP_TITLE,
  TOC_HEADER,
  TOC_LEADER_TAIL
} from './lines'
import type { ParsedAnswerGroupsDetail, ParsedQuestion, ParsedSolution } from './types'

// 题本切题：期望题号状态机；目录页连续标题只认第一行；题号行丢失时跳号续切；选项换行并入末选项
// lineStart 为输入行数组的 0-based 起始行号（TOC 删除行已修正回输入索引），
// 与调用方 toLines 输出的行号对齐——来源页证据用
export function parseQuestionBook(inputLines: string[]): ParsedQuestion[] {
  const hasUsable = (list: ParsedQuestion[]): boolean =>
    list.some((question) => question.options.length >= 2)
  const questions = parseQuestionBookLines(inputLines, true)
  if (hasUsable(questions)) return questions
  // 目录页常印「参考答案」条目（页码另起一行）：书尾答案区的 break 会把目录之后的整本正文一并丢弃。
  // 首遍切不出任何带选项的真题时，把目录阶段（尚无带选项真题时）的答案区标记当目录残行重切一次；
  // 重切必须切出带选项的真题才采纳，否则维持首遍结果（独立答案册仍按零题走答案册通道，不产出伪题目）
  const retried = parseQuestionBookLines(inputLines, false)
  return hasUsable(retried) ? retried : questions
}

function parseQuestionBookLines(
  inputLines: string[],
  breakAtAnswerSection: boolean
): ParsedQuestion[] {
  const { lines: tocLines, removedRows } = stripTocSetTitleRuns(inputLines)
  // 过滤后索引 → 输入索引（TOC 删除仅发生在书首目录，正文索引平移由此修正）
  const inputIndexOf: number[] = []
  for (let index = 0; index < inputLines.length; index += 1)
    if (!removedRows.has(index)) inputIndexOf.push(index)
  // 题号漂移修复逐行等长替换，不影响上面的索引映射
  const lines = repairDriftedQuestionNumbers(tocLines)
  const questions: ParsedQuestion[] = []
  let setNo = 0
  let sectionTitle: string | undefined
  let sectionOffset = 0
  let sectionQuestionCount = 0
  let current: ParsedQuestion | null = null
  let expected = 1
  let nextOption: string | null = null
  let lastLineWasHeader = false
  let currentStartLine = 0
  // 内嵌答案行已把套号前进到下一个套：紧随其后的套/段标题只负责给这个新套命名，不再前进一次
  let setOpenedByInlineAnswer = false
  // 套内/篇内共享材料：套标题或「二、根据所给材料…」之后、小题之前的统计表/文字资料，附着给组内小题
  let setMaterial: string[] = []
  let materialRange: { start: number; end: number } | undefined
  // 当前材料缓冲来自材料组分隔头（而非单题前置材料）时，分隔头声明的结束题号才有约束力
  let materialFromGroupHeader = false
  let materialRangeEnd: number | undefined
  const closeQuestion = () => {
    if (current && current.stem) {
      current.lineStart = currentStartLine
      questions.push(current)
      if (sectionTitle) sectionQuestionCount += 1
    }
  }
  const createQuestion = (num: number, rest: string, inputLine: number): ParsedQuestion => {
    // 题号越出材料组声明的范围（如「回答3～4题」之后出现第 5 题）：本组材料不属于它，先清空再建题
    if (materialFromGroupHeader && materialRangeEnd !== undefined && num > materialRangeEnd) {
      setMaterial = []
      materialRange = undefined
      materialFromGroupHeader = false
      materialRangeEnd = undefined
    }
    setOpenedByInlineAnswer = false
    currentStartLine = inputLine
    expected = num + 1
    nextOption = 'A'
    return {
      set: setNo,
      num,
      stem: rest,
      options: [],
      ...(sectionTitle ? { sectionTitle } : {}),
      ...(sectionTitle && sectionOffset > 0 ? { sectionQuestionNum: sectionOffset + num } : {}),
      material: materialText(setMaterial),
      materialLineRange: materialRange
    }
  }
  for (const [lineIndex, line] of lines.entries()) {
    if (NOISE.test(line)) continue
    if (ANSWER_SECTION.test(line)) {
      // 书尾分组答案区不再属于题干。目录页的「参考答案」条目出现在任何带选项的真题之前时不是答案区：
      // 按目录残行跳过（同目录页头：不并入共享材料），并丢弃此前只靠封面/目录「N. 说明」行立起的伪题，
      // 否则它会把目录与正文一并吞进题干
      const usableStarted =
        questions.some((question) => question.options.length >= 2) ||
        (current !== null && current.options.length >= 2)
      if (!breakAtAnswerSection && !usableStarted) {
        current = null
        nextOption = null
        setMaterial = []
        materialRange = undefined
        materialFromGroupHeader = false
        materialRangeEnd = undefined
        continue
      }
      break
    }
    // 目录页头与点线目录引导行不并入共享材料，并清空此前累积的封面文字
    if (!current && (TOC_HEADER.test(line) || TOC_LEADER_TAIL.test(line))) {
      setMaterial = []
      materialRange = undefined
      continue
    }
    // 随节内嵌答案行（如夸夸刷「答案：1-5：ABADD 6-7：CA」）：结束上一题并开启下一节，防止污染末选项
    if (INLINE_ANSWER_LINE.test(line)) {
      closeQuestion()
      current = null
      nextOption = null
      setNo += 1
      expected = 1
      sectionTitle = undefined
      sectionOffset = 0
      sectionQuestionCount = 0
      setMaterial = []
      materialRange = undefined
      materialFromGroupHeader = false
      materialRangeEnd = undefined
      lastLineWasHeader = false
      setOpenedByInlineAnswer = true
      continue
    }
    const setTitle = line.match(SET_TITLE)
    if (setTitle) {
      const header = Number(setTitle[1] ?? '0')
      // 内嵌答案行已把套号前进到新套：套标题只做收尾重置，不再按印制套号推高（答案册按内嵌行次序记章）
      const openedByInlineAnswer = setOpenedByInlineAnswer
      if (!lastLineWasHeader && (openedByInlineAnswer || header > setNo)) {
        closeQuestion()
        if (!openedByInlineAnswer) setNo = header
        sectionTitle = undefined
        sectionOffset = 0
        sectionQuestionCount = 0
        current = null
        expected = 1
        nextOption = null
        setMaterial = []
        materialRange = undefined
        materialFromGroupHeader = false
        materialRangeEnd = undefined
      }
      lastLineWasHeader = true
      setOpenedByInlineAnswer = false
      continue
    }
    // 四海/酷酷刷具名段标题（如「考点刷题 1」「套题训练 1」「专项刷题一」「练习1 增量」）：切分新套并记录段名
    if (isNamedSectionTitle(line)) {
      const normalized = normalizeSectionTitle(line)
      if (!lastLineWasHeader && normalized !== sectionTitle) {
        closeQuestion()
        // 内嵌答案行已把套号前进到新套：段标题只负责命名，不再累加一次（否则与答案册错开一套）
        if (!setOpenedByInlineAnswer) setNo += 1
        sectionTitle = normalized
        sectionOffset = 0
        sectionQuestionCount = 0
        current = null
        expected = 1
        nextOption = null
        setMaterial = []
        materialRange = undefined
        materialFromGroupHeader = false
        materialRangeEnd = undefined
      }
      lastLineWasHeader = true
      setOpenedByInlineAnswer = false
      continue
    }
    // 具名段内分组标题（如四海「图推刷题1」下分「第一组/第二组」各 1~10 题）：
    // setNo 递增保持 (set, num) 与版面锚点唯一不冲突，同时延续 sectionTitle 与段内连续偏移量
    if (sectionTitle && SUBGROUP_TITLE.test(line)) {
      closeQuestion()
      if (sectionQuestionCount > 0) {
        setNo += 1
        sectionOffset = sectionQuestionCount
      }
      current = null
      expected = 1
      nextOption = null
      setMaterial = []
      materialRange = undefined
      materialFromGroupHeader = false
      materialRangeEnd = undefined
      lastLineWasHeader = false
      continue
    }
    // 资料分析 / 篇章阅读同套内多篇材料分隔头（如「# 二、根据所给材料，回答6～10题。」「阅读下文，回答26~30题。」）：
    // 结束前一篇末题并切换新材料缓冲，且当分隔头给出起始题号时同步 expected（支持 26~30、111~115 跳段衔接）
    const materialHeader = line.match(MATERIAL_GROUP_HEADER)
    if (materialHeader) {
      closeQuestion()
      current = null
      nextOption = null
      setMaterial = []
      materialRange = undefined
      materialFromGroupHeader = true
      const rangeStart = Number(materialHeader[1] ?? '0')
      const rangeEnd = Number(materialHeader[2] ?? '0')
      materialRangeEnd = rangeEnd >= 1 && rangeEnd <= 200 ? rangeEnd : undefined
      if (rangeStart >= 1 && rangeStart <= 200) expected = rangeStart
      lastLineWasHeader = false
      continue
    }
    lastLineWasHeader = false
    const match = matchQuestionNo(line)
    if (match) {
      const num = match.num
      const rest = match.rest
      const inputLine = inputIndexOf[lineIndex] ?? lineIndex
      const isExample = EXAMPLE_QUESTION_NO.test(line)
      if (
        !current &&
        (num === 1 ||
          num === expected ||
          (setNo > 0 && num > expected && num <= expected + 5) ||
          (isExample && num >= 1))
      ) {
        if (setNo === 0) setNo = 1
        // 前一题已因独立图/新材料提前收尾（expected > 5）时，新题号回到 1 须递增套号防 1-1 碰撞
        else if (num === 1 && expected > 5) {
          setNo += 1
          sectionTitle = undefined
          sectionOffset = 0
          sectionQuestionCount = 0
        }
        current = createQuestion(num, rest, inputLine)
        continue
      }
      if (num === expected && current) {
        closeQuestion()
        current = createQuestion(num, rest, inputLine)
        continue
      }
      if (num === 1 && current && current.num >= 5) {
        closeQuestion()
        setNo += 1
        sectionTitle = undefined
        sectionOffset = 0
        sectionQuestionCount = 0
        setMaterial = []
        materialRange = undefined
        materialFromGroupHeader = false
        materialRangeEnd = undefined
        current = createQuestion(1, rest, inputLine)
        continue
      }
      // OCR 偶尔丢失题号行（或例题跨页跳号）：当前题结构完整时允许跳号续切，避免后续题目全部并入前一题
      if (
        num > expected &&
        num <= expected + (isExample ? 10 : 5) &&
        current &&
        current.options.length >= 3
      ) {
        closeQuestion()
        current = createQuestion(num, rest, inputLine)
        continue
      }
    }
    // 题目未开始时：非题号/选项的正文行累积为该篇共享材料（过滤复盘/用时等册页结构性提示行）
    if (!current) {
      if (BOILERPLATE_HEADING.test(line)) continue
      setMaterial.push(line)
      const inputLine = inputIndexOf[lineIndex] ?? lineIndex
      materialRange = materialRange
        ? { start: materialRange.start, end: inputLine }
        : { start: inputLine, end: inputLine }
      continue
    }
    if (current && nextOption) {
      const option = line.match(OPTION_NO)
      if (option && option[1] === nextOption) {
        const optText = option[2] ?? option[3] ?? ''
        if (nextOption === 'D') {
          const glued = splitGluedQuestionInOption(optText, expected)
          if (glued) {
            current.options.push({ key: 'D', text: glued.optionTail })
            closeQuestion()
            const inputLine = inputIndexOf[lineIndex] ?? lineIndex
            current = createQuestion(glued.num, glued.rest, inputLine)
            continue
          }
        }
        current.options.push({ key: option[1] ?? '', text: optText })
        nextOption =
          nextOption === 'A' ? 'B' : nextOption === 'B' ? 'C' : nextOption === 'C' ? 'D' : null
        continue
      }
    }
    if (current) {
      const lastOption = current.options[current.options.length - 1]
      if (current.options.length > 0 && lastOption) {
        // D 选项续行粘连下一题真题头（如 `……的新动力9.【2026国考】…`）：拆出下一题
        if (current.options.length === 4) {
          const glued = splitGluedQuestionInOption(line, expected)
          if (glued) {
            lastOption.text += glued.optionTail
            closeQuestion()
            const inputLine = inputIndexOf[lineIndex] ?? lineIndex
            current = createQuestion(glued.num, glued.rest, inputLine)
            continue
          }
        }
        // D 选项完整后紧跟独立统计表/图片/新资料段：结束本题并转为下一题的前置材料，绝不污染 D 选项
        if (current.options.length === 4 && isNewMaterialAfterOptions(line, lastOption.text)) {
          closeQuestion()
          current = null
          nextOption = null
          const inputLine = inputIndexOf[lineIndex] ?? lineIndex
          setMaterial = [line]
          materialRange = { start: inputLine, end: inputLine }
          // 单题前置材料：与上一个材料组分隔头声明的题号范围无关
          materialFromGroupHeader = false
          materialRangeEnd = undefined
          continue
        }
        lastOption.text += line
      } else {
        current.stem += line
      }
    }
  }
  closeQuestion()
  return questions
}

// 解析册：只提取【参考答案】【题型与文段类型】【实战解析】标记块
// events 参数仅供诊断（传入数组时输出状态机轨迹），生产调用不传
export function parseSolutionBook(
  inputLines: string[],
  events?: string[]
): Map<string, ParsedSolution> {
  const { lines: tocLines, removedRows } = stripTocSetTitleRuns(inputLines)
  const inputIndexOf: number[] = []
  for (let index = 0; index < inputLines.length; index += 1)
    if (!removedRows.has(index)) inputIndexOf.push(index)
  const lines = tocLines
  const solutions = new Map<string, ParsedSolution>()
  const emit = (message: string): void => {
    if (events) events.push(message)
  }
  let setNo = 0
  let current: ParsedSolution | null = null
  let expected = 1
  let inExplanation = false
  let lastLineWasHeader = false
  let excerptLines: string[] = []
  let lineNumber = 0
  let solutionStartLine = 0
  const registerSolution = (key: string): void => {
    current!.lineStart = solutionStartLine
    solutions.set(key, current!)
  }
  // 解析体内的「1.」是否为真实新套首题的判别证据：同行带真题出处括号（如「1.（2020联考）…」
  // 「1.【2023国考】…」），或同行/其后（下一题号行、套/段标题之前）紧随题块标记
  // （【参考答案】/【题型…】/【实战解析】）：重印题干后接这些标记是题块的前导结构，正文分点没有
  const hasAnswerLeadStructure = (lineIndex: number, line: string, rest: string): boolean => {
    if (ORIGIN_BRACKET_LEAD.test(rest)) return true
    if (isSolutionBlockMark(line)) return true
    const lookaheadEnd = Math.min(lines.length, lineIndex + 1 + ANSWER_LEAD_LOOKAHEAD)
    for (let next = lineIndex + 1; next < lookaheadEnd; next += 1) {
      const following = lines[next] ?? ''
      if (isSolutionBlockMark(following)) return true
      if (matchQuestionNo(following) || SET_TITLE.test(following) || isNamedSectionTitle(following))
        return false
    }
    return false
  }
  // 「【实战解析】」标记后的同行文本（无标记返回 undefined）
  const explanationTail = (text: string): string | undefined => {
    const parts = text.split(EXPLAIN_MARK)
    return parts.length > 1 ? parts.slice(1).join('').trim() : undefined
  }
  const appendExplanation = (text: string): void => {
    if (!text) return
    current!.explanation += (current!.explanation ? '\n' : '') + quarantineNumberStreamLine(text)
  }
  for (const [lineIndex, line] of lines.entries()) {
    lineNumber += 1
    solutionStartLine = inputIndexOf[lineIndex] ?? lineIndex
    if (NOISE.test(line)) continue
    const setTitle = line.match(SET_TITLE)
    if (setTitle) {
      const header = Number(setTitle[1] ?? '0')
      // 与题本同规则：连续标题串只认第一行，防目录页推高套号
      if (header > setNo && !lastLineWasHeader) {
        emit(`SET ${setNo}->${header} @${lineNumber}`)
        setNo = header
        expected = 1
        current = null
      } else {
        emit(`SET-IGNORE ${header} @${lineNumber} (cur=${setNo})`)
      }
      lastLineWasHeader = true
      continue
    }
    lastLineWasHeader = false
    const match = matchQuestionNo(line)
    if (match) {
      const num = match.num
      emit(`Q num=${num} exp=${expected} @${lineNumber}`)
      const rest = match.rest
      const origin = rest.match(ORIGIN_MARK)
      const originData = origin
        ? {
            year: Number(origin[1] ?? '0'),
            region: origin[2] ?? '',
            rate: Number(origin[3] ?? '0')
          }
        : undefined
      // 保留题号同行的重印题干首行（剥离出处括号标记）：资料分析题干多为单行，
      // 丢弃首行会导致 stemExcerpt 只剩 A-D 选项，触发整书配对误拦截
      const stemHead = (origin ? rest.slice(origin[0].length) : rest).trim()
      const onExpectedOrJump = num === expected || (num > expected && num <= expected + 5)
      if (onExpectedOrJump && (current || setNo > 0)) {
        // 跳号容错：解析册里常有题干行被吞（如「2.2022年」被当小数），导致后续题号整体
        // 前移一位。允许 ≤5 的前进跳号按真实题号落位，否则一套之内一旦错位整批失配。
        // 块未开启时（套标题后首条题号行被吞、上一块被终止）与题本对称：已有套号的前提下，
        // 期望号或 ≤5 的前进跳号同样按真实题号开块，不再把整套解析丢到下一套
        current = {
          set: setNo,
          num,
          answer: '',
          qtype: '',
          explanation: '',
          stemExcerpt: undefined,
          origin: originData
        }
        registerSolution(`${setNo}-${num}`)
        inExplanation = false
        excerptLines = stemHead ? [stemHead] : []
        expected = num + 1
        continue
      }
      if (num === 1 && !current) {
        if (setNo === 0) setNo = 1
        current = {
          set: setNo,
          num: 1,
          answer: '',
          qtype: '',
          explanation: '',
          stemExcerpt: undefined,
          origin: originData
        }
        registerSolution(`${setNo}-1`)
        inExplanation = false
        excerptLines = stemHead ? [stemHead] : []
        expected = 2
        continue
      }
      if (num === 1 && current && current.num >= 5) {
        if (inExplanation && !hasAnswerLeadStructure(lineIndex, line, rest)) {
          // 解析体内的正文分点（「1. 第一步…」）不是新套首题：既无真题出处、其后也不紧跟
          // 题块标记时并入解析，否则伪造出的 (set,1) 块会把下一套的答案串位
          emit(`Q-EXPLAIN-POINT num=${num} @${lineNumber}`)
          appendExplanation(line)
          continue
        }
        setNo += 1
        current = {
          set: setNo,
          num: 1,
          answer: '',
          qtype: '',
          explanation: '',
          stemExcerpt: undefined,
          origin: originData
        }
        registerSolution(`${setNo}-1`)
        inExplanation = false
        excerptLines = stemHead ? [stemHead] : []
        expected = 2
        continue
      }
      if (current && inExplanation) {
        // 解析途中出现无序题号行：下一题块的重印题干（题号被 OCR 重排或跳号超限）——
        // 终止当前块，重印内容不并入上一题的解析
        current = null
        inExplanation = false
        excerptLines = []
        continue
      }
    }
    if (!current) continue
    const explain = explanationTail(line)
    const answer = line.match(ANSWER_MARK)
    const rateAnswer = line.match(ANSWER_RATE_MARK)
    if (answer || rateAnswer) {
      if (current && current.answer) {
        // 当前块已有答案却又出现答案标记：下一题块的重印区已开始而题号行被 OCR
        // 吞掉——终止当前块，下一题的题干/答案/解析不串入上一题
        current = null
        inExplanation = false
        excerptLines = []
        continue
      }
      // 【参考答案】前的重印文本冻结为配对校验依据
      current.stemExcerpt = excerptLines.join('').slice(0, 160)
      excerptLines = []
      if (answer) current.answer = answer[1] ?? ''
      else {
        current.answer = rateAnswer![1] ?? ''
        const ratePercent = Number(rateAnswer![2] ?? '')
        if (Number.isFinite(ratePercent) && ratePercent > 0)
          current.answerRate = Math.min(1, Math.max(0, ratePercent / 100))
      }
      inExplanation = false
      // 「【参考答案】A【实战解析】…」同行：答案标记之后的解析文本不丢
      if (explain !== undefined) {
        inExplanation = true
        appendExplanation(explain)
      }
      continue
    }
    const meta = line.match(META_MARK)
    if (meta) {
      // 「【题型…】…【实战解析】…」同行：题型只取到解析标记前，其后文本属于解析
      current.qtype = ((meta[1] ?? '').split(EXPLAIN_MARK)[0] ?? '').trim()
      inExplanation = false
      if (explain !== undefined) {
        inExplanation = true
        appendExplanation(explain)
      }
      continue
    }
    if (explain !== undefined) {
      // 「【实战解析】」标记同行的剩余文本是解析首行
      inExplanation = true
      appendExplanation(explain)
      continue
    }
    if (inExplanation) appendExplanation(line)
    else excerptLines.push(line)
  }
  // 解析清洗阶段：水印剥离/圆圈数字分类/段落重建/可读性检查（纯函数，可独立测试）
  for (const solution of solutions.values()) {
    if (!solution.explanation) continue
    const cleanup = cleanExplanation(solution.explanation)
    solution.explanation = cleanup.cleaned
    const warnings = [...cleanup.readabilityWarnings]
    if (cleanup.removedWatermarks.length)
      warnings.unshift(`解析已清洗 ${cleanup.removedWatermarks.length} 个水印片段`)
    if (warnings.length) solution.cleanupWarnings = warnings
  }
  return solutions
}

// 标题与答案被表格单元格/OCR 合并到同一行（如「第一篇 中心理解 1-5:BBDBC」「考点刷题 1 1-5 ACDDA」）：
// 以行内首个答案片段为界切出标题头部；没有答案片段或答案顶格（无标题头部）时返回 undefined
function splitMergedTitleLine(text: string): { title: string; answers: string } | undefined {
  let start = -1
  for (const hit of text.matchAll(ANSWER_RANGE_GLOBAL)) {
    start = hit.index ?? -1
    break
  }
  for (const hit of text.matchAll(SINGLE_ANSWER_GLOBAL)) {
    const index = (hit.index ?? -1) + (hit[0].length - hit[0].trimStart().length)
    if (start < 0 || index < start) start = index
    break
  }
  if (start <= 0) return undefined
  const title = text.slice(0, start).trim()
  return title ? { title, answers: text.slice(start) } : undefined
}

// 书尾分组答案 / 独立答案册 / 随节内嵌答案：
// 支持「第N篇」「考点刷题 1」「练习1 增量」「第一练：①...」等段标题；
// 支持同行多段与无冒号（四海「1-5 CADAD 6-10 BABBD」）、带冒号（花生/酷酷刷「1-5:BBDBC」）、
// 随节内嵌（「答案：1-5：ABADD 6-7：CA」）及单题答案（「6：B」）。
// OCR/印刷偶发起止号印重（如「11-15 ... 15-20 ...」），以每段上一组的结束号 +1 自动修正起始号。
export function parseAnswerGroupsDetailed(lines: string[]): ParsedAnswerGroupsDetail {
  const bySet = new Map<string, string>()
  const bySection = new Map<string, string>()
  let chapter = 0
  let sectionTitle: string | undefined
  // 段内偏移：具名段下「第一组/第二组」重置印制题号，段内连续号 = 偏移 + 组内题号（与题本 sectionQuestionNum 同口径）
  let sectionOffset = 0
  // 当前段内已记录答案的最大段内连续号（即使前面漏识别个别题号，后续分组仍按最大题号顺延，避免覆盖末尾题）
  let sectionMaxNum = 0
  let inAnswerSection = false
  let inlineSectionOpen = false
  let lastEnd = 0
  // 段内分组标题之后的首个答案片段到来时才能判断组内题号是「重置」（重新从 1 起）还是「连续」：
  // 只有重置才前进章节号并维护段内偏移（与题本的分组处理对称），连续编号的分组只是视觉分隔，保持既有行为
  let subgroupPending = false

  const record = (num: number, answer: string): void => {
    bySet.set(`${chapter}-${num}`, answer)
    if (!sectionTitle) return
    const sectionNum = sectionOffset + num
    if (sectionNum > sectionMaxNum) sectionMaxNum = sectionNum
    bySection.set(`${sectionTitle}-${sectionNum}`, answer)
  }

  // 分组标题后的首个题号不大于上一组结束号 → 题号重置：lastEnd 清零、章节号前进、段内偏移接管连续号
  const resolveSubgroup = (firstNum: number): void => {
    if (!subgroupPending) return
    subgroupPending = false
    if (!(firstNum <= lastEnd && lastEnd > 0)) return
    if (sectionMaxNum > 0) {
      chapter += 1
      sectionOffset = sectionMaxNum
    }
    lastEnd = 0
  }

  const recordRange = (startRaw: number, printedEnd: number, lettersRaw: string): void => {
    resolveSubgroup(startRaw)
    if (chapter === 0) chapter = 1
    let start = startRaw
    const letters = lettersRaw.toUpperCase()
    if (start <= lastEnd && lastEnd > 0) start = lastEnd + 1
    const count = Math.min(letters.length, Math.max(1, printedEnd - start + 1))
    for (let offset = 0; offset < count; offset += 1) {
      const ans = letters[offset] ?? ''
      if (!ans) continue
      record(start + offset, ans)
    }
    lastEnd = start + count - 1
  }

  const extractAnswersFromLine = (text: string): number => {
    let hits = 0
    for (const hit of text.matchAll(ANSWER_RANGE_GLOBAL)) {
      recordRange(Number(hit[1] ?? '0'), Number(hit[2] ?? '0'), hit[3] ?? '')
      hits += 1
    }
    // 剥离已匹配的区间片段后再扫同行残留单题答案（如「1-1：B 2：A」「1-5：ABADD 6：C」）
    const remainder = hits > 0 ? text.replace(ANSWER_RANGE_GLOBAL, ' ') : text
    for (const hit of remainder.matchAll(SINGLE_ANSWER_GLOBAL)) {
      const num = Number(hit[1] ?? '0')
      const ans = (hit[2] ?? '').toUpperCase()
      if (num <= 0 || !ans) continue
      resolveSubgroup(num)
      if (chapter === 0) chapter = 1
      record(num, ans)
      lastEnd = Math.max(lastEnd, num)
      hits += 1
    }
    return hits
  }

  const expandAnswerLine = (rawLine: string): string[] => {
    // RapidDoc 常把整页多套参考答案合并进单个 HTML <table>（如「专项刷题一：…专项刷题二：…」），
    // 按 <tr> 拆行后逐行识别段标题与区间答案，避免跨段覆盖
    if (!/<tr\b/i.test(rawLine)) return [rawLine]
    const rows = rawLine.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi) ?? []
    if (rows.length === 0) return [rawLine]
    return rows
      .map((row) => {
        const cells = row.match(/<t[dh]\b[^>]*>[\s\S]*?<\/t[dh]>/gi) ?? []
        return (cells.length ? cells : [row])
          .map((cell) =>
            cell
              .replace(/<[^>]+>/g, ' ')
              .replace(/\s+/g, ' ')
              .trim()
          )
          .filter(Boolean)
          .join(' ')
      })
      .filter(Boolean)
  }

  const isSubgroupTitle = (text: string): boolean =>
    Boolean(sectionTitle) && SUBGROUP_TITLE.test(text)
  const isTitleLine = (text: string): boolean =>
    CHAPTER_TITLE.test(text) ||
    isNamedSectionTitle(text) ||
    ANSWER_SUBSECTION_TITLE.test(text) ||
    isSubgroupTitle(text)
  // 章节标题 / 具名段标题 / 中文序号小节 / 段内分组标题：切换章节并重置题号
  const applyTitle = (title: string): void => {
    if (isSubgroupTitle(title)) {
      // 段内分组标题（如四海「图推刷题1」下的「第一组/第二组」）：段名延续；
      // 章节号与段内偏移等到组内首个题号到来时按「重置 / 连续」判定（见 resolveSubgroup）
      subgroupPending = true
      return
    }
    subgroupPending = false
    chapter += 1
    sectionTitle = isNamedSectionTitle(title) ? normalizeSectionTitle(title) : undefined
    sectionOffset = 0
    sectionMaxNum = 0
    lastEnd = 0
  }

  for (const line of lines) {
    if (ANSWER_SECTION.test(line)) {
      inAnswerSection = true
      inlineSectionOpen = false
      continue
    }
    // 随节内嵌答案行（如夸夸刷「答案：1-5：ABADD 6-7：CA」）：不必等待书尾参考答案区
    if (!inAnswerSection && INLINE_ANSWER_LINE.test(line)) {
      chapter += 1
      sectionTitle = undefined
      sectionOffset = 0
      sectionMaxNum = 0
      subgroupPending = false
      lastEnd = 0
      inlineSectionOpen = true
      const body = line.replace(/^#{0,4}\s*(?:参考)?答案\s*[:：]\s*/, '')
      extractAnswersFromLine(body)
      continue
    }
    if (!inAnswerSection && inlineSectionOpen) {
      if (extractAnswersFromLine(line) > 0) continue
      inlineSectionOpen = false
    }
    if (!inAnswerSection) continue
    for (const subLine of expandAnswerLine(line)) {
      // 标题与答案合并同行（表格单元格或 OCR 粘连）：先按标题头部切换章节，
      // 再从同行剩余部分提取答案，而不是把整行当标题丢弃
      const merged = splitMergedTitleLine(subLine)
      const title = merged ? merged.title : subLine
      if (isTitleLine(title)) {
        applyTitle(title)
        if (merged) extractAnswersFromLine(merged.answers)
        continue
      }
      extractAnswersFromLine(subLine)
    }
  }
  return { bySet, bySection, count: bySet.size }
}

export function parseAnswerGroups(lines: string[]): Map<string, string> {
  return parseAnswerGroupsDetailed(lines).bySet
}
