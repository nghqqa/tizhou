export type MethodGuideTopic =
  'data-analysis' | 'quantity' | 'verbal' | 'reasoning' | 'common-sense' | 'shenlun' | 'strategy'

export interface MethodGuideEntry {
  topic: MethodGuideTopic
  title: string
  aliases: string[]
  summary: string
  promptAddon: string
  coreSteps: string[]
  quickRules: string[]
  commonTraps: string[]
}

export interface CheatCardItem {
  label: string
  detail: string
}

export interface CheatCardSection {
  title: string
  items: CheatCardItem[]
}

export interface CheatCardModule {
  key: '资料分析' | '数量关系' | '判断推理' | '言语理解' | '政治理论' | '常识判断'
  label: string
  sections: CheatCardSection[]
}

export const METHOD_GUIDES: readonly MethodGuideEntry[] = [
  {
    topic: 'data-analysis',
    title: '资料分析解题与速算规范',
    aliases: ['资料分析', '速算', '百化分', '截位', '份数法', '假设分配', '资料综合分析'],
    summary:
      '核心围绕基期/现期/增长率/增长量四要素，先看选项差距定截位，优先用百化分份数法与假设分配提速，严查时间与单位陷阱。',
    promptAddon: [
      '1. **题型与要素定位**：先点明题干关键词对应的考点（基期、现期、增长率、增长量、比重、平均数、倍数或综合分析），明确四要素关系。',
      '2. **看选项定截位**：必须在计算前先观察选项差距——首位不同分母一般截 2 位；首位相同、次位不同截 3 位；先估算量级再比首两位，避免无谓精算。',
      '3. **速算过程必显式**：除法展示截位直除步骤；遇到常见百分数优先用百化分（当增长率 r ≈ 1/n 时，增长量 ≈ 现期 / (n + 1)、减少量 ≈ 现期 / (n - 1)）或假设分配；比较大小可用直除/化同/差分法。',
      '4. **常见陷阱核查**：结尾提醒检查时间点（基期/现期/累计）、同比 vs 环比、单位换算（亿元/万元、%/‰）及“不足/超过”“上升/下降”。'
    ].join('\n'),
    coreSteps: [
      '先读问题划时间、主体与统计指标，确定所求公式（A/B/R/X 关系）',
      '回材料只定位相关段落或表格行列，综合分析题优先从 C/D 易验证项入手',
      '先看选项首位与次位差距决定截 2 位还是截 3 位，优先使用百化分或假设分配估算',
      '对照时间段、同比环比、百分比与百分点及单位完成终检'
    ],
    quickRules: [
      '截位直除：首位不同截 2 位；首位同、第二位不同截 3 位；首位为 1 误差偏大建议保留 3 位',
      '份数法求增长量：若增长率 r = 1/n，增长量 ≈ 现期 / (n + 1)；若下降 r = -1/n，减少量 ≈ 现期 / (n - 1)',
      '间隔增长率：R = r1 + r2 + r1 × r2；混合增长率居中且偏向基数较大者',
      '两期比重差：(A/B) × (a - b)/(1 + a)，优先判方向（a > b 上升）与数值上限（常小于 |a - b|）'
    ],
    commonTraps: [
      '时间坑：问基期给现期、求“累计”误看“当月”、跨年基期年份数错',
      '概念坑：增长率(%) 与增长量(带单位)、顺差与逆差、同比与环比混淆',
      '单位坑：材料“亿元”与选项“万元”、百分比与千分比、成数与百分点'
    ]
  },
  {
    topic: 'quantity',
    title: '数量关系挑题与速解规范',
    aliases: ['数量', '数量关系', '数学运算', '工程', '行程', '利润', '容斥', '排列组合', '概率'],
    summary:
      '强调考场分层挑题策略：先拿工程、利润、容斥、年龄、基础几何等高性价比题，优先用赋值、比例和代入排除替代复杂方程。',
    promptAddon: [
      '1. **性价比与题型判断**：说明所属高频题型（工程/行程/利润/容斥/排列组合/概率/年龄/最值/几何）及考场拿分优先级。',
      '2. **速解路径优先**：优先展示赋值法（设公倍数/比例值/特值）、代入排除（整除、奇偶、尾数特性）或比例法（正反比），尽量减少多元硬方程。',
      '3. **易错提示与取舍**：标出审题关键限定（“至少/至多”“相同/不同名额”“含本数/不含”）；若属耗时偏高的复杂组合或递推，点明考场先跳过、用已排选项辅助判断的策略。'
    ].join('\n'),
    coreSteps: [
      '快速识别题干结构：优先挑文字较短、模型清晰的工程、利润、容斥、年龄和基础几何题',
      '优先用整除/奇偶/大小范围排除选项，能代入不硬算',
      '遇相对关系无具体总量时果断赋值（给定时间赋最小公倍数，给效率比按比赋值，利润成本常赋 100）',
      '耗时超过 90 秒仍无头绪的复杂题果断标记跳过'
    ],
    quickRules: [
      '两集合容斥：总数 - 都不满足 = A + B - A∩B',
      '三集合标准型：总数 - 都不 = A + B + C - AB - AC - BC + ABC；非标准型：A + B + C - 只满足两项 - 2×三项都',
      '排列组合高频法：相邻用捆绑、不相邻用插空、相同名额分配用隔板法 C(n-1, m-1)',
      '相遇追及：S相 = (v1 + v2)t；S追 = (v1 - v2)t；流水顺逆水 v顺 = v船 + v水，v逆 = v船 - v水'
    ],
    commonTraps: [
      '工程中途休息或效率变化未分段核算实际工作时间',
      '容斥问题混淆“至少两项/只满足两项”与“标准公式中的交集”',
      '概率未分清总样本空间是“有序排列”还是“无序组合”'
    ]
  },
  {
    topic: 'verbal',
    title: '言语理解语境与结构规范',
    aliases: ['言语', '言语理解', '逻辑填空', '片段阅读', '中心理解', '语句排序', '细节判断'],
    summary:
      '拒绝凭语感猜测：逻辑填空靠四种语境对应与搭配辨析，片段阅读靠关联词、行文脉络与中心句定位，语句排序抓首句与指代捆绑。',
    promptAddon: [
      '1. **结构与标志词定位**：避免用“读起来通顺”解释答案。片段阅读/语句表达先提取转折、因果、必要条件（“只有……才……”“需要”）等关联词及行文结构（总分/分总/提出问题-分析-对策）。',
      '2. **逻辑填空四对应**：明确指明空格属于反义对应、并列对应、递进对应还是解释对应，再结合语义轻重、感情色彩与固定搭配排除。',
      '3. **干扰项定性**：清晰指出错误选项属于无中生有、偷换概念/主体、因果倒置、绝对化还是片面/背景表述。'
    ].join('\n'),
    coreSteps: [
      '中心理解题先看提问方式，再读文段划转折词（但/然而/事实上）、结论词（因此/可见）与对策句',
      '逻辑填空先分析上下文对应关系（反义/并列/递进/解释），确定语义基调再比对词素差异与搭配',
      '语句排序先比首句（背景/定义常为首句，指代词/关联后半句非首句），再用相同话题和时空顺序捆绑确定选项',
      '细节判断坚持回原文逐字比对主体、时态（已然/未然）与程度词'
    ],
    quickRules: [
      '对策导向文段：出现“问题表现+原因+必须/需要/亟须……”时，正确选项多为针对性对策或对策总结',
      '逻辑填空辨析四维：语义轻重、搭配对象（抽象 vs 具体）、感情色彩（褒/贬/中性）、适用范围',
      '详情纠偏三高危：偷换概念、时态混淆（将趋势写成已实现）、强加或倒置因果'
    ],
    commonTraps: [
      '只看转折后第一句而忽略文段最后的尾句落脚点（二次转折或结论升华）',
      '误把举例子、列数据或背景铺垫当成作者核心观点',
      '语句填空只看空前半句，未核对空格后文承接话题是否一致'
    ]
  },
  {
    topic: 'reasoning',
    title: '判断推理规律排查与要素对照规范',
    aliases: [
      '判断',
      '判断推理',
      '图推',
      '图形推理',
      '定义判断',
      '类比推理',
      '逻辑判断',
      '一拖五',
      '分析推理'
    ],
    summary:
      '图形按位置-样式-数量-属性顺序排查；定义判断用要素对照表逐项核验；类比分层辨关系；逻辑强调符号化翻译与搭桥拆桥。',
    promptAddon: [
      '1. **按子题型选用专属分析格式**：',
      '   - **图形推理**：按“元素相同看位置→相似看样式→杂乱看数量（面线点角素）→整体看对称/曲直/开闭属性→空间重构/一笔画”顺序定位规律。',
      '   - **定义判断**：先提炼核心要件（主体、客体、行为方式、条件、目的、结果等），并用 Markdown 表格逐一核对 A/B/C/D 四项符合与违背之处（注意选非题“不属于”）。',
      '   - **类比推理**：先判大类关系（概念外延、对应关系、语法结构），无法唯一锁定再用二级辨析（必然/或然、词性、主体一致）。',
      '   - **逻辑判断**：翻译推理用箭头符号写出逻辑链与逆否等价，真假推理找矛盾/反对关系，加强削弱先定论点与论据再看搭桥、拆桥、他因或因果倒置。'
    ].join('\n'),
    coreSteps: [
      '图形推理先看题干特征：元素组成相同走位置，相似走样式，相异优先试对称性与一笔画再数面线点素',
      '定义判断划出主体/客体/条件/方式/目的关键词，用表格逐项比对排除明显违背硬要件的选项',
      '类比推理造句验证词间关系，警惕词语顺序颠倒及并列中的矛盾 vs 反对细分',
      '逻辑判断先看设问（真假/推论/加强/削弱/分析推理），综合一拖五材料题优先画位置/对应草表再结合代入法'
    ],
    quickRules: [
      '翻译口诀：如果 P 那么 Q → P⇒Q；只有 P 才 Q → Q⇒P；除非 A 否则 B → ¬A⇒B；逆否等价 A⇒B 等价于 ¬B⇒¬A',
      '摩根定律：¬(A且B) = ¬A或¬B；¬(A或B) = ¬A且¬B',
      '一笔画判定：连通图且奇点数为 0 或 2（笔画数 = 奇点数 ÷ 2）',
      '削弱强度常见参考：否定论点/因果倒置 > 拆桥 > 否定论据 ≈ 另有他因'
    ],
    commonTraps: [
      '遗漏“不属于/不可能/不能推出/除了”等否定限定词',
      '翻译推理错把“充分条件”与“必要条件”方向写反，或误用“否前推否后”',
      '加强削弱混淆“不明确选项”和“无关对比主体”'
    ]
  },
  {
    topic: 'common-sense',
    title: '常识判断快答与排除规范',
    aliases: ['常识', '常识判断', '政治理论', '时政', '法律常识', '人文历史', '科技常识'],
    summary:
      '控制单题耗时不超过 30 秒，结合排除法（绝对化/违背常理表述）、关键词溯源与选项间互斥对照，不与冷门细节死磕。',
    promptAddon: [
      '1. **直击考点本质**：说明该题考查的具体知识域（政治/法律/经济/人文/地理/科技）及决定正误的核心知识点。',
      '2. **选项对比技巧**：展示如何在记忆不全时利用“过于绝对（必然/全部/唯一）”“主客体错位”“时代张冠李戴”等特征缩小范围。',
      '3. **时政严谨提示**：涉及法规修订、重要会议或最新政策表述时，明确提醒应以最新官方权威发布为准，考场单题限时约 30 秒。'
    ].join('\n'),
    coreSteps: [
      '先判断设问要求“正确/错误/最不恰当”，严防审反',
      '优先用已知确定知识点或“必然/唯一/所有”等绝对词快速排错',
      '遇到完全陌生冷僻概念时对照相似选项差异做合理取舍，30 秒内果断下一题'
    ],
    quickRules: [
      '选项中出现意思几乎相反或结构高度对称的两项时，正确答案往往在其中之一',
      '行政法、民法典及重要会议精神属高频必看域；物理化学生活现象侧重定性原理'
    ],
    commonTraps: [
      '被题干中“下列错误的是”审反',
      '在完全没见过的历史/冷门科技选项上犹豫超过 1 分钟，挤占资料分析时间'
    ]
  },
  {
    topic: 'shenlun',
    title: '申论审题找点与分题型结构规范',
    aliases: [
      '申论',
      '大作文',
      '公文',
      '贯彻执行',
      '归纳概括',
      '提出对策',
      '综合分析',
      '单一题',
      '应用文',
      '作文题',
      '申发论述',
      '综合题',
      '公文题'
    ],
    summary:
      '坚持“材料为王、原词优先、分条归并”；在非批改的问答场景下讨论大作文写作时，只给立意框架、分论点与论证路径，不直接代写整篇范文。',
    promptAddon: [
      '1. **材料与词元原则**：强调一切要点源自给定材料，优先沿用材料高频规范短语进行同类归并，避免空泛水词与自造术语。',
      '2. **五类题型区分作答**：归纳概括重要点全且凝练（不强写总括句）；提出对策重问题前置与“主体+手段+结果”可行性；综合分析重“亮观点-多维剖析-落结论/对策”；公文写作依文种核查标题/称谓/正文/落款等级；',
      '3. **大作文问答边界**：若用户在自由问答中询问大作文怎么写，**请给出核心立意（总论点）、整体结构（如五段三分或递进式）、3 个可落地的分论点方向及论证思路**，引导考生自行下笔成文，避免直接代写长篇全文（错题讲解时对照原文点评即可）。'
    ].join('\n'),
    coreSteps: [
      '审清题干五大要素：作答任务（概括/分析/对策/公文/写作）、材料范围、身份对象、字数及格式要求',
      '通读指定材料划出主体、行为、原因、影响、观点与对策关键词句',
      '按“同类合并、异类并列”归并要点，保证每条要点带前置概括短语且语言克制凝练',
      '落实 25 格申论答题卡规范：数字两位占一格、句末点号与闭合引号（。”/！”）合占一格'
    ],
    quickRules: [
      '概括题分条前置关键词，少用“要/应该/进一步/加大力度”等无分值占格虚词',
      '对策题四大来源：材料直接对策、材料问题反推、原因反推、成功/失败经验借鉴',
      '大作文基本盘：中心论点紧扣题干与核心材料（绝不跑题）、三段分论点并行或递进且不机械照抄前面小题原话'
    ],
    commonTraps: [
      '脱离材料自说自话或直接大段照抄材料未经归纳提炼',
      '小题忘记题干字数硬限制或遗漏“先概括问题再提对策”的双重任务',
      '贯彻执行题忽略文种差异（如简报、提纲无须强凑称谓与落款，通知/倡议书须写全格式）'
    ]
  },
  {
    topic: 'strategy',
    title: '行测考场时间分配、排序与套题复盘规范',
    aliases: [
      '策略',
      '考场策略',
      '做题顺序',
      '答题顺序',
      '时间分配',
      '涂卡',
      '套题复盘',
      '备考计划',
      '模块配速'
    ],
    summary:
      '核心原则是先拿确定性高、分值密度高的模块（资料/判断/言语），限时快答常识，数量关系置后挑题抢分，结合分段涂卡与复盘纠因闭环提分。',
    promptAddon: [
      '1. **策略咨询结构**：先明确目标考试时长与模块分值密度差异，再结合用户真实学情/历史用时给出可执行时间分配方案。',
      '2. **可操作动作**：具体写明推荐模块作答顺序、每模块时间红线、分段涂卡节点（如做完 1–2 个大模块集中涂卡防止最后手忙脚乱），以及数量关系的“挑 4–6 道高频简单题 + 合理取舍”规则。',
      '3. **闭环复盘**：建议套题结束后用本机「沉没成本/超时分析」核查耗时偏高却答错的题目，把错因沉淀为可检查动作。'
    ].join('\n'),
    coreSteps: [
      '固定并熟练一套适合自身习惯的模块顺序（常用稳分推荐：常识 8 分钟 → 资料分析 26–28 分钟 → 判断推理 34–36 分钟 → 言语理解 32–35 分钟 → 数量关系余时挑做）',
      '严格执行模块止损线：单题超时即标记不确定先过，不因一道难题拖垮后面整篇资料分析',
      '分 2–3 次节点集中涂卡（防止最后 3 分钟没涂完卡）',
      '模考复盘按“时间分配→正确率→超时沉没成本题→同类错因迁移”四步沉淀到错题本与学习计划'
    ],
    quickRules: [
      '行测保底节奏参考：常识 ≤30 秒/题；言语/判断 ~50 秒/题；资料每篇（5 题）控制在 6–7 分钟；数量关系优先拿工程/利润/容斥/基础几何',
      '开考前利用发卷空档可快速扫视常识或前两道图推，正式动笔立刻进入黄金得分模块',
      '避免全部做完统一涂卡，推荐“做完资料后涂一批，做完判断与言语后再涂一批，最后填数量并核对”'
    ],
    commonTraps: [
      '从第 1 题顺序硬刚到底，导致最后高分值资料分析只剩 10 分钟草草扫题',
      '在单一计算繁琐的数量难题上耗费 4–5 分钟（高沉没成本）',
      '刷完套题只看总分、不分析分模块用时和首次分叉错因，重复踩同一类坑'
    ]
  }
] as const

export const CHEAT_CARD_MODULES: readonly CheatCardModule[] = [
  {
    key: '资料分析',
    label: '资料分析',
    sections: [
      {
        title: '看选项定截位与速算',
        items: [
          { label: '截 2 位 / 3 位', detail: '选项首位不同分母截 2 位；首位同、次位不同截 3 位' },
          {
            label: '增长量份数法',
            detail: 'r ≈ +1/n 时 ≈ 现期/(n+1)；r ≈ -1/n 时减少量 ≈ 现期/(n-1)'
          },
          { label: '间隔 / 混合增速', detail: '间隔 R = r1 + r2 + r1·r2；混合居中且偏基数大者' },
          { label: '分数大小比较', detail: '量级相近先看首两位直除；微弱差距用化同法或差分法' }
        ]
      }
    ]
  },
  {
    key: '数量关系',
    label: '数量关系',
    sections: [
      {
        title: '高性价比赋值与核心公式',
        items: [
          { label: '工程赋值', detail: '只给时间→设总量为公倍数；给效率比→按比例直接赋值' },
          { label: '利润问题', detail: '未知成本常设成本 100；总利润 = 单件利润 × 销量' },
          { label: '两 / 三集合容斥', detail: 'A+B-AB = 总-都不；A+B+C-只两项-2×三项 = 总-都不' },
          { label: '排列组合', detail: '相邻→捆绑；不相邻→插空；相同元素分堆→隔板 C(n-1,m-1)' }
        ]
      },
      {
        title: '行程几何与挑题快排策略',
        items: [
          { label: '相遇 / 追及', detail: '相遇和速度 S = (v1+v2)t；追及差速度 S = (v1-v2)t' },
          { label: '流水行船', detail: 'v顺 = v船 + v水，v逆 = v船 - v水；往返等距抓平均速度' },
          {
            label: '几何放缩',
            detail: '长度比 k → 面积比 k²、体积比 k³；直角三角形常见 3-4-5 / 5-12-13'
          },
          { label: '挑题排除法', detail: '优先先算奇偶性、3/9 整除特性与尾数；超时 >90s 果断跳过' }
        ]
      }
    ]
  },
  {
    key: '判断推理',
    label: '判断推理',
    sections: [
      {
        title: '图形推理排查顺序与规律',
        items: [
          { label: '排查优先级', detail: '元素相同→位置｜相似→样式｜杂乱→数量｜先看对称性/一笔画' },
          {
            label: '数量高频考点',
            detail: '面（封闭区/形状）、线（曲直/内外框）、点（交点/切点）、元素种类'
          },
          { label: '一笔画判定', detail: '连通图奇点数 = 0 或 2；多图形笔画 = 奇点数 ÷ 2' },
          { label: '立体图形', detail: '相对面不共现；公共边/公共点箭头法与时针法校验折叠' }
        ]
      },
      {
        title: '定义 / 类比 / 逻辑快速对照',
        items: [
          {
            label: '定义八要素',
            detail: '划出主体、客体、条件、方式、目的、原因、结果、范围逐项打勾'
          },
          {
            label: '类比层级',
            detail: '先看包含/并列（矛盾vs反对）/对应/语法，再看必然与或然属性'
          },
          { label: '翻译推理', detail: '“如果P那么Q”P⇒Q；“只有P才Q”Q⇒P；等价于逆否 ¬Q⇒¬P' },
          {
            label: '摩根与削弱',
            detail: '¬(A且B)=¬A或¬B；削弱强度常为：否论点/因果倒置 > 拆桥 > 他因'
          }
        ]
      }
    ]
  },
  {
    key: '言语理解',
    label: '言语理解',
    sections: [
      {
        title: '逻辑填空语境对应法',
        items: [
          { label: '反义对应', detail: '但是、然而、却、相反、实则 → 选与前文语义相反或相对之词' },
          {
            label: '并列 / 递进',
            detail: '顿号/分号/同时（语义相近并列）；甚至/更/不仅…还（程度前轻后重）'
          },
          { label: '解释对应', detail: '即、也就是说、冒号/破折号 → 后半句往往直接定义空格含义' },
          {
            label: '四维词素辨析',
            detail: '比对搭配对象（抽象/具体）、感情色彩、语义轻重与主动被动'
          }
        ]
      },
      {
        title: '片段阅读与语句表达抓手',
        items: [
          {
            label: '中心句关联词',
            detail: '重点盯转折之后、因果结论词（因此/可见）、必要条件“只有…才”'
          },
          {
            label: '对策类优先',
            detail: '先列问题再提“需要/必须/亟须”对策，优选有针对性的解决举措'
          },
          {
            label: '语句排序破局',
            detail: '比较首句（背景定义可首，代词/补充关联非首）+ 指代话题捆绑'
          },
          {
            label: '细节三防线',
            detail: '回文逐核：主体错位、已然与未然时态混淆、强加因果/绝对表述'
          }
        ]
      }
    ]
  },
  {
    key: '政治理论',
    label: '政治理论',
    sections: [
      {
        title: '核心原理与新时代高频表述',
        items: [
          {
            label: '马哲辨析主线',
            detail: '唯物论（物质决定意识）/辩证法（联系发展与矛盾主次）/认识论（实践检验真理）'
          },
          {
            label: '高质量发展抓手',
            detail: '新质生产力（高科技/高效能/高质量）、中国式现代化五大特征与本质要求'
          },
          {
            label: '总体布局与战略',
            detail: '“五位一体”总体布局、“四个全面”战略布局、以人民为中心的发展思想'
          },
          {
            label: '党史与重要会议',
            detail: '抓住时间节点、核心主题与首次提出的标志性论断，区分阶段性目标'
          }
        ]
      },
      {
        title: '政治理论考场快排策略',
        items: [
          {
            label: '抓关键词错位',
            detail: '重点核查“根本/首要/核心/基础/前提”等定性词是否被偷换或夸大'
          },
          {
            label: '区分主体与职责',
            detail: '厘清党中央、人大、政府、政协与基层自治组织的法定定位和表述边界'
          },
          {
            label: '35 秒止损节奏',
            detail: '政治理论靠精准记忆与逻辑排除，读完题干 35 秒内果断落笔不纠结'
          }
        ]
      }
    ]
  },
  {
    key: '常识判断',
    label: '常识判断',
    sections: [
      {
        title: '法律与经济高频速查',
        items: [
          {
            label: '行政法高频点',
            detail: '行政处罚（警告/罚款/吊销等）vs 行政强制；复议一般 60 日、起诉一般 6 个月'
          },
          {
            label: '民刑核心界限',
            detail: '民事行为能力年龄线（8/18 周岁）、正当防卫与紧急避险、诉讼时效 3 年'
          },
          {
            label: '财政 vs 货币政策',
            detail: '财政靠税收/国债/转移支付；货币靠利率/存款准备金率/公开市场操作'
          },
          {
            label: '宏观经济指标',
            detail: 'CPI 衡量居民通胀，基尼系数衡量收入分配差距，恩格尔系数看食品占比'
          }
        ]
      },
      {
        title: '科技人文地理与选项排查',
        items: [
          {
            label: '物理化学常考点',
            detail: '光的折射/反射/散射、惯性与摩擦力、酸碱中和与常见合金/新能源'
          },
          {
            label: '人文历史线索',
            detail: '按朝代顺序串起制度变革、文学体裁与科技名著，警惕跨朝代张冠李戴'
          },
          {
            label: '选项排除技巧',
            detail: '先排“绝对化/唯一/全部”错项，再对比相近选项找唯一差异点（去同存异）'
          }
        ]
      }
    ]
  }
] as const

const CATEGORY_TOPIC_RULES: ReadonlyArray<{ topic: MethodGuideTopic; pattern: RegExp }> = [
  {
    topic: 'data-analysis',
    pattern: /资料分析|文字资料|表格资料|图形资料|综合资料/
  },
  {
    topic: 'quantity',
    pattern: /数量关系|数学运算|数字推理/
  },
  {
    topic: 'verbal',
    pattern:
      /言语理解|逻辑填空|选词填空|片段阅读|语句表达|阅读理解|篇章阅读|主旨概括|意图判断|细节判断|语句排序|语句衔接/
  },
  {
    topic: 'reasoning',
    pattern:
      /判断推理|图形推理|定义判断|类比推理|逻辑判断|削弱加强|翻译推理|真假推理|科学推理|分析推理|一拖五/
  },
  {
    topic: 'common-sense',
    pattern: /常识|政治理论|时政|法律常识|经济常识|人文常识|科技常识|地理常识|历史常识/
  },
  {
    topic: 'shenlun',
    pattern: /申论|归纳概括|提出对策|综合分析|贯彻执行|公文写作|文章写作|大作文|单一题/
  }
]

const QUERY_TOPIC_RULES: ReadonlyArray<{ topic: MethodGuideTopic; pattern: RegExp }> = [
  // 前两组是显式科目词 / 强意图，必须排在 reasoning 的泛用词（加强|削弱）之前，
  // 否则「申论…加强」「…削弱…做题顺序」会被 reasoning 抢走。
  // 显式申论词保持在 strategy 强意图之前（沿用原相对顺序）：strategy 指南是行测考场策略，
  // 「大作文写作顺序」「申论时间分配」这类提问仍须归申论，保住大作文防代写边界
  {
    topic: 'shenlun',
    pattern: /申论|大作文|公文写作/
  },
  {
    topic: 'strategy',
    pattern: /做题顺序|答题顺序|时间分配|考场策略|套题复盘|模块配速/
  },
  {
    topic: 'data-analysis',
    pattern:
      /资料分析|截位直除|百化分|份数法|415份数法|415法|假设分配|增长量|增长率|现期|基期|两期比重|混合增长率|间隔增长率/
  },
  {
    topic: 'quantity',
    pattern: /数量关系|工程问题|行程问题|利润问题|容斥|排列组合|赋值法|牛吃草|溶液|年龄问题|概率/
  },
  {
    topic: 'verbal',
    pattern:
      /言语理解|逻辑填空|成语辨析|片段阅读|中心理解|语句排序|语句衔接|下文推断|篇章阅读|语境分析/
  },
  {
    topic: 'reasoning',
    pattern:
      /判断推理|图形推理|图推|定义判断|类比推理|逻辑判断|翻译推理|削弱|加强|真假推理|一拖五|摩根律/
  },
  {
    topic: 'shenlun',
    pattern: /归纳概括|提出对策|综合分析|贯彻执行|单一题/
  },
  {
    topic: 'common-sense',
    pattern: /政治理论|常识|时政热点|常识题/
  },
  {
    topic: 'strategy',
    pattern: /涂卡|备考计划|全蒙|取舍/
  }
]

const TOPIC_MAP = new Map<MethodGuideTopic, MethodGuideEntry>(
  METHOD_GUIDES.map((entry) => [entry.topic, entry])
)

// lookupMethodGuide 的特异度比较候选词：别名 ∪ 该模块在 CATEGORY_TOPIC_RULES 中正则的各分支
// （这些正则都是纯「|」交替，可按分支拆分）；strategy 无 category 规则，只用别名
const GUIDE_MATCH_TERMS = new Map<MethodGuideTopic, readonly string[]>(
  METHOD_GUIDES.map((entry) => {
    const categoryRule = CATEGORY_TOPIC_RULES.find((rule) => rule.topic === entry.topic)
    const categoryTerms = categoryRule ? categoryRule.pattern.source.split('|') : []
    return [entry.topic, [...new Set([...entry.aliases, ...categoryTerms])]]
  })
)

// 申论科目下只有带这些明确的考场策略强意图时才切到 strategy，否则一律归申论
const SHENLUN_STRATEGY_INTENT_PATTERN =
  /做题顺序|答题顺序|时间分配|套题复盘|备考计划|考场策略|模块配速/

export function resolveMethodGuideTopic(input: {
  subject?: string
  category?: string
  query?: string
}): MethodGuideTopic | null {
  const category = String(input.category ?? '').trim()
  const query = String(input.query ?? '').trim()

  // 申论科目：不扫行测的 category / query 规则，避免「言语理解」「加强」等词把申论提问抢到行测模块；
  // 含「大作文」「公文写作」时保留防代写边界，不被策略意图抢走
  if (input.subject === 'shenlun') {
    if (query && /大作文|公文写作/.test(query)) {
      return 'shenlun'
    }
    if (query && SHENLUN_STRATEGY_INTENT_PATTERN.test(query)) {
      return 'strategy'
    }
    return 'shenlun'
  }

  // 行测科目：跳过申论规则；「综合分析」在行测里属于资料分析题型而非申论
  const isXingce = input.subject === 'xingce'
  if (category) {
    for (const rule of CATEGORY_TOPIC_RULES) {
      if (isXingce && rule.topic === 'shenlun') continue
      if (rule.pattern.test(category)) return rule.topic
    }
    if (isXingce && category.includes('综合分析')) return 'data-analysis'
  }
  if (query) {
    // 纯问答同时包含「行测」与策略强意图且不涉大作文/公文写作时，路由到考场策略
    if (
      !isXingce &&
      query.includes('行测') &&
      SHENLUN_STRATEGY_INTENT_PATTERN.test(query) &&
      !/大作文|公文写作/.test(query)
    ) {
      return 'strategy'
    }
    for (const rule of QUERY_TOPIC_RULES) {
      if (isXingce && rule.topic === 'shenlun') continue
      if (rule.pattern.test(query)) return rule.topic
    }
  }
  return null
}

export function getMethodGuide(topic: MethodGuideTopic): MethodGuideEntry | undefined {
  return TOPIC_MAP.get(topic)
}

export function buildModuleExplainAddon(input: {
  subject?: string
  category?: string
  query?: string
}): string {
  const topic = resolveMethodGuideTopic(input)
  if (!topic) return ''
  const entry = TOPIC_MAP.get(topic)
  if (!entry) return ''
  return `# 模块专项解题规范（${entry.title}）\n${entry.promptAddon}`
}

/**
 * 纯问答多轮追问的模块协议回退解析：从最近一条 user 消息倒序扫描，
 * 返回首条能解析出模块主题的提问内容，供调用方作为 query 组合系统提示。
 * 当前轮消息排在末位，因此天然优先；历史全部无法解析时返回 null，调用方保持通用 chat。
 */
export function resolveChatFallbackQuery(
  messages: ReadonlyArray<{ role: string; content: string }>
): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (!message || message.role !== 'user') continue
    const content = message.content.trim()
    if (content && resolveMethodGuideTopic({ query: content })) return content
  }
  return null
}

export function lookupMethodGuide(topicOrQuery?: string):
  | {
      mode: 'index'
      note?: string
      guides: Array<{ topic: MethodGuideTopic; title: string; summary: string }>
    }
  | {
      mode: 'detail'
      guide: {
        topic: MethodGuideTopic
        title: string
        summary: string
        coreSteps: string[]
        quickRules: string[]
        commonTraps: string[]
      }
    } {
  const raw = String(topicOrQuery ?? '').trim()
  const indexList = METHOD_GUIDES.map(({ topic, title, summary }) => ({
    topic,
    title,
    summary
  }))
  if (!raw) {
    return { mode: 'index', guides: indexList }
  }

  const lower = raw.toLowerCase()
  // ① 精确相等：topic / 别名 / 标题
  const findExact = (): MethodGuideEntry | undefined =>
    METHOD_GUIDES.find(
      (entry) =>
        entry.topic === lower ||
        entry.title.toLowerCase() === lower ||
        entry.aliases.some((alias) => alias.toLowerCase() === lower)
    )
  // ② 最特异匹配：命中候选词最长者胜出，长度并列时取 METHOD_GUIDES 中靠前的 entry，
  //    避免「常识判断」「意图判断」被 reasoning 的 2 字别名「判断」这类短词劫持
  const findMostSpecific = (): MethodGuideEntry | undefined => {
    let best: MethodGuideEntry | undefined
    let bestLength = 0
    for (const entry of METHOD_GUIDES) {
      for (const term of GUIDE_MATCH_TERMS.get(entry.topic) ?? []) {
        const termLower = term.toLowerCase()
        if (termLower.length > bestLength && lower.includes(termLower)) {
          best = entry
          bestLength = termLower.length
        }
      }
    }
    return best
  }
  // ③ 标题包含：兜住已从别名移除的宽泛词（如「资料」仍应命中「资料分析解题与速算规范」）
  const findByTitle = (): MethodGuideEntry | undefined =>
    lower.length >= 2
      ? METHOD_GUIDES.find((entry) => entry.title.toLowerCase().includes(lower))
      : undefined

  const resolved =
    findExact() ??
    findMostSpecific() ??
    findByTitle() ??
    (() => {
      // ④ 兜底：沿用模块主题解析规则
      const topic = resolveMethodGuideTopic({ category: raw, query: raw })
      return topic ? TOPIC_MAP.get(topic) : undefined
    })()

  if (!resolved) {
    return {
      mode: 'index',
      note: '未匹配到单一专题，返回全部可用方法目录',
      guides: indexList
    }
  }

  return {
    mode: 'detail',
    guide: {
      topic: resolved.topic,
      title: resolved.title,
      summary: resolved.summary,
      coreSteps: [...resolved.coreSteps],
      quickRules: [...resolved.quickRules],
      commonTraps: [...resolved.commonTraps]
    }
  }
}
