import fs from 'node:fs/promises'
import assert from 'node:assert/strict'

const port = process.env.SYMMD_CDP_PORT || '9333'
const action = process.argv[2] || 'snapshot'

const targets = await fetch(`http://127.0.0.1:${port}/json`).then((response) => response.json())
const page = targets.find((target) => target.type === 'page' && target.url.includes('app.symmd.local'))
if (!page) throw new Error('Symmd WebView2 page target was not found')

const socket = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((resolve, reject) => {
  socket.addEventListener('open', resolve, { once: true })
  socket.addEventListener('error', reject, { once: true })
})

let sequence = 0
const pending = new Map()
const events = []
socket.addEventListener('message', (event) => {
  const message = JSON.parse(event.data)
  if (message.id) {
    const waiter = pending.get(message.id)
    if (!waiter) return
    pending.delete(message.id)
    if (message.error) waiter.reject(new Error(JSON.stringify(message.error)))
    else waiter.resolve(message.result)
    return
  }
  if (message.method === 'Runtime.exceptionThrown' || message.method === 'Runtime.consoleAPICalled' || message.method === 'Log.entryAdded' || message.method === 'Network.loadingFailed') {
    events.push(message)
  }
})

function send(method, params = {}) {
  const id = ++sequence
  socket.send(JSON.stringify({ id, method, params }))
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject }))
}

async function evaluate(expression, awaitPromise = true) {
  const result = await send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true })
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.text)
  return result.result.value
}

const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))

await send('Runtime.enable')
await send('Log.enable')
await send('Page.enable')
await send('Network.enable')

async function snapshot() {
  return evaluate(`(async () => ({
    url: location.href,
    origin: location.origin,
    title: document.title,
    readyState: document.readyState,
    rootChildren: document.querySelector('#root')?.childElementCount ?? -1,
    windowRoot: document.querySelectorAll('.window-root').length,
    tabs: [...document.querySelectorAll('.tab')].map((tab) => tab.textContent?.trim()),
    activeTab: document.querySelector('.tab--active')?.textContent?.trim(),
    monacoEditors: document.querySelectorAll('.monaco-editor').length,
    editorTextareas: document.querySelectorAll('.monaco-editor textarea.inputarea').length,
    previewHeadings: [...document.querySelectorAll('.markdown-preview h1,.markdown-preview h2')].map((node) => node.textContent),
    previewTables: document.querySelectorAll('.markdown-preview table').length,
    previewFencedCode: document.querySelectorAll('.markdown-preview pre code').length,
    previewMermaid: document.querySelectorAll('.markdown-preview .mermaid-diagram').length,
    previewMermaidSourceLines: [...document.querySelectorAll('.markdown-preview .mermaid-diagram')].map((node) => node.dataset.sourceLine),
    previewMermaidSvg: document.querySelectorAll('.markdown-preview .mermaid-diagram > svg').length,
    previewMermaidErrors: document.querySelectorAll('.markdown-preview .mermaid-diagram--error').length,
    previewMermaidErrorText: [...document.querySelectorAll('.markdown-preview .mermaid-diagram__error')].map((node) => node.textContent),
    previewMermaidUnsafe: document.querySelectorAll('.markdown-preview .mermaid-diagram script,.markdown-preview .mermaid-diagram iframe,.markdown-preview .mermaid-diagram [onload],.markdown-preview .mermaid-diagram [onerror],.markdown-preview .mermaid-diagram [onclick]').length,
    previewMermaidJavascriptLinks: [...document.querySelectorAll('.markdown-preview .mermaid-diagram a')].filter((node) => /^javascript:/i.test(node.getAttribute('href') ?? '')).length,
    previewLowercaseGitGraphSvg: Boolean([...document.querySelectorAll('.mermaid-diagram')].find((node) => /^\\s*gitgraph(?:\\s|$)/.test(node.dataset.mermaidSource ?? ''))?.querySelector(':scope > svg')),
    previewCanonicalGitGraphSvg: Boolean([...document.querySelectorAll('.mermaid-diagram')].find((node) => /^\\s*gitGraph(?:\\s|$)/.test(node.dataset.mermaidSource ?? ''))?.querySelector(':scope > svg')),
    previewGanttGeometry: (() => {
      const container = [...document.querySelectorAll('.mermaid-diagram')].find((node) => /^\\s*gantt(?:\\s|$)/.test(node.dataset.mermaidSource ?? ''))
      const svg = container?.querySelector(':scope > svg')
      return container && svg ? { containerWidth: container.offsetWidth, viewBoxWidth: svg.viewBox.baseVal.width } : null
    })(),
    temporaryMermaidContainers: document.querySelectorAll('[data-symmd-mermaid-render-host]').length,
    mermaidInjected: window.__mermaidInjected === true,
    mermaidThemeProbe: window.__symmdMermaidThemeProbe,
    mermaidResizeProbe: window.__symmdMermaidResizeProbe,
    previewImages: [...document.querySelectorAll('.markdown-preview img')].map((node) => ({
      alt: node.alt,
      naturalWidth: node.naturalWidth,
      src: node.src,
    })),
    preferences: await window.GetPreferences(),
    previewZoom: document.querySelector('.markdown-preview__content')?.style.zoom,
    previewScrollTop: document.querySelector('.markdown-preview')?.scrollTop,
    previewScrollHeight: document.querySelector('.markdown-preview')?.scrollHeight,
    previewClientHeight: document.querySelector('.markdown-preview')?.clientHeight,
    titlebarHeight: document.querySelector('.titlebar')?.getBoundingClientRect().height,
    editorFontSize: document.querySelector('.monaco-editor .view-lines') ? getComputedStyle(document.querySelector('.monaco-editor .view-lines')).fontSize : null,
    devicePixelRatio: window.devicePixelRatio,
    innerWidth: window.innerWidth,
    earlyDropProbe: window.__earlyDropProbe,
    status: document.querySelector('.statusbar')?.textContent,
    stylesheets: document.styleSheets.length,
    resources: performance.getEntriesByType('resource').map((entry) => entry.name),
    bridgeMissing: ${JSON.stringify([
      'ReportRuntimeEvent', 'GetInitialFile', 'OpenFile', 'ReadFile', 'SaveFile', 'SaveFileAs',
      'CheckFile', 'ResolveResource', 'OpenLink', 'SaveLinkAs', 'ShowContextMenu', 'ConfirmDiscard', 'ConfirmReload',
      'GetPreferences', 'GetLogColors', 'SavePreferences', 'SetDirty', 'SetBrowserFindEnabled', 'WindowMinimize',
      'WindowToggleMaximize', 'WindowClose', 'WindowDrag', 'WindowResize', 'CloseAfterSave',
    ])}.filter((name) => typeof window[name] !== 'function'),
    contextMenuProbe: window.__symmdContextMenuProbe,
    editorContextMenuActions: window.__symmdEditorContextMenuActions,
  }))()`)
}

if (action === 'markdown-compat') {
  // Start Symmd with testdata/runtime/markdown-preview-compat.md as its initial disk file.
  const probe = (code) => evaluate(`(() => {
    const root = document.querySelector('.markdown-preview')
    const active = document.querySelector('.tab--active')?.textContent.trim().replace(/×$/, '')
    const tabs = [...document.querySelectorAll('.tab')]
    const links = (href) => [...root.querySelectorAll('a[href]')].filter((anchor) => anchor.getAttribute('href') === href)
    ${code}
  })()`)
  async function until(code, description) {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      if (await probe(code)) return
      await wait(100)
    }
    assert.fail(description)
  }
  const sourceName = 'markdown-preview-compat.md'
  const sourceTab = `active === ${JSON.stringify(sourceName)}`
  const guideTab = "active === 'guide.md'"
  const visibleInstall = `(() => {
    const heading = root.querySelector('h2#install')
    if (!heading || root.scrollTop <= 0) return false
    const viewport = root.getBoundingClientRect()
    const bounds = heading.getBoundingClientRect()
    return bounds.top >= viewport.top - 2 && bounds.bottom <= viewport.bottom + 2
  })()`
  async function checkInstall(tab, description) {
    const condition = `return ${tab} && ${visibleInstall}`
    await until(condition, description)
    await wait(200)
    assert.equal(await probe(condition), true, `${description} after scroll synchronization settles`)
  }
  await until(`return ${sourceTab}`, 'Start Symmd with markdown-preview-compat.md')
  await evaluate(`(() => {
    document.querySelector('#markdown-compat-probe')?.remove()
    const style = document.createElement('style')
    style.id = 'markdown-compat-probe'
    style.textContent = '.markdown-preview, .editor-host { max-height: 320px !important; }'
    document.head.appendChild(style)
  })()`)
  for (const mode of ['Preview', 'Split']) {
    await evaluate(`[...document.querySelectorAll('.view-switcher button')].find((button) => button.textContent === ${JSON.stringify(mode)}).click()`)
    await until(`return ${sourceTab} && root?.querySelectorAll('img').length === 2 && [...root.querySelectorAll('img')].every((image) => image.naturalWidth === 640)`, `${mode}: the two local images must load through the native bridge`)
    assert.deepEqual(await probe(`return {
      metadata: [...root.querySelectorAll('.markdown-preview__content > table:first-child th')].map((cell) => cell.textContent),
      headingLine: root.querySelector('h1')?.dataset.sourceLine,
      math: root.querySelectorAll('math').length,
      blockMath: root.querySelectorAll('.math-block math[display="block"]').length,
      sourceCode: root.querySelector('.code-block code')?.textContent.includes('$x^2$'),
      escapedDollar: root.textContent.includes('$5'),
      commentHidden: !root.textContent.includes('MARKDOWN_PREVIEW_COMMENT_SHOULD_BE_HIDDEN'),
      htmlImageWidth: root.querySelector('img[width="80"]')?.getBoundingClientRect().width,
      htmlImageAlt: root.querySelector('img[width="80"]')?.alt,
      colspan: root.querySelector('th[colspan]')?.colSpan,
      separator: root.querySelectorAll('hr').length,
      editor: Boolean(document.querySelector('.monaco-editor')),
    }`), {
      metadata: ['name', 'description'], headingLine: '6', math: 3, blockMath: 2, sourceCode: true,
      escapedDollar: true, commentHidden: true, htmlImageWidth: 80, htmlImageAlt: 'Локальная проверочная карточка Symmd',
      colspan: 2, separator: 1, editor: mode === 'Split',
    })
    assert.equal(await probe(`const details = root.querySelector('details'); details.open = false; details.querySelector('summary').click(); return details.open`), true)
    if (mode === 'Split' && (await evaluate('window.GetPreferences()')).previewSync) {
      await probe(`document.querySelector('.monaco-editor textarea').focus()`)
      await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'End', code: 'End', windowsVirtualKeyCode: 35, modifiers: 2 })
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'End', code: 'End', windowsVirtualKeyCode: 35, modifiers: 2 })
      await until('return root.scrollTop > 100', 'Split: revealing the last source line in Monaco must also move the preview')
      await probe('root.scrollTop = 0')
      await until(`return Number(document.querySelector('.monaco-editor .line-numbers')?.textContent) === 1`, 'Split: scrolling the preview back to the front matter must reveal the first editor lines')
    }
    await probe(`root.scrollTop = 0; links('#install')[0].click()`)
    await checkInstall(sourceTab, `${mode}: current document link must scroll to Install`)
    await probe(`links('guide.md#install')[0].click()`)
    await checkInstall(guideTab, `${mode}: a newly opened guide must scroll to Install`)
    assert.deepEqual(await probe(`return [root.querySelector('h1')?.dataset.sourceLine, root.querySelectorAll('input[disabled]').length, root.querySelectorAll('table').length, tabs.length]`), ['1', 2, 1, 2])
    await probe(`links('${sourceName}#install')[0].click()`)
    await checkInstall(sourceTab, `${mode}: return link must scroll in the existing source tab`)
    await probe(`links('guide.md#install')[0].click()`)
    await checkInstall(`${guideTab} && tabs.length === 2`, `${mode}: repeated navigation must reuse the guide tab and scroll to Install`)
    await probe(`tabs[0].click()`)
    await until(`return ${sourceTab} && links('guide.md#install').length === 2`, `${mode}: source tab must have the HTML link`)
    await probe(`links('guide.md#install')[1].click()`)
    await checkInstall(`${guideTab} && tabs.length === 2`, `${mode}: the HTML link must navigate using the same tab model`)
    await probe(`tabs[1].querySelector('.tab__close').click()`)
    await until(`return ${sourceTab} && links('guide.md').length === 1`, `${mode}: return to the source after closing guide.md`)
    await probe(`links('guide.md')[0].click()`)
    await until(`return ${guideTab} && root?.querySelector('h1') && !${visibleInstall}`, `${mode}: an ordinary file link must open without an anchor jump`)
    await probe(`tabs[1].querySelector('.tab__close').click()`)
    await until(`return ${sourceTab} && root?.querySelector('h2#install')`, `${mode}: return to the source for the missing heading probe`)
    await probe(`
      const link = document.createElement('a')
      link.href = '#missing-preview-heading'
      root.appendChild(link)
      link.click()
      link.remove()
    `)
    await until(`return ${sourceTab} && document.querySelector('.statusbar').textContent.includes('Heading not found')`, `${mode}: a missing heading must leave the tab open and report the error`)
  }
  await evaluate(`document.querySelector('#markdown-compat-probe').remove()`)
  console.log('Markdown compatibility passed in Preview and Split')
  const closed = new Promise((resolve) => socket.addEventListener('close', resolve, { once: true }))
  socket.close()
  await closed
  process.exit(0)
} else if (action === 'snapshot') {
  await wait(1000)
} else if (action === 'new-edit') {
  await evaluate(`[...document.querySelectorAll('button')].find((button) => button.textContent === 'New')?.click()`)
  await wait(300)
  await evaluate(`if (!document.querySelector('.monaco-editor textarea.inputarea')) [...document.querySelectorAll('button')].find((button) => button.textContent === 'Split')?.click()`)
  await wait(500)
  await evaluate(`document.querySelector('.monaco-editor textarea.inputarea')?.focus()`)
  await send('Input.insertText', { text: '# Live Preview Check\n\nTyped through WebView2 into Monaco.\n' })
  await wait(700)
} else if (action === 'edit-more') {
  await evaluate(`document.querySelector('.monaco-editor textarea.inputarea')?.focus()`)
  await send('Input.insertText', { text: '\nSaved again through the native Save action.\n' })
  await wait(500)
} else if (action === 'drop') {
  await evaluate(`(() => {
    const before = location.href
    const transfer = new DataTransfer()
    transfer.items.add(new File(['# Dropped Markdown\\n\\n| A | B |\\n|---|---|\\n| 1 | 2 |\\n'], 'dropped-runtime.md', { type: 'text/markdown' }))
    for (const type of ['dragenter', 'dragover', 'drop']) {
      window.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: transfer }))
    }
    return { before, after: location.href }
  })()`)
  await wait(700)
} else if (action === 'unsupported-drop') {
  await evaluate(`(() => {
    const transfer = new DataTransfer()
    transfer.items.add(new File(['not markdown'], 'blocked.txt', { type: 'text/plain' }))
    window.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: transfer }))
    window.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: transfer }))
    window.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }))
  })()`)
  await wait(300)
} else if (action === 'early-drop-reload') {
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
    window.__earlyDropProbe = { installed: true, dispatched: false }
    const dispatchBeforeReact = () => {
      if (!window.__symmdRuntimeInstalled) {
        setTimeout(dispatchBeforeReact, 0)
        return
      }
      const queue = window.__symmdDropQueue
      const originalPush = queue.push
      queue.push = function (...items) {
        window.__earlyDropProbe.queuedBeforeReact = !window.__symmdDropHandlerReady
        window.__earlyDropProbe.queueLengthAtPush = this.length + items.length
        queue.push = originalPush
        return originalPush.apply(this, items)
      }
      const before = location.href
      const transfer = new DataTransfer()
      transfer.items.add(new File(['# Early Drop Before React\\n\\nQueued before the React mount.\\n'], 'early-boot-drop.md', { type: 'text/markdown' }))
      for (const type of ['dragenter', 'dragover', 'drop']) {
        window.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: transfer }))
      }
      window.__earlyDropProbe = {
        installed: true,
        dispatched: true,
        handlerReadyAtDrop: window.__symmdDropHandlerReady,
        queueLengthImmediatelyAfterDrop: window.__symmdDropQueue?.length ?? -1,
        before,
        after: location.href,
      }
    }
    dispatchBeforeReact()
  })()` })
  events.length = 0
  await send('Page.reload', { ignoreCache: true })
  await wait(2500)
} else if (action === 'navigate-file') {
  const fileURL = process.argv[3]
  if (!fileURL) throw new Error('navigate-file requires a file URL argument')
  events.length = 0
  await send('Page.navigate', { url: fileURL })
  await wait(2000)
} else if (action === 'worker') {
  await evaluate(`new Promise((resolve) => {
    const worker = self.MonacoEnvironment.getWorker()
    let failed = false
    worker.addEventListener('error', () => { failed = true })
    setTimeout(() => { worker.terminate(); resolve({ created: true, failed }) }, 750)
  })`)
} else if (action === 'context-menu-probe') {
  await evaluate(`new Promise((resolve) => {
    const original = window.ShowContextMenu
    const calls = []
    window.ShowContextMenu = async (options) => { calls.push(options); return '' }
    document.querySelector('.editor-host')?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    const link = document.createElement('a')
    link.href = '../shared/file.md'
    link.textContent = 'relative link'
    document.querySelector('.markdown-preview__content')?.appendChild(link)
    link.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    setTimeout(() => {
      window.ShowContextMenu = original
      link.remove()
      window.__symmdContextMenuProbe = calls
      resolve()
    }, 100)
  })`)
} else if (action === 'editor-context-menu-actions') {
  await wait(1000)
  await evaluate(`document.querySelector('.monaco-editor textarea.inputarea')?.focus()`)
  await evaluate(`new Promise(async (resolve, reject) => {
    const originalShow = window.ShowContextMenu
    const host = document.querySelector('.editor-host')
    const run = async (command) => {
      window.ShowContextMenu = async () => command
      host.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
      await new Promise((done) => setTimeout(done, 100))
    }
    try {
      const originalText = document.querySelector('.view-lines')?.textContent ?? ''
      await run('selectAll')
      await run('copy')
      const copyPreservedContent = document.querySelector('.view-lines')?.textContent === originalText
      await run('cut')
      const cutCleared = !document.querySelector('.view-lines')?.textContent
      await run('paste')
      const pasteRestoredContent = document.querySelector('.view-lines')?.textContent === originalText
      window.__symmdEditorContextMenuActions = { copyPreservedContent, cutCleared, pasteRestoredContent }
      resolve()
    } catch (error) {
      reject(error)
    } finally {
      window.ShowContextMenu = originalShow
    }
  })`)
  await wait(300)
} else if (action === 'log-colors') {
  if (await evaluate('document.hidden')) {
    // Let Monaco render its lines in a hidden diagnostic WebView.
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `
      window.requestAnimationFrame = callback => setTimeout(() => callback(performance.now()), 16)
      window.cancelAnimationFrame = clearTimeout
    ` })
    await send('Page.reload')
    for (let i = 0; i < 80 && !await evaluate('Boolean(document.querySelector(".log-viewer"))'); i++) await wait(50)
  }
  const palette = await evaluate('window.GetLogColors()')
  const appearance = () => evaluate(`(() => {
    const token = (selector, text) => {
      const element = [...document.querySelectorAll(selector)].find(node => node.textContent === text)
      if (!element) return null
      const style = getComputedStyle(element)
      return { color: style.color, weight: style.fontWeight, style: style.fontStyle }
    }
    const editor = '.log-editor-window .view-line span[class^="mtk"]'
    return {
      theme: document.querySelector('.log-viewer--light') ? 'light' : 'dark',
      editorError: token(editor, 'ERROR'), navigationError: token('.log-token--error', 'ERROR'),
      editorException: token(editor, 'TestException'), navigationException: token('.log-token--exceptiontype', 'TestException'),
    }
  })()`)
  const rgb = (hex) => `rgb(${[1, 3, 5].map(index => parseInt(hex.slice(index, index + 2), 16)).join(', ')})`
  async function check(theme, navigation) {
    for (let i = 0; i < 80; i++) {
      const state = await appearance()
      const error = rgb(palette[theme].error)
      const exception = rgb(palette[theme].exceptiontype)
      const editorReady = state.editorError?.color === error && state.editorException?.color === exception
      const navigationReady = !navigation || state.navigationError?.color === error && state.navigationException?.color === exception
      if (state.theme === theme && editorReady && navigationReady) {
        assert.equal(state.editorError.weight, '700')
        assert.equal(state.editorException.style, 'italic')
        if (navigation) {
          assert.deepEqual(state.navigationError, state.editorError)
          assert.deepEqual(state.navigationException, state.editorException)
        }
        console.log(JSON.stringify(state))
        return
      }
      await wait(50)
    }
    assert.fail(`Expected ${theme} log colors: ${JSON.stringify(await appearance())}`)
  }
  await check('dark', false)
  await evaluate(`document.querySelector('.log-editor-toolbar button').click()`)
  await check('dark', true)
  await evaluate(`document.querySelector('.titlebar__button--settings').click()`)
  await wait(100)
  await evaluate(`(() => {
    const theme = document.querySelector('.settings-popover select')
    theme.value = 'light'
    theme.dispatchEvent(new Event('change', { bubbles: true }))
  })()`)
  await check('light', true)
} else if (action === 'statusbar') {
  await send('Page.reload')
  for (let i = 0; i < 80 && !await evaluate("Boolean(document.querySelector('.markdown-preview__content') && document.querySelector('.statusbar span').textContent.endsWith('.md'))"); i++) await wait(50)
  await send('Emulation.setDeviceMetricsOverride', { width: 720, height: 500, deviceScaleFactor: 1, mobile: false })
  const geometry = () => evaluate(`(() => {
    const bar = document.querySelector('.statusbar')
    const [message, format] = bar.children
    const toolbar = document.querySelector('.titlebar')
    return {
      message: message.textContent, textHeight: message.getBoundingClientRect().height,
      barHeight: bar.getBoundingClientRect().height, format: format.textContent,
      formatRight: format.getBoundingClientRect().right, barRight: bar.getBoundingClientRect().right,
      workspaceHeight: document.querySelector('.workspace').getBoundingClientRect().height,
      toolbarWidth: toolbar.getBoundingClientRect().width, viewportWidth: window.innerWidth,
      rightmostButton: Math.max(...[...document.querySelectorAll('.titlebar button, .view-switcher button')].map(button => button.getBoundingClientRect().right)),
    }
  })()`)
  try {
    const short = await geometry()
    assert.equal(short.barHeight, 22)
    assert.equal(short.format, 'Markdown · UTF-8')
    await evaluate(`(() => {
      const link = document.createElement('a')
      link.setAttribute('href', 'missing-' + 'x'.repeat(220) + '.md')
      link.textContent = 'Missing file'
      document.querySelector('.markdown-preview__content').appendChild(link)
      link.click()
      link.remove()
    })()`)
    let long
    for (let i = 0; i < 40; i++) {
      long = await geometry()
      if (long.message.includes('missing-')) break
      await wait(50)
    }
    assert.match(long.message, /^read ".*missing-x+\.md": open .*missing-x+\.md:/)
    assert.ok(long.textHeight > short.textHeight && long.barHeight > short.barHeight)
    assert.equal(short.workspaceHeight - long.workspaceHeight, long.barHeight - short.barHeight)
    assert.equal(long.format, short.format)
    assert.equal(long.formatRight, short.formatRight)
    assert.ok(long.formatRight < long.barRight)
    assert.equal(long.toolbarWidth, short.toolbarWidth)
    assert.ok(long.toolbarWidth <= long.viewportWidth && long.rightmostButton <= long.viewportWidth)
    console.log(JSON.stringify({ short, long }, null, 2))
  } finally {
    await send('Emulation.clearDeviceMetricsOverride')
  }
} else if (action === 'editor-find-actions') {
  await evaluate(`[...document.querySelectorAll('.view-switcher button')].find((button) => button.textContent === 'Editor')?.click()`)
  await wait(500)
  await evaluate(`document.querySelector('.monaco-editor textarea.inputarea')?.focus()`)
  await evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ctrlKey: true, code: 'KeyF', key: 'f' }))`)
  await wait(200)
  const findState = await evaluate(`(() => { const widget = document.querySelector('.monaco-editor .find-widget'); return { exists: Boolean(widget), className: widget?.className ?? '', ariaHidden: widget?.getAttribute('aria-hidden') } })()`)
  await evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Escape', code: 'Escape' }))`)
  await evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ctrlKey: true, code: 'KeyH', key: 'h' }))`)
  await wait(200)
  const replaceState = await evaluate(`(() => { const widget = document.querySelector('.monaco-editor .find-widget'); const replace = widget?.querySelector('.replace-part'); return { widgetClassName: widget?.className ?? '', exists: Boolean(replace), replaceClassName: replace?.className ?? '', ariaHidden: replace?.getAttribute('aria-hidden') } })()`)
  if (!findState.exists || findState.ariaHidden === 'true' || !replaceState.exists || replaceState.ariaHidden === 'true') throw new Error(`Monaco Find/Replace actions are unavailable: find=${JSON.stringify(findState)} replace=${JSON.stringify(replaceState)}`)
} else if (action === 'preview-find') {
  await evaluate(`[...document.querySelectorAll('.view-switcher button')].find((button) => button.textContent === 'Editor')?.click()`)
  await wait(100)
  await evaluate(`(() => {
    window.__previewFindBinding = window.SetBrowserFindEnabled
    window.SetBrowserFindEnabled = async (enabled) => {
      await window.__previewFindBinding(enabled)
      window.__previewFindEnabled = enabled
    }
  })()`)
  await evaluate(`[...document.querySelectorAll('.view-switcher button')].find((button) => button.textContent === 'Preview')?.click()`)
  await wait(500)
  const nativeFindEnabled = await evaluate('window.__previewFindEnabled')
  await evaluate('window.SetBrowserFindEnabled = window.__previewFindBinding; delete window.__previewFindBinding; delete window.__previewFindEnabled')
  assert.equal(nativeFindEnabled, true)
  assert.equal(await evaluate(`document.querySelector('.markdown-preview').dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ctrlKey: true, code: 'KeyF', key: 'f' }))`), true)
  const point = await evaluate(`(() => { const bounds = document.querySelector('.markdown-preview')?.getBoundingClientRect(); return bounds ? { x: bounds.left + bounds.width / 2, y: bounds.top + 80 } : null })()`)
  if (!point) throw new Error('Preview was not found')
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 })
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 })
  await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'f', code: 'KeyF', modifiers: 2, windowsVirtualKeyCode: 70, nativeVirtualKeyCode: 70 })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'f', code: 'KeyF', modifiers: 2, windowsVirtualKeyCode: 70, nativeVirtualKeyCode: 70 })
  await wait(500)
} else if (action === 'mermaid-theme') {
  await wait(2500)
  const previousSvg = await evaluate(`document.querySelector('.mermaid-diagram > svg')?.outerHTML ?? ''`)
  const nextTheme = await evaluate(`document.querySelector('.markdown-preview--light') ? 'dark' : 'light'`)
  await evaluate(`if (!document.querySelector('.settings-popover select')) document.querySelector('.titlebar__button--settings')?.click()`)
  await wait(200)
  await evaluate(`(() => {
    const select = document.querySelector('.settings-popover select')
    if (!select) return
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set.call(select, ${JSON.stringify(nextTheme)})
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })()`)
  await wait(2500)
  await evaluate(`window.__symmdMermaidThemeProbe = {
    changed: ${JSON.stringify(previousSvg)} !== (document.querySelector('.mermaid-diagram > svg')?.outerHTML ?? ''),
    previewClass: document.querySelector('.markdown-preview')?.className,
  }`)
} else if (action === 'mermaid-resize') {
  await wait(2500)
  await evaluate(`(() => {
    window.__symmdMermaidTemporaryWidths = []
    window.__symmdMermaidTemporaryObserver = new MutationObserver((records) => {
      for (const record of records) for (const node of record.addedNodes) {
        if (node instanceof HTMLElement && 'symmdMermaidRenderHost' in node.dataset) {
          window.__symmdMermaidTemporaryWidths.push({ style: node.style.width, offset: node.offsetWidth })
        }
      }
    })
    window.__symmdMermaidTemporaryObserver.observe(document.body, { childList: true })
  })()`)
  const measureGantt = () => evaluate(`(() => {
    const container = [...document.querySelectorAll('.mermaid-diagram')].find((node) => /^\\s*gantt(?:\\s|$)/.test(node.dataset.mermaidSource ?? ''))
    const svg = container?.querySelector(':scope > svg')
    return container && svg ? { containerWidth: container.offsetWidth, viewBoxWidth: svg.viewBox.baseVal.width } : null
  })()`)
  const waitForGanttWidth = async (previousWidth) => {
    await wait(100)
    const deadline = Date.now() + 10000
    let geometry
    do {
      geometry = await measureGantt()
      if (geometry?.containerWidth === geometry?.viewBoxWidth && geometry?.containerWidth !== previousWidth) return geometry
      await wait(100)
    } while (Date.now() < deadline)
    return geometry
  }
  const initial = await measureGantt()
  await evaluate(`[...document.querySelectorAll('.view-switcher button')].find((button) => button.textContent === 'Preview')?.click()`)
  const preview = await waitForGanttWidth(initial?.containerWidth)
  await evaluate(`document.querySelector('.markdown-preview')?.dispatchEvent(new WheelEvent('wheel', { bubbles: true, ctrlKey: true, deltaY: -1 }))`)
  const zoomedPreview = await waitForGanttWidth(preview?.containerWidth)
  await evaluate(`document.querySelector('.markdown-preview')?.dispatchEvent(new WheelEvent('wheel', { bubbles: true, ctrlKey: true, deltaY: 1 }))`)
  const restoredZoom = await waitForGanttWidth(zoomedPreview?.containerWidth)
  await evaluate(`[...document.querySelectorAll('.view-switcher button')].find((button) => button.textContent === 'Split')?.click()`)
  const split = await waitForGanttWidth(restoredZoom?.containerWidth)
  await evaluate(`document.querySelector('.editor-pane')?.style.setProperty('width', '35%')`)
  const resizedSplit = await waitForGanttWidth(split?.containerWidth)
  await evaluate(`(() => {
    window.__symmdMermaidTemporaryObserver?.disconnect()
    window.__symmdMermaidResizeProbe = {
      initial: ${JSON.stringify(initial)},
      preview: ${JSON.stringify(preview)},
      zoomedPreview: ${JSON.stringify(zoomedPreview)},
      restoredZoom: ${JSON.stringify(restoredZoom)},
      split: ${JSON.stringify(split)},
      resizedSplit: ${JSON.stringify(resizedSplit)},
      temporaryWidths: window.__symmdMermaidTemporaryWidths,
      temporaryRemaining: document.querySelectorAll('[data-symmd-mermaid-render-host]').length,
    }
  })()`)
} else if (action === 'click-open') {
  await evaluate(`[...document.querySelectorAll('button')].find((button) => button.textContent === 'Open')?.click()`)
} else if (action === 'click-save') {
  await evaluate(`[...document.querySelectorAll('button')].find((button) => button.textContent === 'Save')?.click()`)
} else if (action === 'click-save-as') {
  await evaluate(`[...document.querySelectorAll('button')].find((button) => button.textContent === 'Save As')?.click()`)
} else if (action === 'close-active-tab') {
  await evaluate(`document.querySelector('.tab--active .tab__close')?.click()`)
} else if (action === 'close-app') {
  await evaluate(`window.WindowClose()`)
  console.log(JSON.stringify({ action, requested: true }, null, 2))
  socket.close()
  process.exit(0)
} else if (action === 'view') {
  const mode = process.argv[3]
  if (!['Editor', 'Split', 'Preview'].includes(mode)) throw new Error('view requires Editor, Split, or Preview')
  await evaluate(`[...document.querySelectorAll('.view-switcher button')].find((button) => button.textContent === ${JSON.stringify(mode)})?.click()`)
  await wait(300)
} else if (action === 'wheel') {
  const selector = process.argv[3]
  const deltaY = Number(process.argv[4])
  const control = process.argv[5] === 'ctrl'
  if (!selector || !Number.isFinite(deltaY)) throw new Error('wheel requires a selector and numeric deltaY')
  const point = await evaluate(`(() => {
    const bounds = document.querySelector(${JSON.stringify(selector)})?.getBoundingClientRect()
    return bounds ? { x: bounds.left + bounds.width / 2, y: bounds.top + bounds.height / 2 } : null
  })()`)
  if (!point) throw new Error(`wheel target ${selector} was not found`)
  await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: point.x, y: point.y, deltaX: 0, deltaY, modifiers: control ? 2 : 0 })
  await wait(500)
} else if (action === 'screenshot') {
  const capture = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
  const output = process.argv[3] || 'testdata/runtime/symmd-runtime.png'
  await fs.writeFile(output, Buffer.from(capture.data, 'base64'))
}

const state = await snapshot()
if (action === 'mermaid-resize') {
  const geometries = ['initial', 'preview', 'zoomedPreview', 'restoredZoom', 'split', 'resizedSplit'].map((name) => [name, state.mermaidResizeProbe?.[name]])
  for (const [name, geometry] of geometries) {
    if (!geometry || geometry.containerWidth !== geometry.viewBoxWidth || geometry.viewBoxWidth <= 300) {
      throw new Error(`Unexpected Gantt geometry for ${name}: ${JSON.stringify(geometry)}`)
    }
  }
  if (!state.previewLowercaseGitGraphSvg || !state.previewCanonicalGitGraphSvg || state.previewMermaidUnsafe || state.mermaidInjected) {
    throw new Error('Mermaid Git Graph or security runtime regression detected')
  }
  if (!state.mermaidResizeProbe.temporaryWidths.length || state.mermaidResizeProbe.temporaryWidths.some((width) => Number.parseFloat(width.style) !== width.offset) || state.mermaidResizeProbe.temporaryRemaining) {
    throw new Error('Temporary Mermaid render container width or cleanup regression detected')
  }
}
await wait(250)
console.log(JSON.stringify({ action, state, events }, null, 2))
socket.close()
