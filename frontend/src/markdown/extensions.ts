import katex from 'katex'
import type MarkdownIt from 'markdown-it'
import { isMap, parseDocument } from 'yaml'

export interface PreviewDiagnostic {
  kind: 'markdown-yaml-error' | 'markdown-math-error'
  detail: string
}

interface RenderEnvironment {
  diagnostics?: PreviewDiagnostic[]
}

export function addMarkdownExtensions(markdown: MarkdownIt): void {
  const { escapeHtml } = markdown.utils

  markdown.block.ruler.before('table', 'front_matter', (state, start, end, silent) => {
    if (start !== 0 || state.parentType !== 'root' || !/^---[\t ]*$/.test(state.getLines(0, 1, 0, false))) return false
    let close = 1
    while (close < end && !/^---[\t ]*$/.test(state.getLines(close, close + 1, 0, false))) close += 1
    if (close === end) return false

    const source = state.getLines(1, close, 0, false)
    let content: string
    let failure: string | undefined
    try {
      const yaml = parseDocument(source)
      failure = yaml.errors[0]?.code ?? yaml.warnings[0]?.code
      if (!isMap(yaml.contents) && !(failure && /^[\s]*[\[{]/.test(source))) return false
      content = failure ? '' : Object.entries(yaml.toJS() as Record<string, unknown>).map(([key, value]) => {
        const text = typeof value === 'string' ? value : JSON.stringify(value) ?? ''
        return `<tr><th scope="row">${escapeHtml(key)}</th><td>${escapeHtml(text)}</td></tr>`
      }).join('')
    } catch {
      failure = 'could not convert YAML mapping'
      content = ''
    }

    if (silent) return true
    if (failure) {
      const env: RenderEnvironment = state.env
      env.diagnostics?.push({ kind: 'markdown-yaml-error', detail: `Could not parse front matter: ${failure}` })
    }
    const token = state.push('front_matter', failure ? 'pre' : 'table', 0)
    token.map = [start, close + 1]
    token.content = failure ? escapeHtml(state.getLines(start, close + 1, 0, false)) : `<tbody>${content}</tbody>`
    state.line = close + 1
    return true
  })

  markdown.renderer.rules.front_matter = (tokens, index, _options, _env, renderer) => {
    const token = tokens[index]
    const error = token.tag === 'pre' ? ' aria-label="Could not parse YAML front matter"' : ''
    return `<${token.tag}${renderer.renderAttrs(token)}${error}>${token.content}</${token.tag}>\n`
  }

  markdown.inline.ruler.before('escape', 'math_inline', (state, silent) => {
    const { src, pos, posMax } = state
    if (src[pos] !== '$' || src[pos - 1] === '$' || !src[pos + 1] || /[\s$]/.test(src[pos + 1])) return false
    for (let close = pos + 1; close < posMax && src[close] !== '\n'; close += 1) {
      if (src[close] === '\\' && /[\\$]/.test(src[close + 1] ?? '')) {
        close += 1
        continue
      }
      if (src[close] !== '$') continue
      if (/\s/.test(src[close - 1]) || /[\d$]/.test(src[close + 1] ?? '')) return false
      if (!silent) state.push('math_inline', 'math', 0).content = src.slice(pos + 1, close)
      state.pos = close + 1
      return true
    }
    return false
  })

  markdown.block.ruler.before('fence', 'math_block', (state, start, end, silent) => {
    const isDelimiter = (line: number) => state.sCount[line] - state.blkIndent < 4 &&
      /^\$\$[\t ]*$/.test(state.src.slice(state.bMarks[line] + state.tShift[line], state.eMarks[line]))
    if (!isDelimiter(start)) return false
    let close = start + 1
    for (; close < end; close += 1) {
      if (state.isEmpty(close)) continue
      if (state.sCount[close] < state.blkIndent) return false
      if (isDelimiter(close)) break
      if (state.sCount[close] - state.blkIndent < 4 &&
        /^(?:`{3,}|~{3,})/.test(state.src.slice(state.bMarks[close] + state.tShift[close], state.eMarks[close]))) return false
    }
    if (close === end) return false
    if (silent) return true
    const token = state.push('math_block', 'math', 0)
    token.map = [start, close + 1]
    token.content = state.getLines(start + 1, close, state.blkIndent, false)
    state.line = close + 1
    return true
  }, { alt: ['paragraph'] })

  markdown.renderer.rules.math_inline = (tokens, index, _options, env: RenderEnvironment) =>
    renderMath(tokens[index].content, env, false)
  markdown.renderer.rules.math_block = (tokens, index, _options, env: RenderEnvironment, renderer) =>
    `<div class="math-block"${renderer.renderAttrs(tokens[index])}>${renderMath(tokens[index].content, env, true)}</div>\n`

  function renderMath(source: string, env: RenderEnvironment, displayMode: boolean): string {
    try {
      return katex.renderToString(source, { displayMode, output: 'mathml', trust: false, throwOnError: true, strict: 'error', maxSize: 10, maxExpand: 1000 })
    } catch (error) {
      const reason = error instanceof katex.ParseError ? 'invalid or unsupported TeX' : 'unexpected renderer failure'
      env.diagnostics?.push({ kind: 'markdown-math-error', detail: `Could not render ${displayMode ? 'block' : 'inline'} math: ${reason}` })
      return `<code class="math-error" title="Could not render formula">${escapeHtml(source)}</code>`
    }
  }
}
