import type { ReactNode } from 'react'

export interface RenderInlineOptions {
  relativeLinkBase?: string
}

function renderInnerTokens(
  text: string,
  options: RenderInlineOptions | undefined,
  keyPrefix: string
): ReactNode[] {
  const nodes: ReactNode[] = []
  const innerRe = /(`[^`]+`|\[[^\]]+\]\([^)]+\))/g
  let lastIndex = 0
  let match: RegExpExecArray | null
  let key = 0

  while ((match = innerRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index))
    }
    const token = match[0]
    if (token.startsWith('`') && token.endsWith('`')) {
      nodes.push(<code key={`${keyPrefix}-c${key++}`}>{token.slice(1, -1)}</code>)
    } else if (token.startsWith('[')) {
      const linkMatch = token.match(/^\[([^\]]+)\]\(([^)]+)\)$/)
      if (linkMatch) {
        const [, label, rawHref] = linkMatch
        const href = rawHref ?? '#'
        if (href.startsWith('#')) {
          nodes.push(
            <a
              key={`${keyPrefix}-a${key++}`}
              href={href}
              onClick={(e) => {
                e.preventDefault()
                const target = document.getElementById(href.slice(1))
                target?.scrollIntoView({ behavior: 'smooth', block: 'start' })
              }}
            >
              {label}
            </a>
          )
        } else {
          const resolved = /^https?:\/\//i.test(href)
            ? href
            : options?.relativeLinkBase
              ? `${options.relativeLinkBase}${href}`
              : href
          nodes.push(
            <a key={`${keyPrefix}-a${key++}`} href={resolved} target="_blank" rel="noreferrer">
              {label}
            </a>
          )
        }
      }
    }
    lastIndex = match.index + token.length
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex))
  }
  return nodes
}

/**
 * 解析并渲染常用行内 Markdown（加粗及其内部嵌套的行内代码/链接）。
 */
export function renderInline(text: string, options?: RenderInlineOptions): ReactNode[] {
  const nodes: ReactNode[] = []
  const boldRe = /\*\*([^*]+)\*\*/g
  let lastIndex = 0
  let match: RegExpExecArray | null
  let key = 0

  while ((match = boldRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(...renderInnerTokens(text.slice(lastIndex, match.index), options, `t${key++}`))
    }
    const inner = match[1] ?? ''
    nodes.push(<strong key={`b${key++}`}>{renderInnerTokens(inner, options, `bi${key}`)}</strong>)
    lastIndex = match.index + match[0].length
  }

  if (lastIndex < text.length) {
    nodes.push(...renderInnerTokens(text.slice(lastIndex), options, `t${key++}`))
  }
  return nodes
}
