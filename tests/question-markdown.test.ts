import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { MarkdownContent } from '../src/renderer/src/components/MarkdownContent'
import {
  isFormulaAssetPath,
  normalizeQuestionMarkdown,
  renderBlanksInEscapedPlainText
} from '../src/shared/question-markdown'

describe('question-markdown normalization & rendering', () => {
  it('把句中连续 \\u00A0 填空还原为下划线 span，同时保留段首正常缩进', () => {
    const raw =
      '\u00A0\u00A0\u00A0\u00A0\u00A0\u00A0\u00A0\u00A0杨星宇表示，从这个意义上讲，' +
      '\u00A0'.repeat(20) +
      '。'
    const normalized = normalizeQuestionMarkdown(raw)
    expect(normalized.startsWith('\u00A0'.repeat(8) + '杨星宇表示')).toBe(true)
    expect(normalized).toContain(
      '<span class="tz-blank tz-blank--lg" aria-label="填空横线"></span>。'
    )
  })

  it('支持交替 \\u00A0 与普通空格的填空，不误伤正常单空格', () => {
    const raw =
      '结合给定资料，以“文明的养成，重在\u00A0 \u00A0 \u00A0 \u00A0 \u00A0\u00A0”为题，写一篇 800 字文章。'
    const normalized = normalizeQuestionMarkdown(raw)
    expect(normalized).toContain(
      '<span class="tz-blank tz-blank--md" aria-label="填空横线"></span>”为题'
    )
    expect(normalized).toContain('写一篇 800 字文章。')
  })

  it('句首紧接中文标点的连续 \\u00A0 识别为句首填空而非段落缩进', () => {
    const raw = '\u00A0\u00A0\u00A0\u00A0\u00A0\u00A0，让绿水青山充分发挥经济社会效益。'
    const normalized = normalizeQuestionMarkdown(raw)
    expect(normalized).toBe(
      '<span class="tz-blank tz-blank--md" aria-label="填空横线"></span>，让绿水青山充分发挥经济社会效益。'
    )
  })

  it('同段多个 _____ 转为下划线 span，MarkdownContent 渲染时不产生 <strong> 加粗吞横线', () => {
    const raw = '不讳疾忌医、不_______，及时发现问题；强调_______，不断深化认识。'
    const html = renderToStaticMarkup(createElement(MarkdownContent, { content: raw }))
    expect(html).not.toContain('<strong>')
    const blanks = html.match(/class="tz-blank tz-blank--md"/g) ?? []
    expect(blanks).toHaveLength(2)
  })

  it('转义数学不等式 <x<20-x 与 <y<1，避免被 rehype-raw/sanitize 当成非法 HTML 标签吞掉', () => {
    const html = renderToStaticMarkup(
      createElement(MarkdownContent, {
        content: '由题意得 0<x<20-x 且 0<y<1，同时保留 <b>强调</b>。'
      })
    )
    expect(html).toContain('0&lt;x&lt;20-x')
    expect(html).toContain('0&lt;y&lt;1')
    expect(html).toContain('<b>强调</b>')
  })

  it('保护代码块和图片路径中的下划线不被替换为横线 span', () => {
    const raw = '图见 ![示意图](assets/fig___01.png) 与 `a___b` 文本_______结束'
    const normalized = normalizeQuestionMarkdown(raw)
    expect(normalized).toContain('![示意图](assets/fig___01.png)')
    expect(normalized).toContain('`a___b`')
    expect(normalized).toContain(
      '文本<span class="tz-blank tz-blank--md" aria-label="填空横线"></span>结束'
    )
  })

  it('rehype-sanitize 仍拦截恶意标签与未在白名单内的 span class', () => {
    const html = renderToStaticMarkup(
      createElement(MarkdownContent, {
        content: '<span class="evil">hi</span><script>alert(1)</script>答案_______'
      })
    )
    expect(html).not.toContain('<script>')
    expect(html).not.toContain('class="evil"')
    expect(html).toContain('class="tz-blank tz-blank--md"')
  })

  it('识别 formula-*.png 行内公式图并区分普通图形推理图', () => {
    expect(isFormulaAssetPath('assets/formula-15dd52b0a61a8869.png')).toBe(true)
    expect(isFormulaAssetPath('formula-abc.webp?v=1')).toBe(true)
    expect(isFormulaAssetPath('assets/60768b640c2de983.png')).toBe(false)
    expect(isFormulaAssetPath(undefined)).toBe(false)
  })

  it('MarkdownContent 仅给 formula-*.png 挂 tz-formula-img 类，普通配图不挂', () => {
    const html = renderToStaticMarkup(
      createElement(MarkdownContent, {
        content: '普通图 ![图](assets/fig-01.png) 与公式 ![f](assets/formula-1234.png)',
        sourceFilePath: 'q1.md'
      })
    )
    expect(html).toContain(
      '<img src="/api/assets?sourceFilePath=q1.md&amp;assetPath=assets%2Ffig-01.png"'
    )
    expect(html).toContain(
      '<img class="tz-formula-img" src="/api/assets?sourceFilePath=q1.md&amp;assetPath=assets%2Fformula-1234.png"'
    )
  })

  it('打印/导出纯文本转义片段同样将 \\u00A0 与 ___ 渲染为 pdf-blank', () => {
    const out = renderBlanksInEscapedPlainText(
      '从这个意义上讲，' + '\u00A0'.repeat(14) + '；二是_____。'
    )
    expect(out).toContain('class="pdf-blank tz-blank--lg"')
    expect(out).toContain('class="pdf-blank tz-blank--sm"')
  })
})
