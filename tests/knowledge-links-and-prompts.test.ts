import { describe, expect, it } from 'vitest'
import type { KnowledgeDocument } from '../src/shared/contracts'
import { composeWrongQuestionPrompt } from '../src/shared/prompts'
import {
  buildPracticeLinkForDocument,
  matchRelatedDocuments,
  routeForDocument
} from '../src/renderer/src/services/knowledge-links'

function makeDoc(overrides: Partial<KnowledgeDocument>): KnowledgeDocument {
  return {
    id: 'doc-1',
    subject: 'xingce',
    kind: 'method',
    title: '资料分析速算与增长率方法',
    summary: '覆盖现期、基期、增长率与百化分速算',
    content: '# 正文',
    tags: ['资料分析', '增长率'],
    ...overrides
  }
}

describe('错题与知识文档双向跳转联动', () => {
  it('routeForDocument 按科目和类型生成准确路由与 docId 参数', () => {
    expect(routeForDocument({ id: 'd 1', subject: 'xingce', kind: 'method' })).toBe(
      '/thinking/xingce?docId=d%201'
    )
    expect(routeForDocument({ id: 'd2', subject: 'xingce', kind: 'knowledge' })).toBe(
      '/knowledge/xingce?docId=d2'
    )
    expect(routeForDocument({ id: 'd3', subject: 'shenlun', kind: 'method' })).toBe(
      '/thinking/shenlun?docId=d3'
    )
    expect(routeForDocument({ id: 'd4', subject: 'shenlun', kind: 'knowledge' })).toBe(
      '/knowledge/shenlun?docId=d4'
    )
    expect(routeForDocument({ id: 'p1', subject: 'common', kind: 'pattern' })).toBe(
      '/patterns?docId=p1'
    )
  })

  it('matchRelatedDocuments 精准匹配同科考点、隔离跨科文档并降权申论素材碎片', () => {
    const docs: KnowledgeDocument[] = [
      makeDoc({
        id: 'xc-data',
        subject: 'xingce',
        kind: 'method',
        title: '资料分析速算与增长率方法',
        tags: ['资料分析', '增长率']
      }),
      makeDoc({
        id: 'xc-graph',
        subject: 'xingce',
        kind: 'method',
        title: '图形推理特征图规律',
        tags: ['判断推理', '图形推理']
      }),
      makeDoc({
        id: 'sl-method',
        subject: 'shenlun',
        kind: 'method',
        title: '归纳概括提炼要点方法',
        tags: ['归纳概括']
      }),
      makeDoc({
        id: 'sl-quote-frag',
        subject: 'shenlun',
        kind: 'knowledge',
        title: '金句摘录：归纳概括高质量发展',
        tags: ['金句', '归纳概括']
      })
    ]

    const xingceMatches = matchRelatedDocuments(
      { subject: 'xingce', category: '资料分析', tags: ['增长率', '第1套'] },
      docs
    )
    expect(xingceMatches.map((d) => d.id)).toEqual(['xc-data'])

    const shenlunMatches = matchRelatedDocuments(
      { subject: 'shenlun', category: '归纳概括', tags: ['归纳概括'] },
      docs
    )
    expect(shenlunMatches[0]?.id).toBe('sl-method')
    expect(shenlunMatches.every((d) => d.subject !== 'xingce')).toBe(true)
  })

  it('buildPracticeLinkForDocument 为行测与申论文档生成带科目和模块的练习链接', () => {
    const xingceUrl = buildPracticeLinkForDocument(
      makeDoc({
        subject: 'xingce',
        title: '图形推理对称性与一笔画特征图',
        tags: ['判断推理', '图推']
      }),
      5
    )
    const xingceParams = new URLSearchParams(xingceUrl.split('?')[1])
    expect(xingceUrl.startsWith('/practice?')).toBe(true)
    expect(xingceParams.get('subject')).toBe('xingce')
    expect(xingceParams.get('category')).toBe('图形推理')
    expect(xingceParams.get('count')).toBe('5')

    const shenlunUrl = buildPracticeLinkForDocument(
      makeDoc({
        subject: 'shenlun',
        title: '综合分析答题框架',
        tags: ['综合分析']
      }),
      5
    )
    expect(shenlunUrl.startsWith('/shenlun-solution?')).toBe(true)
    const shenlunParams = new URLSearchParams(shenlunUrl.split('?')[1])
    expect(shenlunParams.get('type')).toBe('综合题')

    const genericShenlunUrl = buildPracticeLinkForDocument(
      makeDoc({
        subject: 'shenlun',
        title: '申论通用审题框架',
        summary: '通用方法',
        tags: ['申论']
      }),
      5
    )
    expect(genericShenlunUrl).toBe('/shenlun-solution')
  })
})

describe('AI 错题讲解模式提示词协议', () => {
  it('默认调用保持向后兼容，三种模式各自注入独立教学契约', () => {
    const base = composeWrongQuestionPrompt({ subject: 'xingce', category: '资料分析' })
    const stepped = composeWrongQuestionPrompt({
      subject: 'xingce',
      category: '资料分析',
      style: 'step-by-step'
    })
    const socratic = composeWrongQuestionPrompt({
      subject: 'xingce',
      category: '资料分析',
      style: 'socratic'
    })
    const concise = composeWrongQuestionPrompt({
      subject: 'xingce',
      category: '资料分析',
      style: 'concise'
    })

    expect(base).not.toContain('本次讲解模式：')
    expect(stepped).toContain('本次讲解模式：分步精讲')
    expect(stepped).toContain('下次第一步动作')
    expect(socratic).toContain('本次讲解模式：苏格拉底引导')
    expect(socratic).toContain('不要直接铺陈完整解题过程')
    expect(concise).toContain('本次讲解模式：极速要点')
  })
})
