import { useCallback, useEffect, useMemo, useRef } from 'react'
import { native, type MarkdownFile } from '../bridge/native'
import * as monaco from '../editor/monaco'
import type { PreviewDiagnostic } from '../markdown/extensions'
import { renderMarkdown } from '../markdown/render'
import { isSaveableLink } from './linkContext'
import { startMermaidRendering } from './mermaid'

async function copyText(text: string): Promise<void> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return
    }
  } catch {
    // WebView2 can expose Clipboard API while denying it; use the legacy local fallback.
  }

  const textarea = document.createElement('textarea')
  const selection = document.getSelection()
  const ranges = selection ? [...Array.from({ length: selection.rangeCount }, (_, index) => selection.getRangeAt(index))] : []
  textarea.value = text
  textarea.style.position = 'fixed'
  textarea.style.opacity = '0'
  document.body.appendChild(textarea)
  textarea.select()
  try {
    if (!document.execCommand('copy')) throw new Error('Clipboard is unavailable')
  } finally {
    textarea.remove()
    if (selection) {
      selection.removeAllRanges()
      for (const range of ranges) selection.addRange(range)
    }
  }
}

interface Props {
  source: string
  documentPath: string
  sourceLine: number
  onSourceLine(line: number): void
  onOpenDocument(file: MarkdownFile, fragment?: string): Promise<void>
  fragmentRequest?: { fragment: string }
  onFragmentHandled(request: { fragment: string }): void
  onError(message: string): void
  syncEnabled: boolean
  theme: 'dark' | 'light'
  zoom: number
}

function reportPreviewError(kind: string, detail: string): void {
  void native.reportRuntimeEvent(kind, detail).catch(() => undefined)
}

function nativeFailureReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  const operation = message.match(/^(parse (?:link|resource reference)|decode (?:link path|resource path)|open relative link|resolve resource|stat resource|read resource|read|open shell)(?=[: ])/)
  if (operation) return `${operation[0]} failed`
  const knownReasons = [
    'link scheme is blocked', 'absolute local links are blocked', 'relative link points to a directory',
    'save the document before opening relative links', 'only local filesystem resources are supported',
    'resource is not a file or is larger than 25 MiB', 'only image resources are supported', 'resource content is not an image',
  ]
  return knownReasons.includes(message) ? message : 'native request failed'
}

export function MarkdownPreview({ source, documentPath, sourceLine, onSourceLine, onOpenDocument, fragmentRequest, onFragmentHandled, onError, syncEnabled, theme, zoom }: Props) {
  const hostRef = useRef<HTMLDivElement>(null)
  const programmaticScrollTopRef = useRef<number>(undefined)
  const latestLinkRef = useRef(0)
  const codeSourcesRef = useRef(new WeakMap<HTMLElement, string>())
  const { html, diagnostics } = useMemo(() => {
    const diagnostics: PreviewDiagnostic[] = []
    return { html: renderMarkdown(source, diagnostics), diagnostics }
  }, [source])
  const reportedDiagnostics = useRef<PreviewDiagnostic[]>(undefined)

  useEffect(() => {
    if (reportedDiagnostics.current === diagnostics) return
    reportedDiagnostics.current = diagnostics
    for (const { kind, detail } of diagnostics) reportPreviewError(kind, detail)
  }, [diagnostics])

  const scrollToBlock = useCallback((target: HTMLElement) => {
    const host = hostRef.current
    if (!host) return
    target.scrollIntoView({ block: 'start', behavior: 'instant' })
    programmaticScrollTopRef.current = host.scrollTop
  }, [])

  const revealFragment = useCallback((fragment: string) => {
    let id: string
    try {
      id = decodeURIComponent(fragment).normalize('NFC')
    } catch {
      reportPreviewError('markdown-link-error', 'Could not navigate to heading: invalid fragment encoding')
      onError('Invalid heading link')
      return
    }
    const headings = hostRef.current?.querySelectorAll<HTMLElement>('h1[id], h2[id], h3[id], h4[id], h5[id], h6[id]')
    const target = headings && Array.from(headings).find((heading) => heading.id === id)
    if (!target) {
      reportPreviewError('markdown-link-error', 'Could not navigate to heading: heading not found')
      onError('Heading not found')
      return
    }
    scrollToBlock(target)
  }, [onError, scrollToBlock])

  useEffect(() => {
    let cancelled = false
    const host = hostRef.current
    if (!host) return
    monaco.editor.setTheme(monaco.editorTheme(theme))
    for (const code of host.querySelectorAll<HTMLElement>('.code-block code[data-language]')) {
      const original = codeSourcesRef.current.get(code) ?? code.textContent ?? ''
      codeSourcesRef.current.set(code, original)
      const language = monaco.resolveLanguageID(code.dataset.language ?? '')
      if (!language) continue
      void monaco.editor.colorize(original, language, { tabSize: 4 }).then((highlighted) => {
        if (!cancelled && code.isConnected) code.innerHTML = highlighted
      }).catch((error: unknown) => {
        if (!cancelled) onError(`Could not highlight ${language}: ${error instanceof Error ? error.message : String(error)}`)
      })
    }
    return () => { cancelled = true }
  }, [html, onError, theme])

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    return startMermaidRendering(host, theme)
  }, [html, theme, zoom])

  useEffect(() => {
    let cancelled = false
    const host = hostRef.current
    if (!host) return
    for (const image of host.querySelectorAll<HTMLImageElement>('img[data-resource-src]')) {
      const reference = image.dataset.resourceSrc
      if (!reference || !documentPath) continue
      void native.resolveResource(documentPath, reference).then((dataURL) => {
        if (!cancelled && image.isConnected) image.src = dataURL
      }).catch((error: unknown) => {
        if (!cancelled && image.isConnected) {
          image.alt = `${image.alt} (image unavailable)`
          reportPreviewError('resource-error', `Could not resolve preview image: ${nativeFailureReason(error)}`)
        }
      })
    }
    return () => { cancelled = true }
  }, [documentPath, html])

  useEffect(() => {
    const host = hostRef.current
    if (!host || !syncEnabled || sourceLine < 1) return
    const blocks = [...host.querySelectorAll<HTMLElement>('[data-source-line]')]
    let target = blocks[0]
    for (const block of blocks) {
      if (Number(block.dataset.sourceLine) > sourceLine) break
      target = block
    }
    if (target) scrollToBlock(target)
  }, [sourceLine, html, syncEnabled, scrollToBlock])

  useEffect(() => {
    if (!fragmentRequest) return
    const frame = requestAnimationFrame(() => {
      revealFragment(fragmentRequest.fragment)
      onFragmentHandled(fragmentRequest)
    })
    return () => cancelAnimationFrame(frame)
  }, [fragmentRequest, html, onFragmentHandled, revealFragment])

  return (
    <article
      className={`markdown-preview markdown-preview--${theme}`}
      ref={hostRef}
      tabIndex={0}
      onScroll={(event) => {
        const root = event.currentTarget
        if (!syncEnabled || root.scrollTop === programmaticScrollTopRef.current) return
        programmaticScrollTopRef.current = undefined
        const blocks = [...root.querySelectorAll<HTMLElement>('[data-source-line]')]
        const top = root.getBoundingClientRect().top + 8
        let current = blocks[0]
        for (const block of blocks) { if (block.getBoundingClientRect().top <= top) current = block; else break }
        if (current) onSourceLine(Number(current.dataset.sourceLine) || 1)
      }}
      onContextMenu={(event) => {
        event.preventDefault()
        if (!(event.target instanceof Element)) return
        const root = event.currentTarget
        const anchor = event.target.closest<HTMLAnchorElement>('a[href]')
        const reference = anchor?.getAttribute('href') ?? ''
        const selection = document.getSelection()
        const selectedText = selection?.toString() ?? ''
        const selectionInPreview = Boolean(selection && !selection.isCollapsed && selection.rangeCount && root.contains(selection.getRangeAt(0).commonAncestorContainer))
        void native.showContextMenu({
          editable: false,
          hasSelection: selectionInPreview,
          canSelectAll: Boolean(root.textContent),
          link: Boolean(anchor),
          canSaveLink: Boolean(anchor && isSaveableLink(documentPath, reference)),
        }).then((command) => {
          if (command === 'copy' && selectionInPreview) {
            return copyText(selectedText)
          }
          if (command === 'selectAll') {
            const range = document.createRange()
            range.selectNodeContents(root)
            const currentSelection = document.getSelection()
            currentSelection?.removeAllRanges()
            currentSelection?.addRange(range)
          } else if (command === 'copyLink' && anchor) {
            return copyText(reference)
          } else if (command === 'saveLink' && anchor) {
            return native.saveLinkAs(documentPath, reference)
          }
        }).catch((error: unknown) => onError(error instanceof Error ? error.message : String(error)))
      }}
      onClick={(event) => {
        if (!(event.target instanceof Element)) return
        const copyButton = event.target.closest<HTMLButtonElement>('button[data-copy-code]')
        if (copyButton) {
          const code = copyButton.closest('.code-block')?.querySelector<HTMLElement>('code')
          if (!code) return
          const original = codeSourcesRef.current.get(code) ?? code.textContent ?? ''
          void copyText(original).then(() => {
            copyButton.classList.add('code-copy--copied')
            copyButton.ariaLabel = 'Copied'
            window.setTimeout(() => {
              if (!copyButton.isConnected) return
              copyButton.classList.remove('code-copy--copied')
              copyButton.ariaLabel = 'Copy code'
            }, 1500)
          }).catch(() => {
            copyButton.ariaLabel = 'Copy failed'
          })
          return
        }
        const anchor = event.target.closest<HTMLAnchorElement>('a[href]')
        if (!anchor) return
        event.preventDefault()
        const reference = anchor.getAttribute('href') ?? ''
        const request = ++latestLinkRef.current
        if (reference.startsWith('#')) {
          if (reference.length > 1) revealFragment(reference.slice(1))
          return
        }
        const hash = reference.indexOf('#')
        void native.openLink(documentPath, reference)
          .then((file) => {
            if (file && hostRef.current && request === latestLinkRef.current) {
              return onOpenDocument(file, hash < 0 ? undefined : reference.slice(hash + 1))
            }
          })
          .catch((error: unknown) => {
            reportPreviewError('markdown-link-error', `Could not open preview link: ${nativeFailureReason(error)}`)
            if (hostRef.current && request === latestLinkRef.current) onError(error instanceof Error ? error.message : String(error))
          })
      }}
    >
      <div
        className="markdown-preview__content"
        style={{ zoom: zoom / 100 }}
        // Raw Markdown HTML reaches this sink only through the tag and attribute allowlist.
        dangerouslySetInnerHTML={{ __html: html }}
      />
    </article>
  )
}
