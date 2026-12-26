// 题库「零成本扩容」精修共享纯函数库：
// 1. 拆解粘滞材料与误判大组（保护真「一拖五」「文章阅读」「资料分析 5 题套」）；
// 2. 规范真题卷名、单题多条卷录与跨源同卷重叠/题号碰撞；
// 3. 统一行测标准二级子类、客观难度梯度（1–5）与残留引流广告水印清理。
import { createHash } from 'node:crypto'
import { isWholeXingceModule, normalizeXingceModule } from '../../src/shared/study-constants.ts'
import { stripPunct } from './import-core.mjs'

function extractImageReferences(text) {
  if (!text) return []
  const refs = []
  for (const m of String(text).matchAll(/!\[[^\]]*\]\(([^)\n]+)\)/g)) {
    const raw = m[1]?.trim().split(/\s+/)[0]
    if (raw) refs.push(raw)
  }
  return refs
}

const WATERMARK_PATTERNS = [
  /\s*(?:\d+\s+)?线下上课养家[，,]?\s*线上分享求夸\s*更多免费资料领取\+微信[:：]\s*[A-Za-z0-9_-]+/g,
  /\s*更多免费资料领取\+微信[:：]\s*[A-Za-z0-9_-]+/g
]

export function cleanAdWatermarks(text) {
  if (text === undefined || text === null) return ''
  const raw = String(text)
  let out = raw
  let matched = false
  for (const re of WATERMARK_PATTERNS) {
    const next = out.replace(re, '')
    if (next !== out) matched = true
    out = next
  }
  if (!matched) return raw
  return out
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function sha1Short(text) {
  return createHash('sha1')
    .update(String(text ?? ''))
    .digest('hex')
    .slice(0, 12)
}

function normMat(mat) {
  return String(mat ?? '')
    .replace(/\r\n?/g, '\n')
    .trim()
}

function matKeywords(mat) {
  const stop = new Set([
    '根据',
    '以下',
    '材料',
    '资料',
    '下列',
    '哪项',
    '说法',
    '正确',
    '错误',
    '可以',
    '如果',
    '那么',
    '问题',
    '回答',
    '一个',
    '什么',
    '关于',
    '这个',
    '因此',
    '所以',
    '其中',
    '以及',
    '并且',
    '或者',
    '由于',
    '因为',
    '通过',
    '进行',
    '主要',
    '不是',
    '没有',
    '上述',
    '如下',
    '要求',
    '工作',
    '需要',
    '之间',
    '至少',
    '至多',
    '已知',
    '中国',
    '我国',
    '国家',
    '社会',
    '经济',
    '政治',
    '文化',
    '发展',
    '建设',
    '推进',
    '坚持',
    '全面',
    '时代',
    '特色',
    '制度',
    '领导',
    '政府',
    '治理',
    '人民',
    '习近平',
    '总书记',
    '党的',
    '重要',
    '实现',
    '促进',
    '推动',
    '加强',
    '体系',
    '精神',
    '思想'
  ])
  const matches = String(mat ?? '').match(/[\u4e00-\u9fa5]{2,5}/g) ?? []
  const out = new Set()
  for (const w of matches) {
    if (!stop.has(w)) out.add(w)
  }
  return out
}

function hasHardStandaloneNonDaSignal(item, matText) {
  const stem = String(item.stem ?? '').trim()
  const expHead = String(item.explanation ?? '').slice(0, 260)
  const major = normalizeXingceModule(item.category)

  if (major === '判断推理') {
    if (
      /填入问号处|使之呈现一定的规律|左边给定.*纸盒|左边的图形|从所给的?四个选项中，选择最合适的一个|把下面的六个图形|将下面的六个图形|正方体的外表面|立体图形|展开图|截面图/.test(
        stem
      ) ||
      /元素组成|位置规律|样式规律|属性规律|数量规律|面数量|笔画数|一笔画|对称轴|六面体|相邻面|相对面/.test(
        expHead
      )
    ) {
      return true
    }
    if (
      stem.length < 72 &&
      /^[（(]?\d*[）)]?\s*[^\n：:]{1,22}[：:][^\n：:]{1,22}(?:[：:][^\n：:]{1,22})?\s*$/.test(stem)
    ) {
      const firstTerm = stem
        .split(/[：:]/)[0]
        ?.replace(/^[（(]?\d*[）)]?\s*/, '')
        .trim()
      if (firstTerm && !matText.includes(firstTerm)) return true
    }
    if (/判断题干词语间逻辑关系/.test(expHead)) return true
    if (
      /(?:符合|不符合|属于|不属于)上述定义|上述定义/.test(stem) ||
      /第一步：找出定义关键词|单定义|多定义/.test(expHead)
    ) {
      return true
    }
  }

  if (major === '言语理解与表达') {
    if (countMaterialKeywordOverlap(stem, expHead, matText) >= 2) return false
    const mentionsPassage =
      /(?:本文|文章|文中|原文|全篇|通篇|材料|短文|末段|前两段|最后一段|第一段|第[一二三四五六七八九十①-⑩\d]+(?:自然)?段)/.test(
        stem
      )
    if (
      stem.length > 75 &&
      /这段文字|这段话|填入[画划]?横线|依次填入|将以上.*句子|接下来最可能|下文最可能|最适合做这段|没有语病|有语病|有错别字/.test(
        stem
      ) &&
      !mentionsPassage
    ) {
      return true
    }
  }

  if (major === '数量关系') {
    return !(
      /根据(?:上述|材料|资料|条件)/.test(stem) &&
      countMaterialKeywordOverlap(stem, expHead, matText) >= 2
    )
  }

  return false
}

function countMaterialKeywordOverlap(stem, expHead, matText) {
  const kws = matKeywords(matText)
  if (kws.size === 0) return 0
  const combined = `${stem}\n${expHead}`
  let hit = 0
  for (const w of kws) {
    if (combined.includes(w)) hit += 1
  }
  return hit
}

function isMaterialDependentNonDa(item, matText, indexInGroup) {
  if (hasHardStandaloneNonDaSignal(item, matText)) return false
  if (indexInGroup >= 5) return false
  const stem = String(item.stem ?? '').trim()
  const expHead = String(item.explanation ?? '').slice(0, 260)
  const major = normalizeXingceModule(item.category)
  const explicitStem =
    /根据(?:上述|以上|材料|资料|这段|该段|短文|文章|下文|案例|该公文|本文)|案例中|原文|本文|文中|前两段|末段|最后一段|第[一二三四五\d]+(?:自然)?段|条件\s*[（(]?[1-6一二三四五六]|若.*第.*个|从前[到完]后|以下哪项与上述|上述信息|上述陈述|以上信息|以上陈述|结合上述|由上述|下列哪两|以下哪项安排/.test(
      stem
    )
  const explicitExp =
    /根据材料|结合材料|由条件\s*[（(]?[1-6一二三]|条件\s*[（(][1-6][)）]|定位材料|定位文章|定位第\d+段/.test(
      expHead
    )
  const overlap = countMaterialKeywordOverlap(stem, expHead, matText)

  if (explicitStem || explicitExp) return true
  if ((major === '判断推理' || major === '常识判断' || major === '政治理论') && overlap >= 2) {
    return true
  }
  return false
}

function isLeakedNonDataAnalysisInDaGroup(item) {
  const stem = String(item.stem ?? '').trim()
  const expHead = String(item.explanation ?? '').slice(0, 260)
  const comb = `${stem}\n${expHead}`
  const hasDaCue =
    /同比|环比|百分点|比重|平均数|增长率|增长量|增速|增幅|表中|图中|资料|材料|倍数|顺差|逆差|统计图|统计表|折线|柱状|推出的是/.test(
      comb
    )
  if (hasDaCue) return false
  return /设[^\n]{0,20}(?:[=＝]|为)|公差|等差数列|等比数列|利润|盈利|概率|排列|碳配额|扩大了\d+%|浓度|行程|冬奥|双11|三农|习近平总书记|农耕文明|网络空间/.test(
    comb
  )
}

function cloneClearedGroup(item) {
  const next = { ...item }
  delete next.groupId
  delete next.groupOrder
  delete next.material
  return next
}

/** 修复行测误判大组与粘滞材料、隔离跨模块碰撞的 groupId、并剥离混入资料分析组的非资料分析单题 */
export function repairVaultGroups(items) {
  const stats = {
    collisionSplitGroups: 0,
    nonDaPollutedGroupsFixed: 0,
    nonDaStrippedItems: 0,
    daOver5GroupsChecked: 0,
    daLeakedItemsStripped: 0
  }

  // 按 (category大模块, rawGroupId, materialHash) 聚类隔离碰撞
  const bucketMap = new Map()
  const rawGidVariants = new Map()

  for (const item of items) {
    if (item.subject !== 'xingce' || !item.groupId) continue
    const mHash = sha1Short(normMat(item.material))
    const mod = normalizeXingceModule(item.category)
    const subKey = `${item.groupId}\u0000${mod}\u0000${mHash}`

    let variants = rawGidVariants.get(item.groupId)
    if (!variants) {
      variants = new Set()
      rawGidVariants.set(item.groupId, variants)
    }
    variants.add(subKey)

    let list = bucketMap.get(subKey)
    if (!list) {
      list = []
      bucketMap.set(subKey, list)
    }
    list.push(item)
  }

  // 解决不同模块或不同材料共用同一 groupId 的历史碰撞
  const resolvedGroups = []
  const assignedGidForSub = new Map()
  for (const [rawGid, variants] of rawGidVariants.entries()) {
    const ordered = [...variants]
    if (ordered.length > 1) stats.collisionSplitGroups += ordered.length - 1
    ordered.forEach((subKey, idx) => {
      const nextGid = idx === 0 ? rawGid : `grp-${sha1Short(subKey)}`
      assignedGidForSub.set(subKey, nextGid)
      resolvedGroups.push({
        subKey,
        gid: nextGid,
        mod: subKey.split('\u0000')[1],
        members: bucketMap.get(subKey)
      })
    })
  }

  const updatesById = new Map()
  for (const group of resolvedGroups) {
    const members = [...group.members].sort((a, b) => {
      const oa = Number.isFinite(a.groupOrder) ? a.groupOrder : 9999
      const ob = Number.isFinite(b.groupOrder) ? b.groupOrder : 9999
      if (oa !== ob) return oa - ob
      const pa = Number.isFinite(a.papers?.[0]?.order) ? a.papers[0].order : 9999
      const pb = Number.isFinite(b.papers?.[0]?.order) ? b.papers[0].order : 9999
      return pa - pb || a.id.localeCompare(b.id)
    })

    if (group.mod === '资料分析') {
      if (members.length <= 5) {
        if (group.gid !== members[0].groupId) {
          for (const m of members) updatesById.set(m.id, { ...m, groupId: group.gid })
        }
        continue
      }
      stats.daOver5GroupsChecked += 1
      const kept = []
      for (const m of members) {
        if (isLeakedNonDataAnalysisInDaGroup(m)) {
          const cleared = cloneClearedGroup(m)
          cleared.category = reclassifyLeakedNonDa(cleared)
          updatesById.set(m.id, cleared)
          stats.daLeakedItemsStripped += 1
        } else {
          kept.push(m)
        }
      }
      if (kept.length !== members.length || group.gid !== members[0]?.groupId) {
        if (kept.length === 1) {
          const only = { ...kept[0] }
          delete only.groupId
          delete only.groupOrder
          updatesById.set(only.id, only)
        } else {
          kept.forEach((m, idx) => {
            updatesById.set(m.id, { ...m, groupId: group.gid, groupOrder: idx + 1 })
          })
        }
      }
      continue
    }

    // 非资料分析组
    if (members.length < 2) {
      if (group.gid !== members[0].groupId) {
        updatesById.set(members[0].id, { ...members[0], groupId: group.gid })
      }
      continue
    }

    const matText = normMat(members[0].material)
    if (!matText) continue

    const isMisfiledDaGroup =
      group.mod === '数量关系' &&
      members.length >= 2 &&
      members.length <= 5 &&
      (/(?:根据(?:下列|以下).*?(?:资料|材料|图表|统计)|统计结果|图表内容回答|初步核算.*亿元)/.test(
        matText
      ) ||
        /!\[[^\]]*\]\(assets\//.test(matText)) &&
      members.filter((m) =>
        /(?:文字资料|图表资料|图形材料|表格资料|综合资料|现期|基期|比重|增长|同比|环比|顺差|逆差|产值|增加值|总额|出口额|进口额|百分|平均|上面(?:的)?图|(?:以下|下列).*(?:描述|说法|正确|不正确)|推出的是|统计)/.test(
          `${m.stem ?? ''}\n${String(m.explanation ?? '').slice(0, 260)}`
        )
      ).length >= Math.max(2, Math.ceil(members.length / 2))

    if (isMisfiledDaGroup) {
      members.forEach((m, idx) => {
        updatesById.set(m.id, {
          ...m,
          category: '资料分析',
          groupId: group.gid,
          groupOrder: idx + 1
        })
      })
      continue
    }

    let keptCount = members.length
    if (members.length <= 6) {
      // 小组（≤6）默认均属真材料连题（如北京/上海文章阅读、江苏知觉速度、上海案例分析），
      // 仅当尾部出现明确的图推/类比/定义/独立片段等独立题信号时从该处截断，绝不误拆真阅读材料组
      for (let i = 0; i < members.length; i += 1) {
        if (hasHardStandaloneNonDaSignal(members[i], matText)) {
          keptCount = i
          break
        }
      }
    } else {
      keptCount = 0
      for (let i = 0; i < members.length; i += 1) {
        if (i !== keptCount) break
        if (isMaterialDependentNonDa(members[i], matText, i)) {
          keptCount += 1
        } else {
          break
        }
      }
    }

    if (keptCount < members.length || members.length > 6 || group.gid !== members[0].groupId) {
      if (keptCount < members.length) {
        stats.nonDaPollutedGroupsFixed += 1
      }
      const kept = members.slice(0, keptCount)
      const stripped = members.slice(keptCount)

      for (const m of stripped) {
        stats.nonDaStrippedItems += 1
        updatesById.set(m.id, cloneClearedGroup(m))
      }

      if (kept.length === 1) {
        const only = { ...kept[0] }
        delete only.groupId
        delete only.groupOrder
        updatesById.set(only.id, only)
      } else {
        kept.forEach((m, idx) => {
          updatesById.set(m.id, {
            ...m,
            groupId: group.gid,
            groupOrder: idx + 1
          })
        })
      }
    }
  }

  const nextItems = items.map((item) => updatesById.get(item.id) ?? item)
  return { items: nextItems, stats }
}

function reclassifyLeakedNonDa(item) {
  const comb = `${item.stem ?? ''}\n${String(item.explanation ?? '').slice(0, 200)}`
  if (/设[^\n]{0,20}[=＝]|公差|等差|等比|利润|盈利|概率|排列|碳配额|产能|浓度|行程/.test(comb)) {
    return '数量关系-数学运算'
  }
  return classifyXingceSubcategory({ ...item, category: '常识判断' })
}

/** 统一行测标准二级子类（必在组修复清除粘滞材料之后执行，防止伪材料把独立单题误判成文章阅读） */
export function classifyXingceSubcategory(item) {
  if (item.subject !== 'xingce') return item.category
  const cur = String(item.category ?? '').trim()
  const stem = String(item.stem ?? '').trim()
  const exp = String(item.explanation ?? '').trim()
  const expHead = exp.slice(0, 260)
  const comb = `${stem.slice(0, 260)}\n${expHead}`
  const optsJson = JSON.stringify(item.options ?? [])
  const tags = Array.isArray(item.tags) ? item.tags.join('|') : ''

  // 政治理论独立保留；2025+ 国省考新大纲下原「常识判断-政治常识」统一升级为独立「政治理论」模块
  const year = Number(item.year ?? 0)
  if (cur === '政治理论') return '政治理论'
  if (year >= 2025 && cur === '常识判断-政治常识') return '政治理论'

  // 资料分析（去除增长分析(1)/表格分析(1)/综合分析等碎片差异，避免拆碎 5 题套）
  if (cur === '资料分析' || cur.startsWith('资料分析-')) return '资料分析'

  // 数量关系统一为 数学运算 / 数字推理
  if (cur === '数量关系' || cur === '数量关系-计算问题') {
    if (
      /数字推理/.test(tags) ||
      /^(?:[-+]?\d+(?:\/\d+)?|\(\s*\)|（\s*）)[，,\s]+(?:[-+]?\d+(?:\/\d+)?|\(\s*\)|（\s*）)[，,\s]+(?:[-+]?\d+(?:\/\d+)?|\(\s*\)|（\s*）)/.test(
        stem
      ) ||
      /数列|作差|多级数列|递推数列|分数数列|幂次数列|多重数列|机械划分/.test(expHead)
    ) {
      return '数量关系-数字推理'
    }
    return '数量关系-数学运算'
  }
  if (cur === '数量关系-数学运算' || cur === '数量关系-数字推理') return cur

  // 判断推理
  if (cur === '判断推理') {
    if (
      /图形推理|视觉推理|空间重构|立体拼合|截面图|三视图/.test(tags) ||
      /填入问号处|使之呈现一定的规律|左边给定|从所给的?四个选项|把下面的六个图形|将下面的六个图形|正方体的外表面|立体图形的|展开图|截面图|一笔画|笔画数/.test(
        stem
      ) ||
      /元素组成|位置规律|样式规律|属性规律|数量规律|面数量|笔画数|一笔画|对称轴|平移|旋转|翻转|遍历|六面体|相邻面|相对面/.test(
        expHead
      ) ||
      (/^!\[/.test(stem) && /!\[/.test(optsJson))
    ) {
      return '判断推理-图形推理'
    }
    if (
      /定义判断/.test(tags) ||
      /(?:根据上述|符合上述|不符合上述|以下哪项[（(]?不[)）]?属于|下列[哪几]?项[（(]?不[)）]?符合|上述)定义/.test(
        stem
      ) ||
      ((stem.includes('是指') || stem.includes('指的是') || stem.includes('定义为')) &&
        /下列|以下/.test(stem)) ||
      /(?:^|\n)[^\n。]{2,20}[:：]指/.test(stem) ||
      /第一步：找出定义关键词|查找关键词|单定义|多定义/.test(expHead)
    ) {
      return '判断推理-定义判断'
    }
    if (
      /类比推理/.test(tags) ||
      (stem.length < 72 &&
        /^[（(]?\d*[）)]?\s*[^\n：:]{1,22}[：:][^\n：:]{1,22}(?:[：:][^\n：:]{1,22})?\s*$/.test(
          stem
        )) ||
      /对于\s+[^\n]{1,18}\s+相当于/.test(stem) ||
      /一串符号的特征或规律/.test(stem) ||
      /判断题干词语间逻辑关系|词项间|近义关系|反义关系|种属关系|组成关系|并列关系|对应关系/.test(
        expHead
      ) ||
      (/[^\n：:]{1,15}[：:][^\n：:]{1,15}/.test(stem) && stem.length < 40)
    ) {
      return '判断推理-类比推理'
    }
    if (
      /逻辑判断|削弱|加强|翻译推理|真假推理|日常结论|分析推理|原因解释|智力推理/.test(tags) ||
      /以下哪项如果为真|下列哪项如果为真|最能削弱|最能加强|最能支持|最能质疑|不能削弱|不能加强|由此可以推出|由此不能推出|可以推出的是|根据以上陈述|以下哪项与上述/.test(
        stem
      ) ||
      /找出论点和论据|找到论点和论据|削弱论证|加强论证|翻译推理|集合推理|日常结论|真假推理|组合排列|原因解释|分析题干条件/.test(
        expHead
      ) ||
      /(?:甲|乙|丙|丁)|如果为真|推断|结论|矛盾|假设|论证|下列哪项|以下哪项|无法推出|最能/.test(comb)
    ) {
      return '判断推理-逻辑判断'
    }
    if (stem.includes('![')) return '判断推理-图形推理'
    return '判断推理-逻辑判断'
  }
  if (
    cur === '判断推理-图形推理' ||
    cur === '判断推理-定义判断' ||
    cur === '判断推理-类比推理' ||
    cur === '判断推理-逻辑判断'
  ) {
    return cur
  }

  // 言语理解与表达
  if (cur === '言语理解与表达' || cur === '言语理解') {
    if (
      /逻辑填空|选词填空|实词|成语/.test(tags) ||
      /填入(?:画|划)?横线处?(?:部分)?最恰当|依次填入|最恰当的一项是|填入括号/.test(stem)
    ) {
      return '言语理解与表达-选词填空'
    }
    if (item.material && normMat(item.material).length >= 220) {
      return '言语理解与表达-文章阅读'
    }
    if (
      /语句表达|语句排序|语句衔接|下文推断|病句|歧义/.test(tags) ||
      /排序正确|排列组合最连贯|将以上.*句子重新排列|填入横线处最恰当的(?:是|一项|句子|一句)|接下去最可能|接下来最可能|下文最可能|没有语病|有语病|表达准确|错别字|成语使用(?:不当|恰当|不恰当)|语法结构|含义和用法/.test(
        stem
      ) ||
      /语句排序|语句填空|接语选择|病句辨析/.test(expHead)
    ) {
      return '言语理解与表达-语句表达'
    }
    if (
      /片段阅读|中心理解|意图判断|细节判断|主旨|标题|态度|词句理解/.test(tags) ||
      /意在|主旨|最能概括|主要说明|主要介绍|主要强调|旨在说明|符合文意|不相符|不能推出|没有提及|最适合做这段文字标题|对这段|这段文字|这段话|作者/.test(
        stem
      ) ||
      /文段|主旨|中心句|意图|细节判断/.test(expHead)
    ) {
      return '言语理解与表达-片段阅读'
    }
    if (stem.includes('__') || stem.includes('＿＿')) {
      return '言语理解与表达-选词填空'
    }
    if (stem.length <= 55 && /成语|词语|句子|句中|修辞|标点|读音|字音|字形/.test(comb)) {
      return '言语理解与表达-语句表达'
    }
    return '言语理解与表达-片段阅读'
  }
  if (
    cur === '言语理解与表达-选词填空' ||
    cur === '言语理解与表达-片段阅读' ||
    cur === '言语理解与表达-语句表达' ||
    cur === '言语理解与表达-文章阅读'
  ) {
    return cur
  }

  // 常识判断
  if (cur === '常识判断') {
    if (
      /常识判断-时政|^时政$/m.test(tags.replace(/\|/g, '\n')) ||
      /时政/.test(tags) ||
      /中央经济工作会议|全国两会|政府工作报告|二十大|二十届.*全会|中央一号文件|党的二十/.test(stem)
    ) {
      return '常识判断-时政'
    }
    if (
      /法律|法理学|宪法|刑法|民法|行政法/.test(tags) ||
      /《[^》]{2,20}法》|违约|民事|刑事|行政处罚|行政许可|行政复议|刑罚|侵权|法院|违法|法律/.test(
        comb
      )
    ) {
      return '常识判断-法律常识'
    }
    if (
      /政治|马克思主义|管理与公文/.test(tags) ||
      /马克思主义|辩证法|唯物|党史|中国共产党|中国特色社会主义|社会主义|政治常识|公文|习近平/.test(
        comb
      )
    ) {
      return year >= 2025 ? '政治理论' : '常识判断-政治常识'
    }
    if (
      /经济/.test(tags) ||
      /GDP|CPI|货币政策|财政政策|通货膨胀|利率|汇率|市场经济|微观经济|宏观经济|经济学常识/.test(
        comb
      )
    ) {
      return '常识判断-经济常识'
    }
    if (
      /地理|国情/.test(tags) ||
      /地理|地形|气候|季风|纬线|经线|山脉|河流|湖泊|板块|太阳系|天体|我国.*省/.test(comb)
    ) {
      return '常识判断-地理常识'
    }
    if (
      /科技|生活常识|物理|化学|生物|医学|计算机/.test(tags) ||
      /物理|化学|生物|医学|科技|病毒|细菌|基因|光学|力学|电磁|航天|卫星|人工智能|芯片|生活常识/.test(
        comb
      )
    ) {
      return '常识判断-科技常识'
    }
    return '常识判断-人文常识'
  }

  return cur || '常识判断-人文常识'
}

const TRUSTED_DIFFICULTY_SOURCES = new Set(['本地资料/OpenExam', '本地资料/gongkao-province'])

/** 客观难度校准（1–5）：保留 OpenExam 等实测正答率来源的难度；
 *  其余硬编码常量来源结合题型分类与题干/解析结构特征给出区分度（纯确定性函数，完全幂等） */
export function computeObjectiveDifficulty(item) {
  if (item.subject !== 'xingce') return Math.max(1, Math.min(5, Number(item.difficulty) || 3))
  if (TRUSTED_DIFFICULTY_SOURCES.has(String(item.source ?? '').trim())) {
    return Math.max(1, Math.min(5, Math.round(Number(item.difficulty) || 3)))
  }

  const cat = String(item.category ?? '')
  const stem = String(item.stem ?? '')
  const exp = String(item.explanation ?? '')
  const mat = String(item.material ?? '')
  let score = 2.6

  if (cat === '言语理解与表达-选词填空') {
    const blanks = Math.max(
      (stem.match(/_{2,}|＿＿+|（\s*）/g) ?? []).length,
      (exp.match(/第[一二三四]空/g) ?? []).length
    )
    const optsLen = (item.options ?? [])
      .map((o) => String(o.text ?? '').length)
      .reduce((a, b) => a + b, 0)
    score = blanks >= 3 ? 3.8 : blanks === 2 ? 3.0 : 1.8
    if (blanks <= 1 && stem.length < 75 && optsLen <= 26) score -= 0.5
    if (stem.length > 150) score += 0.6
    if (optsLen > 45) score += 0.4
  } else if (cat === '言语理解与表达-片段阅读' || cat === '言语理解与表达-语句表达') {
    const hasHardMarker = /语句排序|将以上|下文|推断|不相符|不能推出|没有提及/.test(stem)
    if (stem.length < 90 && !hasHardMarker && !/[①②③④⑤⑥]/.test(stem)) {
      score = 1.4
    } else {
      score = stem.length > 260 ? 3.6 : stem.length > 170 ? 2.9 : 2.1
    }
    if (hasHardMarker) score += 0.6
    if (/[①②③④⑤⑥]/.test(stem)) score += 0.5
  } else if (cat === '言语理解与表达-文章阅读') {
    score = mat.length > 1400 ? 4.1 : 3.3
  } else if (cat === '判断推理-图形推理') {
    score = 2.6
    if (/外表面|展开图|截面图|三视图|立体拼合|六面体/.test(stem + exp.slice(0, 200))) {
      score += 1.5
      if (exp.length > 240) score += 0.5
    } else if (/分成两类|分为两类|分组分类/.test(stem)) {
      score += 1.0
    } else if (/九宫格|对称|笔画数|一笔画/.test(exp.slice(0, 220))) {
      score += 0.4
    }
    if (stem.length < 40 && !/分组|截面|展开/.test(stem)) {
      score -= exp.length < 180 && /位置|旋转|翻转|叠加|对称/.test(exp.slice(0, 140)) ? 1.2 : 0.4
    }
  } else if (cat === '判断推理-类比推理') {
    const colons = (stem.match(/[：:]/g) ?? []).length
    const hasHardRel = colons >= 2 || /对于.*相当于/.test(stem)
    const hasIdiom = /成语|古诗|典故/.test(exp.slice(0, 200))
    if (!hasHardRel && !hasIdiom && stem.length < 30) {
      score = /反义|近义|并列/.test(exp.slice(0, 120)) || stem.length < 18 ? 1.3 : 1.9
    } else {
      score = hasHardRel ? 3.1 : 2.0
    }
    if (hasIdiom) score += 0.6
    if (hasHardRel && hasIdiom && exp.length > 260) score += 0.9
  } else if (cat === '判断推理-定义判断') {
    const multiDef = /①|多定义|（1）/.test(stem + exp.slice(0, 120))
    const isNeg = /不属于|不符合/.test(stem)
    if (!multiDef && stem.length < 95 && !isNeg) {
      score = 1.4
    } else {
      score = multiDef ? 3.8 : stem.length > 210 ? 3.1 : 2.1
    }
    if (isNeg) score += 0.3
    if (multiDef && stem.length > 260) score += 0.8
  } else if (cat === '判断推理-逻辑判断') {
    const hasHardLogic = /甲、乙|组合排列|真假|翻译|至少|至多|假设|前提|两难/.test(
      stem + exp.slice(0, 160)
    )
    if (item.groupId && mat.length > 40) {
      score = 4.6
    } else if (hasHardLogic) {
      score = 3.7
      if (stem.length > 200) score += 0.8
    } else if (stem.length > 220) {
      score = 3.2
    } else if (stem.length < 85) {
      score = 1.4
    } else {
      score = 2.3
    }
  } else if (cat === '数量关系-数学运算') {
    score = 3.3
    if (
      /排列组合|概率|期望|最值|几何|圆柱|圆锥|行程|追及|相遇|函数|不等式|不定方程/.test(
        stem + exp.slice(0, 220)
      )
    ) {
      score += 1.0
      if (stem.length > 140 || exp.length > 420) score += 0.5
    } else if (
      /基础计算|和差|奇偶|尾数|约数|倍数|平均数/.test(exp.slice(0, 180)) &&
      stem.length < 75
    ) {
      score = 1.4
    } else if (/方程|比例|浓度|年龄|工程|和差/.test(exp.slice(0, 200)) && stem.length < 110) {
      score -= 0.9
    }
  } else if (cat === '数量关系-数字推理') {
    if (/幂次|递推|分数数列|根号|小数/.test(exp.slice(0, 200))) {
      score = 3.8
    } else if (/做差|作差|等差|公差|等比/.test(exp.slice(0, 120))) {
      score = 1.4
    } else {
      score = 2.4
    }
  } else if (cat === '资料分析') {
    score = 2.8
    if (/能够从上述.*推出|不能从上述.*推出|说法错误|说法正确|下列说法/.test(stem)) {
      score = 4.2
    } else if (/两期比重|平均数增长率|混合增长|比重变化|年均增长/.test(exp.slice(0, 220))) {
      score = 4.4
    } else if (
      stem.length < 48 &&
      /直接查找|读数|最大的是|最小的是|基期量|现期|比重|倍数/.test(stem + exp.slice(0, 100))
    ) {
      score = 1.4
    } else if (/约多少|同比(?:上升|下降)|比重|倍数/.test(stem) && stem.length < 48) {
      score = 2.1
    }
    if (Number(item.groupOrder) === 5) score += 0.4
  } else if (cat === '政治理论' || cat.startsWith('常识判断')) {
    score = 2.5
    if (/[①②③④]/.test(stem)) score += 1.1
    if (
      /错误的是|不正确的是|法律|经济|汇率|货币政策|马克思/.test(`${stem}\n${exp.slice(0, 260)}`)
    ) {
      score += 0.6
    }
    if (stem.length < 42 && !/[①②③④]/.test(stem)) {
      score -= /错误的是|不正确的是/.test(stem) ? 0.5 : 1.1
    }
  }

  return Math.max(1, Math.min(5, Math.round(score)))
}

/** 归一化真题卷名：剥离「网友回忆版/第三方整理版/精选/统考/题/试题/试卷」等冗余后缀与「省/市」字样，
 *  严格保留「副省级/地市级/行政执法/A类/B类/C类/甲级/乙级/乡镇/上半年/下半年」等真实考区子卷差异 */
export function canonicalPaperTitle(rawTitle) {
  let s = String(rawTitle ?? '').trim()
  if (!s) return ''
  s = s.replace(/\(/g, '（').replace(/\)/g, '）')
  s = s
    .replace(/（网友回忆版）/g, '')
    .replace(/（第三方整理版）/g, '')
    .replace(/（精选）/g, '')
    .replace(/（统考）/g, '')
    .replace(/（\s*）/g, '')
  s = s.replace(/（([^（）]*?)网友回忆版）/g, (_, inner) => {
    const clean = inner.replace(/卷$/g, '').trim()
    return clean ? `（${clean}）` : ''
  })
  s = s
    .replace(/《行政职业能力测验》/g, '《行测》')
    .replace(/行政职业能力测验(?:试题|试卷|题)/g, '《行测》')
    .replace(/\s+行测$/g, '《行测》')
    .replace(/《行测》(?:试题|试卷|题)/g, '《行测》')
  s = s.replace(
    /(北京市|上海市|天津市|重庆市|四川省|江苏省|浙江省|安徽省|福建省|江西省|山东省|河南省|湖北省|湖南省|广东省|海南省|贵州省|云南省|陕西省|甘肃省|青海省|河北省|山西省|辽宁省|吉林省|黑龙江省)公务员/g,
    (_, province) => `${province.replace(/[省市]$/, '')}公务员`
  )
  s = s
    .replace(/([\u4e00-\u9fa5]+)市各级机关录用公务员考试/g, '$1公务员录用考试')
    .replace(/([\u4e00-\u9fa5]+)省各级机关录用公务员考试/g, '$1公务员录用考试')
    .replace(/公务员考试《行测》/g, '公务员录用考试《行测》')
    .replace(/（行政执法卷）/g, '（行政执法）')
    .replace(/（A卷）/g, '（A类）')
    .replace(/（B卷）/g, '（B类）')
    .replace(/（C卷）/g, '（C类）')
    .replace(/《行测》（([^）]+)）(?:试题|试卷|题)$/g, '《行测》（$1）')
    .replace(/《行测》(?:试题|试卷|题)/g, '《行测》')
  return s.replace(/\s+/g, ' ').trim()
}

function sourcePaperRank(item) {
  const s = String(item.source ?? '')
  let rank = 0
  if (s === '本地资料/OpenExam') rank += 100
  else if (s.startsWith('开源真题/gwy-zhenti')) rank += 60
  else if (s.startsWith('开源真题/xingcezhenti')) rank += 40
  else if (s.startsWith('本地资料/kaogong-bank')) rank += 20
  if (item.groupId) rank += 30
  if (normMat(item.material)) rank += 15
  if (/!\[/.test(`${item.stem ?? ''}${JSON.stringify(item.options ?? [])}`)) rank += 10
  rank += Math.min(String(item.explanation ?? '').length, 2000) / 500
  return rank
}

function pickCanonicalOrderOnSameQuestion(item, orders) {
  const valid = orders.filter((n) => Number.isFinite(n) && n > 0).map((n) => Math.round(n))
  if (valid.length === 0) return 1
  if (valid.length === 1) return valid[0]
  const oeMatch = String(item.id ?? '').match(/_q(\d+)$/i)
  if (oeMatch && String(item.id ?? '').startsWith('oe-')) {
    const qNum = Number(oeMatch[1])
    if (valid.includes(qNum)) return qNum
  }
  const major = normalizeXingceModule(item.category)
  // 开源分模块题库中，言语/数量/判断/资料在整卷通常位于 21..135 题，局部号多落在 1..40
  if (major !== '常识判断' && item.category !== '政治理论') {
    const fullOrders = valid.filter((n) => n > 40)
    if (fullOrders.length > 0) return Math.max(...fullOrders)
  }
  const nonOne = valid.filter((n) => n > 1)
  if (nonOne.length > 0 && valid.includes(1)) return Math.min(...nonOne)
  return Math.min(...valid)
}

function examModuleSortRank(item) {
  if (item.category === '政治理论') return 0
  const mod = normalizeXingceModule(item.category)
  const map = {
    常识判断: 1,
    言语理解与表达: 2,
    数量关系: 3,
    判断推理: 4,
    资料分析: 5
  }
  return map[mod] ?? 6
}

function fuzzyQuestionKeyInPaper(item) {
  const stemKey = String(item.stem ?? '')
    .replace(/!\[[^\]]*\]\([^)]+\)/g, '[IMG]')
    .replace(/填入(?:画|划)?横线处?(?:部分)?最恰当的一项是[：:]?/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, '')
  const opt0 = stripPunct(item.options?.[0]?.text ?? '')
  const opt1 = stripPunct(item.options?.[1]?.text ?? '')
  const ans = stripPunct((item.answer ?? []).join(''))
  if (stemKey.length >= 16) return `txt:${stemKey.slice(0, 48)}|${opt0.slice(0, 22)}|${ans}`
  // 图推等短模板题干：通过共用图片资源或第一选项+答案配合同题号兜底
  const assets = extractImageReferences(`${item.stem ?? ''}\n${opt0}\n${opt1}`)
  if (assets.length > 0) return `img:${assets[0]}|${ans}`
  return ''
}

function diceBigrams(a, b) {
  if (a.length < 4 || b.length < 4) return 0
  const setA = new Set()
  for (let i = 0; i < a.length - 1; i += 1) setA.add(a.slice(i, i + 2))
  const setB = new Set()
  for (let i = 0; i < b.length - 1; i += 1) setB.add(b.slice(i, i + 2))
  let hit = 0
  for (const bg of setA) if (setB.has(bg)) hit += 1
  return (2 * hit) / (setA.size + setB.size)
}

/** 规范全库真题试卷名称、移除单题同卷重复项与跨源同卷同题重复，并为仍有题号冲突的整卷重排唯一 1..N 题号 */
export function calibrateVaultPapers(items) {
  const stats = {
    renamedPaperRefs: 0,
    singleQuestionDupRefsRemoved: 0,
    crossSourcePaperDupsDetached: 0,
    reindexedCollidingPapers: 0
  }

  // 1) 单题规范化与同卷多条去重
  const byId = new Map()
  const nextItems = items.map((orig) => {
    if (orig.subject !== 'xingce') {
      byId.set(orig.id, orig)
      return orig
    }
    const next = { ...orig }
    if (orig.paper) {
      const canon = canonicalPaperTitle(orig.paper)
      if (canon !== orig.paper) stats.renamedPaperRefs += 1
      next.paper = canon || undefined
    }
    if (Array.isArray(orig.papers) && orig.papers.length > 0) {
      const grouped = new Map()
      for (const ref of orig.papers) {
        if (!ref?.paper) continue
        const canon = canonicalPaperTitle(ref.paper)
        if (!canon) continue
        if (canon !== ref.paper) stats.renamedPaperRefs += 1
        const arr = grouped.get(canon) ?? []
        arr.push(Number(ref.order))
        grouped.set(canon, arr)
      }
      const deduped = []
      for (const [paperName, ords] of grouped.entries()) {
        if (ords.length > 1) stats.singleQuestionDupRefsRemoved += ords.length - 1
        deduped.push({ paper: paperName, order: pickCanonicalOrderOnSameQuestion(next, ords) })
      }
      next.papers = deduped
    }
    byId.set(next.id, next)
    return next
  })

  // 2) 聚合各规范试卷成员
  const paperBuckets = new Map()
  for (const item of nextItems) {
    if (item.subject !== 'xingce' || !Array.isArray(item.papers)) continue
    for (const ref of item.papers) {
      let arr = paperBuckets.get(ref.paper)
      if (!arr) {
        arr = []
        paperBuckets.set(ref.paper, arr)
      }
      arr.push({ id: item.id, order: ref.order })
    }
  }

  // 3) 跨题源同卷重复脱离（只摘除冗余副本题目的当前 paper 归属，不删题目文件本身）
  const detachedPairs = new Set() // `${id}\0${paper}`
  const newOrderOverrides = new Map() // `${id}\0${paper}` -> order

  for (const [paperName, members] of paperBuckets.entries()) {
    if (members.length < 10) continue
    const rankedMembers = members
      .map((m) => ({ ...m, item: byId.get(m.id), rank: sourcePaperRank(byId.get(m.id)) }))
      .sort((a, b) => b.rank - a.rank || a.id.localeCompare(b.id))

    const seenFuzzy = new Map()
    const seenOrderSlot = new Map()
    const surviving = []

    for (const m of rankedMembers) {
      const key = `${m.id}\u0000${paperName}`
      const fk = fuzzyQuestionKeyInPaper(m.item)
      let dupOf = fk ? seenFuzzy.get(fk) : undefined

      if (!dupOf && m.order > 0) {
        const slotKey = `${m.order}\u0000${normalizeXingceModule(m.item.category)}\u0000${(m.item.answer ?? []).join('')}`
        const existingAtSlot = seenOrderSlot.get(slotKey)
        if (existingAtSlot && existingAtSlot.item.source !== m.item.source) {
          const sim = diceBigrams(stripPunct(existingAtSlot.item.stem), stripPunct(m.item.stem))
          if (sim >= 0.48) dupOf = existingAtSlot
        }
        if (!dupOf && !existingAtSlot) seenOrderSlot.set(slotKey, m)
      }

      if (dupOf && dupOf.id !== m.id) {
        detachedPairs.add(key)
        stats.crossSourcePaperDupsDetached += 1
        continue
      }
      if (fk && !seenFuzzy.has(fk)) seenFuzzy.set(fk, m)
      surviving.push(m)
    }

    // 检查存活题目之间是否存在题号冲突或非正题号
    const seenOrders = new Set()
    let hasCollision = false
    for (const m of surviving) {
      if (!Number.isFinite(m.order) || m.order <= 0 || seenOrders.has(m.order)) {
        hasCollision = true
        break
      }
      seenOrders.add(m.order)
    }

    if (hasCollision) {
      stats.reindexedCollidingPapers += 1
      // 计算各模块中 OpenExam 提供的全卷起始偏移，辅助对齐同模块未匹配题
      const moduleMinOeOrder = new Map()
      for (const m of surviving) {
        if (m.item.source === '本地资料/OpenExam') {
          const modR = examModuleSortRank(m.item)
          const cur = moduleMinOeOrder.get(modR)
          if (cur === undefined || m.order < cur) moduleMinOeOrder.set(modR, m.order)
        }
      }

      // 将同组材料题（groupId 或同材料）锁在一起整体排序，避免材料套题拆散
      const unitMap = new Map()
      const units = []
      for (const m of surviving) {
        const uKey = m.item.groupId
          ? `grp:${normalizeXingceModule(m.item.category)}:${m.item.groupId}`
          : `one:${m.id}`
        let u = unitMap.get(uKey)
        if (!u) {
          u = []
          unitMap.set(uKey, u)
          units.push(u)
        }
        u.push(m)
      }

      const sortKeyOfMember = (m) => {
        const modR = examModuleSortRank(m.item)
        const baseStart = moduleMinOeOrder.get(modR)
        const isLocal =
          m.item.source.startsWith('开源真题/xingcezhenti') &&
          baseStart !== undefined &&
          baseStart > 15 &&
          m.order <= 40
        return isLocal ? baseStart - 1 + m.order : m.order
      }

      for (const u of units) {
        u.sort((a, b) => {
          const ga = a.item.groupOrder ?? Number.MAX_SAFE_INTEGER
          const gb = b.item.groupOrder ?? Number.MAX_SAFE_INTEGER
          return ga - gb || a.order - b.order || a.id.localeCompare(b.id)
        })
      }

      units.sort((ua, ub) => {
        const modA = examModuleSortRank(ua[0].item)
        const modB = examModuleSortRank(ub[0].item)
        if (modA !== modB) return modA - modB
        const ka = Math.min(...ua.map(sortKeyOfMember))
        const kb = Math.min(...ub.map(sortKeyOfMember))
        return ka - kb || ua[0].id.localeCompare(ub[0].id)
      })

      let seq = 1
      for (const u of units) {
        for (const m of u) {
          newOrderOverrides.set(`${m.id}\u0000${paperName}`, seq)
          seq += 1
        }
      }
    }
  }

  // 4) 回写修正后的 papers 与 paper
  const finalItems = nextItems.map((item) => {
    if (item.subject !== 'xingce') return item
    let changed = false
    let nextPapers = item.papers
    if (Array.isArray(item.papers)) {
      const updatedPapers = []
      for (const ref of item.papers) {
        const key = `${item.id}\u0000${ref.paper}`
        if (detachedPairs.has(key)) {
          changed = true
          continue
        }
        const overrideOrd = newOrderOverrides.get(key)
        if (overrideOrd !== undefined && overrideOrd !== ref.order) {
          changed = true
          updatedPapers.push({ paper: ref.paper, order: overrideOrd })
        } else {
          updatedPapers.push(ref)
        }
      }
      nextPapers = updatedPapers
    }
    let nextPaper = item.paper
    if (nextPaper && detachedPairs.has(`${item.id}\u0000${nextPaper}`)) {
      nextPaper = nextPapers?.[0]?.paper || undefined
      changed = true
    }
    if (!changed) return item
    return {
      ...item,
      ...(nextPaper ? { paper: nextPaper } : { paper: undefined }),
      papers: nextPapers?.length ? nextPapers : undefined
    }
  })

  return { items: finalItems, stats }
}

/** 对已加载的全量题库条目执行完整三步零成本扩容精修（纯内存转换，不碰磁盘） */
export function curateXingceBankItems(rawItems) {
  // 0. 文本水印清理
  let watermarksCleaned = 0
  const cleaned = rawItems.map((item) => {
    if (item.subject !== 'xingce') return item
    const nextStem = cleanAdWatermarks(item.stem)
    const nextMat = item.material !== undefined ? cleanAdWatermarks(item.material) : undefined
    const nextExp = cleanAdWatermarks(item.explanation)
    const nextOpts = Array.isArray(item.options)
      ? item.options.map((o) => ({ ...o, text: cleanAdWatermarks(o.text ?? '') }))
      : item.options
    const optsChanged = JSON.stringify(nextOpts) !== JSON.stringify(item.options)
    if (
      nextStem !== item.stem ||
      nextMat !== item.material ||
      nextExp !== item.explanation ||
      optsChanged
    ) {
      watermarksCleaned += 1
      return {
        ...item,
        stem: nextStem,
        ...(nextMat !== undefined ? { material: nextMat || undefined } : {}),
        explanation: nextExp,
        options: nextOpts
      }
    }
    return item
  })

  // 1. 先修复误判大组与粘滞材料（防止伪材料干扰后续文章阅读分类与难度评定）
  const groupRes = repairVaultGroups(cleaned)

  // 2. 再做行测二级子类统一与客观难度评定
  let categoryUpdated = 0
  let difficultyUpdated = 0
  const classified = groupRes.items.map((item) => {
    if (item.subject !== 'xingce') return item
    const nextCat = classifyXingceSubcategory(item)
    const itemWithCat = nextCat !== item.category ? { ...item, category: nextCat } : item
    const nextDiff = computeObjectiveDifficulty(itemWithCat)
    if (nextCat !== item.category) categoryUpdated += 1
    if (nextDiff !== item.difficulty) difficultyUpdated += 1
    if (nextCat === item.category && nextDiff === item.difficulty) return item
    return {
      ...itemWithCat,
      difficulty: nextDiff
    }
  })

  // 3. 最后规范与校准真题试卷名、单题重复及同卷碰撞（依赖归一化后子类排序）
  const paperRes = calibrateVaultPapers(classified)

  return {
    items: paperRes.items,
    stats: {
      totalXingce: rawItems.filter((x) => x.subject === 'xingce').length,
      watermarksCleaned,
      ...groupRes.stats,
      categoryUpdated,
      difficultyUpdated,
      ...paperRes.stats
    }
  }
}

export { isWholeXingceModule, normalizeXingceModule }
