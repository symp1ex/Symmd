import MarkdownIt from 'markdown-it'
import Token from 'markdown-it/lib/token.mjs'
import { addMarkdownExtensions, type PreviewDiagnostic } from './extensions'

const transparentPixel = 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs='
const allowedHtmlTags = new Set([
  'a', 'article', 'aside', 'b', 'blockquote', 'br', 'caption', 'code', 'col', 'colgroup',
  'dd', 'del', 'details', 'div', 'dl', 'dt', 'em', 'figcaption', 'figure', 'footer',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'i', 'img', 'ins', 'kbd', 'li',
  'main', 'mark', 'ol', 'p', 'pre', 's', 'section', 'small', 'span', 'strong', 'sub',
  'summary', 'sup', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'ul',
])
const blockHtmlTags = new Set([
  'article', 'aside', 'blockquote', 'details', 'div', 'dl', 'figure', 'footer', 'h1',
  'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'img', 'main', 'ol', 'p', 'pre', 'section',
  'table', 'ul',
])
const voidHtmlTags = new Set(['br', 'col', 'hr', 'img'])

const markdown = new MarkdownIt({
  html: true,
  linkify: true,
  typographer: false,
  breaks: false,
})
addMarkdownExtensions(markdown)

function isClosingFenceLine(line: string | undefined, markup: string): boolean {
  const match = line?.replace(/\r$/, '').match(/^ {0,3}(`+|~+)[\t ]*$/)
  return Boolean(match && match[1][0] === markup[0] && match[1].length >= markup.length)
}

function htmlAttributes(source: string): Map<string, string> {
  const attributes = new Map<string, string>()
  for (const match of source.matchAll(/([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) {
    const name = match[1].toLowerCase()
    const value = match[2] ?? match[3] ?? match[4] ?? ''
    if (!attributes.has(name)) {
      attributes.set(name, value.replace(/&(?:#[xX]?[a-f\d]+|[a-z][a-z\d]*);/gi, markdown.utils.unescapeAll))
    }
  }
  return attributes
}

function htmlURL(value: string | undefined): string {
  const url = markdown.normalizeLink(value?.trim() ?? '')
  return markdown.validateLink(url) ? url : ''
}

function sanitizeHtml(raw: string, sourceLine?: string): string {
  const tagPattern = /<!--[\s\S]*?(?:-->|$)|<(?:"[^"]*"|'[^']*'|[^"'<>])*>/g
  let rendered = ''
  let offset = 0
  let sourceLineAdded = false

  for (const match of raw.matchAll(tagPattern)) {
    const index = match.index ?? 0
    rendered += markdown.utils.escapeHtml(raw.slice(offset, index))
    const rawTag = match[0]
    offset = index + rawTag.length
    if (rawTag.startsWith('<!--')) continue
    const tag = rawTag.match(/^<(\/?)([a-z][a-z0-9-]*)(?=[\s/>])([\s\S]*)>$/i)
    if (!tag) {
      rendered += markdown.utils.escapeHtml(rawTag)
      continue
    }

    const closing = tag[1] === '/'
    const name = tag[2].toLowerCase()
    if (name === 'br' && closing) {
      rendered += '<br>'
    } else if (name === 'input' && !closing) {
      const checked = htmlAttributes(tag[3]).has('checked')
      rendered += `<input type="checkbox" disabled${checked ? ' checked' : ''}>`
    } else if (!allowedHtmlTags.has(name) || (closing && voidHtmlTags.has(name))) {
      rendered += markdown.utils.escapeHtml(rawTag)
    } else if (closing) {
      rendered += `</${name}>`
    } else {
      const attrs = htmlAttributes(tag[3])
      const token = new Token('html_tag', name, 0)
      if (name === 'details' && attrs.has('open')) token.attrSet('open', '')
      if (name === 'a') {
        const href = htmlURL(attrs.get('href'))
        if (href) token.attrSet('href', href)
      }
      if (name === 'img') {
        token.attrSet('alt', attrs.get('alt') ?? '')
        const src = htmlURL(attrs.get('src'))
        if (src) setImageSource(token, src)
        const width = attrs.get('width')
        if (width && /^\d{1,5}$/.test(width) && Number(width) > 0) token.attrSet('width', width)
      }
      const colspan = attrs.get('colspan')
      if ((name === 'th' || name === 'td') && colspan && /^\d{1,4}$/.test(colspan) && Number(colspan) > 0) token.attrSet('colspan', colspan)
      if (sourceLine && !sourceLineAdded && blockHtmlTags.has(name)) {
        token.attrSet('data-source-line', sourceLine)
        sourceLineAdded = true
      }
      rendered += markdown.renderer.renderToken([token], 0, markdown.options)
    }
  }

  return rendered + markdown.utils.escapeHtml(raw.slice(offset))
}

markdown.renderer.rules.html_block = (tokens, index) => sanitizeHtml(tokens[index].content, tokens[index].attrGet('data-source-line') ?? undefined)
markdown.renderer.rules.html_inline = (tokens, index) => sanitizeHtml(tokens[index].content)

markdown.core.ruler.push('symmd_source_lines', (state) => {
  const sourceLines = state.src.split('\n')
  for (const token of state.tokens) {
    if (token.type === 'fence' && token.map) {
      token.meta = { ...token.meta, symmdClosedFence: isClosingFenceLine(sourceLines[token.map[1] - 1], token.markup) }
      if (token.info.trim().split(/\s+/, 1)[0]?.toLowerCase() === 'math') token.type = 'math_block'
    }
    if (token.map && (token.nesting === 1 || ['fence', 'code_block', 'html_block', 'front_matter', 'math_block'].includes(token.type))) {
      token.attrSet('data-source-line', String(token.map[0] + 1))
    }
  }
})

markdown.core.ruler.push('symmd_heading_ids', (state) => {
  const ids = new Set<string>()
  for (const [index, token] of state.tokens.entries()) {
    if (token.type !== 'heading_open') continue
    const text = state.tokens[index + 1].children?.map((child) => {
      if (child.type === 'softbreak' || child.type === 'hardbreak') return ' '
      return ['text', 'code_inline', 'image', 'math_inline'].includes(child.type) ? child.content : ''
    }).join('') ?? ''
    const base = text.normalize('NFC').toLowerCase().trim().replace(/[^\p{L}\p{M}\p{N}\s_-]/gu, '').replace(/\s+/g, '-') || 'heading'
    let id = base
    for (let suffix = 1; ids.has(id); suffix += 1) id = `${base}-${suffix}`
    token.attrSet('id', id)
    ids.add(id)
  }
})

markdown.core.ruler.push('symmd_task_lists', (state) => {
  for (const token of state.tokens) {
    if (token.type !== 'inline' || !/^\[[ xX]\]\s+/.test(token.content)) continue
    const checked = /^\[[xX]\]/.test(token.content)
    token.content = token.content.replace(/^\[[ xX]\]\s+/, '')
    const firstText = token.children?.find((child) => child.type === 'text')
    if (firstText) firstText.content = firstText.content.replace(/^\[[ xX]\]\s+/, '')
    const checkbox = new state.Token('html_inline', '', 0)
    checkbox.content = `<input type="checkbox" disabled${checked ? ' checked' : ''}>`
    token.children?.unshift(checkbox)
  }
})

markdown.renderer.rules.fence = (tokens, index) => {
  const token = tokens[index]
  const content = token.meta?.symmdClosedFence && token.content.endsWith('\n')
    ? token.content.slice(0, -1)
    : token.content
  const language = token.info.trim().split(/\s+/)[0]?.toLowerCase() ?? ''
  const safeLanguage = /^[a-z0-9_+#.-]+$/.test(language) ? language : ''
  const languageAttributes = safeLanguage
    ? ` class="language-${markdown.utils.escapeHtml(safeLanguage)}" data-language="${markdown.utils.escapeHtml(safeLanguage)}"`
    : ''
  const sourceLine = token.attrGet('data-source-line')
  const sourceLineAttribute = sourceLine ? ` data-source-line="${markdown.utils.escapeHtml(sourceLine)}"` : ''
  if (language === 'mermaid') {
    return `<div class="mermaid-diagram" data-mermaid-source="${markdown.utils.escapeHtml(content)}"${sourceLineAttribute}></div>\n`
  }
  const copyIcon = '<svg class="code-copy__copy" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4V2.75C4 1.78 4.78 1 5.75 1h7.5C14.22 1 15 1.78 15 2.75v7.5c0 .97-.78 1.75-1.75 1.75H12v1.25c0 .97-.78 1.75-1.75 1.75h-7.5C1.78 15 1 14.22 1 13.25v-7.5C1 4.78 1.78 4 2.75 4H4Zm1.5 0h4.75C11.22 4 12 4.78 12 5.75v4.75h1.25a.25.25 0 0 0 .25-.25v-7.5a.25.25 0 0 0-.25-.25h-7.5a.25.25 0 0 0-.25.25V4Zm-2.75 1.5a.25.25 0 0 0-.25.25v7.5c0 .14.11.25.25.25h7.5a.25.25 0 0 0 .25-.25v-7.5a.25.25 0 0 0-.25-.25h-7.5Z"/></svg>'
  const successIcon = '<svg class="code-copy__success" viewBox="0 0 16 16" aria-hidden="true"><path d="m6.5 11.2-3.2-3.2 1.05-1.05L6.5 9.08l5.15-5.13L12.7 5l-6.2 6.2Z"/></svg>'
  return `<div class="code-block"${sourceLineAttribute}><button type="button" class="code-copy" data-copy-code aria-label="Copy code" title="Copy code">${copyIcon}${successIcon}</button><pre><code${languageAttributes}>${markdown.utils.escapeHtml(content)}</code></pre></div>\n`
}

function setImageSource(token: Token, source: string): void {
  let decodedSource = ''
  try {
    decodedSource = decodeURIComponent(source)
  } catch {
    // Malformed URL escaping is not a valid local resource reference.
  }
  const isRemoteImage = /^https?:\/\//i.test(source)
  const isDataImage = /^data:image\/(?:gif|png|jpeg|webp);/i.test(source)
  const isWindowsPath = /^[a-z]:[\\/]/i.test(decodedSource) || decodedSource.startsWith('\\\\')
  const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(decodedSource)
  const isLocalImage = decodedSource !== '' && (isWindowsPath || (!hasScheme && !decodedSource.startsWith('//')))

  if (isRemoteImage || isDataImage) {
    token.attrSet('src', source)
  } else if (isLocalImage) {
    token.attrSet('src', transparentPixel)
    token.attrSet('data-resource-src', source)
  } else {
    token.attrSet('src', transparentPixel)
    token.attrSet('data-blocked-src', source)
    token.attrSet('title', 'Image source is blocked')
  }
}

const defaultImageRule = markdown.renderer.rules.image
markdown.renderer.rules.image = (tokens, index, options, env, self) => {
  const token = tokens[index]
  setImageSource(token, token.attrGet('src') ?? '')
  const renderer = defaultImageRule ?? ((items: Token[], tokenIndex: number, rendererOptions, _rendererEnv, rendererSelf) => rendererSelf.renderToken(items, tokenIndex, rendererOptions))
  return renderer(tokens, index, options, env, self)
}

export function renderMarkdown(source: string, diagnostics?: PreviewDiagnostic[]): string {
  return markdown.render(source, { diagnostics })
}
